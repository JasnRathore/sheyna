import assert from "node:assert/strict";
import { existsSync, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  clearConfig,
  DEFAULT_AUTO_SETTLE_DAYS,
  getConfigPaths,
  isValidProfileName,
  loadConfig,
  loadHistory,
  loadSessionSettings,
  locationFilePath,
  readLocationSettings,
  removeProvider,
  resetDataHome,
  resolveProvider,
  saveActiveProvider,
  saveHistory,
  saveLocationPaths,
  saveProvider,
  saveSessionSettings,
  setDataHome,
  uniqueProfileName,
  type ProviderProfile,
} from "../src/config.js";
import { OPENAI_BASE_URL, SARVAM_BASE_URL } from "../src/providers.js";

let tmpRoot = "";
let seq = 0;

before(async () => {
  tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "sheyna-config-"));
});

after(async () => {
  await fsp.rm(tmpRoot, { recursive: true, force: true });
});

function freshPaths(name: string) {
  return getConfigPaths({ SHEYNA_HOME: path.join(tmpRoot, `${name}-${seq++}`) }, path.join(tmpRoot, "user"));
}

function sarvamProfile(name = "sarvam", overrides: Partial<ProviderProfile> = {}): ProviderProfile {
  return { name, kind: "sarvam", baseUrl: SARVAM_BASE_URL, apiKey: "sk_sarvam_test", model: "sarvam-105b", ...overrides };
}

describe("config paths", () => {
  it("defaults to ~/.sheyna/config.json", () => {
    const userHome = path.join(tmpRoot, "no-such-user");
    const paths = getConfigPaths({}, userHome);
    assert.equal(paths.home, path.join(userHome, ".sheyna"));
    assert.equal(paths.file, path.join(userHome, ".sheyna", "config.json"));
    assert.equal(paths.historyFile, path.join(userHome, ".sheyna", "history"));
    assert.equal(paths.locationFile, locationFilePath(userHome));
  });

  it("ignores a legacy ~/.codemode folder and always uses ~/.sheyna", async () => {
    const userHome = path.join(tmpRoot, "legacy-user");
    await fsp.mkdir(path.join(userHome, ".codemode"), { recursive: true });
    assert.equal(getConfigPaths({}, userHome).home, path.join(userHome, ".sheyna"));
    await fsp.mkdir(path.join(userHome, ".sheyna"), { recursive: true });
    assert.equal(getConfigPaths({}, userHome).home, path.join(userHome, ".sheyna"));
  });

  it("honours SHEYNA_HOME", () => {
    const home = path.join(tmpRoot, "cm-home");
    assert.equal(getConfigPaths({ SHEYNA_HOME: home }).file, path.join(path.resolve(home), "config.json"));
  });

  it("hermetic tests use a temporary folder unless SHEYNA_HOME is set", () => {
    const paths = getConfigPaths({ SHEYNA_TEST: "1", NODE_ENV: "test" });
    assert.equal(paths.source, "hermetic");
    assert.match(paths.home, /sheyna-hermetic-/);
  });
});

describe("provider names", () => {
  it("validates and generates unique profile names", () => {
    assert.equal(isValidProfileName("sarvam"), true);
    assert.equal(isValidProfileName("a.b_c-1"), true);
    assert.equal(isValidProfileName("default"), false);
    assert.equal(isValidProfileName("Default"), false);
    assert.equal(isValidProfileName("bad name"), false);
    assert.equal(isValidProfileName("-leading"), false);
    assert.equal(isValidProfileName("x".repeat(33)), false);
    assert.equal(uniqueProfileName({}, "sarvam"), "sarvam");
    const main = sarvamProfile("main");
    assert.equal(uniqueProfileName({ main }, "main"), "main-2");
    assert.equal(uniqueProfileName({ main, "main-2": sarvamProfile("main-2") }, "main"), "main-3");
  });
});

describe("provider storage", () => {
  it("saves, reads, switches and removes provider profiles", async () => {
    const paths = freshPaths("crud");
    await saveProvider(paths, sarvamProfile());
    const custom: ProviderProfile = {
      name: "local",
      kind: "openai-compatible",
      baseUrl: "http://localhost:11434/v1",
      apiKey: undefined,
      models: ["qwen3"],
      model: "qwen3",
    };
    await saveProvider(paths, { ...custom, apiKey: undefined });
    await saveActiveProvider(paths, "local");
    const cfg = await loadConfig(paths);
    assert.equal(cfg?.activeProvider, "local");
    assert.equal(cfg?.providers?.["sarvam"]?.apiKey, "sk_sarvam_test");
    assert.equal(cfg?.providers?.["local"]?.baseUrl, "http://localhost:11434/v1");
    assert.equal(cfg?.providers?.["local"]?.apiKey, undefined);
    assert.deepEqual(cfg?.providers?.["local"]?.models, ["qwen3"]);

    assert.equal(await removeProvider(paths, "sarvam"), true);
    assert.equal(await removeProvider(paths, "sarvam"), false);
    const after = await loadConfig(paths);
    assert.equal(after?.providers?.["sarvam"], undefined);
    assert.equal(after?.activeProvider, "local");
    await removeProvider(paths, "local");
    const empty = await loadConfig(paths);
    assert.equal(empty?.activeProvider, undefined);
    assert.equal(empty?.providers, undefined);
  });

  it("rejects invalid profile names and settings", async () => {
    const paths = freshPaths("validate");
    await assert.rejects(saveProvider(paths, sarvamProfile("default")));
    await assert.rejects(saveProvider(paths, sarvamProfile("has space")));
    await assert.rejects(saveProvider(paths, sarvamProfile("../evil")));
    await assert.rejects(saveProvider(paths, sarvamProfile("sarvam", { kind: "bogus" as never })));
    await assert.rejects(saveProvider(paths, sarvamProfile("sarvam", { baseUrl: "not a url" })));
  });

  it("drops legacy cookie-account fields when config.json is rewritten", async () => {
    const paths = freshPaths("legacy");
    await fsp.mkdir(paths.home, { recursive: true });
    await fsp.writeFile(
      paths.file,
      JSON.stringify({ accounts: { main: "old-secret-key" }, activeAccount: "main", providers: {} }),
      "utf8",
    );
    await saveProvider(paths, sarvamProfile());
    await saveActiveProvider(paths, "sarvam");
    const raw = JSON.parse(await fsp.readFile(paths.file, "utf8")) as Record<string, unknown>;
    assert.equal(raw["accounts"], undefined);
    assert.equal(raw["activeAccount"], undefined);
    assert.equal(raw["activeProvider"], "sarvam");
  });

  it("clearConfig removes the config file and tolerates a missing one", async () => {
    const paths = freshPaths("clear");
    await saveProvider(paths, sarvamProfile());
    assert.equal(existsSync(paths.file), true);
    assert.equal(await clearConfig(paths), true);
    assert.equal(existsSync(paths.file), false);
    assert.equal(await clearConfig(paths), false);
  });

  it("keeps session settings and update URL alongside providers", async () => {
    const paths = freshPaths("settings");
    assert.equal((await loadSessionSettings(paths)).autoSettleDays, DEFAULT_AUTO_SETTLE_DAYS);
    await saveSessionSettings(paths, { autoSettleDays: 3 });
    await saveProvider(paths, sarvamProfile());
    assert.equal((await loadSessionSettings(paths)).autoSettleDays, 3);
    assert.equal((await loadConfig(paths))?.providers?.["sarvam"]?.name, "sarvam");
    await assert.rejects(saveSessionSettings(paths, { autoSettleDays: -1 }));
    await assert.rejects(saveSessionSettings(paths, { autoSettleDays: 99_999 }));
  });
});

describe("resolveProvider", () => {
  it("returns null when nothing is configured", () => {
    assert.equal(resolveProvider({}, null), null);
    assert.equal(resolveProvider({}, {}), null);
  });

  it("uses a saved active provider from config.json", async () => {
    const paths = freshPaths("resolve-config");
    await saveProvider(paths, sarvamProfile());
    await saveActiveProvider(paths, "sarvam");
    const stored = await loadConfig(paths);
    const resolved = resolveProvider({}, stored);
    assert.deepEqual(resolved, {
      name: "sarvam",
      savedName: "sarvam",
      kind: "sarvam",
      baseUrl: SARVAM_BASE_URL,
      apiKey: "sk_sarvam_test",
      models: [],
      model: "sarvam-105b",
      source: "config",
    });
  });

  it("lets SARVAM_API_KEY configure the built-in Sarvam provider without a config file", () => {
    const resolved = resolveProvider({ SARVAM_API_KEY: "sk_env_sarvam" }, null);
    assert.equal(resolved?.kind, "sarvam");
    assert.equal(resolved?.baseUrl, SARVAM_BASE_URL);
    assert.equal(resolved?.apiKey, "sk_env_sarvam");
    assert.equal(resolved?.name, "sarvam");
    assert.equal(resolved?.savedName, null);
    assert.equal(resolved?.source, "env");
  });

  it("accepts SHEYNA_BASE_URL and SHEYNA_API_KEY for any OpenAI-compatible endpoint", () => {
    const resolved = resolveProvider(
      { SHEYNA_BASE_URL: "http://127.0.0.1:8080/v1/", SHEYNA_API_KEY: "local-key", SHEYNA_MODEL: "my-model", SHEYNA_MAX_TOKENS: "4096" },
      null,
    );
    assert.equal(resolved?.kind, "openai-compatible");
    assert.equal(resolved?.baseUrl, "http://127.0.0.1:8080/v1");
    assert.equal(resolved?.apiKey, "local-key");
    assert.equal(resolved?.model, "my-model");
    assert.equal(resolved?.maxTokens, 4096);
    assert.equal(resolved?.name, "environment");
    assert.equal(resolved?.savedName, null);
  });

  it("detects a Sarvam base URL set through SHEYNA_BASE_URL", () => {
    const resolved = resolveProvider({ SHEYNA_BASE_URL: SARVAM_BASE_URL, SHEYNA_API_KEY: "sk_sarvam_x" }, null);
    assert.equal(resolved?.kind, "sarvam");
  });

  it("honours OPENAI_BASE_URL and OPENAI_API_BASE with OPENAI_API_KEY", () => {
    const resolved = resolveProvider({ OPENAI_API_KEY: "sk-x", OPENAI_BASE_URL: "https://example.test/v1/" }, null);
    assert.equal(resolved?.baseUrl, "https://example.test/v1");
    assert.equal(resolved?.apiKey, "sk-x");
    const alt = resolveProvider({ OPENAI_API_KEY: "sk-x", OPENAI_API_BASE: "https://alt.test/v1" }, null);
    assert.equal(alt?.baseUrl, "https://alt.test/v1");
  });

  it("falls back to OPENAI_API_KEY with the OpenAI base URL", () => {
    const resolved = resolveProvider({ OPENAI_API_KEY: "sk-openai-x" }, null);
    assert.equal(resolved?.kind, "openai-compatible");
    assert.equal(resolved?.baseUrl, OPENAI_BASE_URL);
    assert.equal(resolved?.apiKey, "sk-openai-x");
  });

  it("lets SHEYNA_PROVIDER select a saved provider or preset and lets env override its key", () => {
    const stored = { providers: { sarvam: sarvamProfile("sarvam", { apiKey: "sk_saved" }) }, activeProvider: "sarvam" };
    const preset = resolveProvider({ SHEYNA_PROVIDER: "sarvam", SARVAM_API_KEY: "sk_env" }, stored);
    assert.equal(preset?.savedName, "sarvam");
    assert.equal(preset?.apiKey, "sk_env");
    const openai = resolveProvider({ SHEYNA_PROVIDER: "openai", OPENAI_API_KEY: "sk-o" }, stored);
    assert.equal(openai?.name, "openai");
    assert.equal(openai?.baseUrl, OPENAI_BASE_URL);
  });

  it("keeps a saved profile's own key over ambient OPENAI_API_KEY / SARVAM_API_KEY", () => {
    const tokenharbour: ProviderProfile = {
      name: "tokenharbour",
      kind: "openai-compatible",
      baseUrl: "https://tokenharbor.ai/v1",
      keys: [{ id: "default", apiKey: "sk_saved" }],
      activeKeyId: "default",
      model: "deepseek-v4.1-flash:free",
    };
    const env = {
      OPENAI_API_KEY: "sk_env",
      OPENAI_BASE_URL: "https://tokenharbor.ai/v1",
      OPENAI_API_BASE: "https://tokenharbor.ai/v1",
    };
    const resolved = resolveProvider(env, {
      providers: { tokenharbour },
      defaultModel: { provider: "tokenharbour", model: "deepseek-v4.1-flash:free" },
    });
    assert.equal(resolved?.apiKey, "sk_saved");
    assert.equal(resolved?.baseUrl, tokenharbour.baseUrl);
    assert.equal(resolved?.model, "deepseek-v4.1-flash:free");
    assert.equal(resolved?.source, "config");

    const sarvam: ProviderProfile = {
      name: "sarvam",
      kind: "sarvam",
      baseUrl: SARVAM_BASE_URL,
      keys: [{ id: "work", apiKey: "sk_sarvam_saved" }],
      activeKeyId: "work",
      model: "sarvam-105b",
    };
    const fromSarvam = resolveProvider(
      { SARVAM_API_KEY: "sk_sarvam_env" },
      { providers: { sarvam }, defaultModel: { provider: "sarvam", model: "sarvam-105b" } },
    );
    assert.equal(fromSarvam?.apiKey, "sk_sarvam_saved");
  });

  it("does not leak live env credentials into hermetic tests on non-loopback URLs", () => {
    const resolved = resolveProvider(
      { SHEYNA_TEST: "1", NODE_ENV: "test", SHEYNA_BASE_URL: "https://api.sarvam.ai/v2", SARVAM_API_KEY: "sk_live", SHEYNA_API_KEY: "sk_live" },
      null,
    );
    assert.equal(resolved?.apiKey, "");
  });

  it("allows loopback env credentials in hermetic tests", () => {
    const resolved = resolveProvider(
      { SHEYNA_TEST: "1", NODE_ENV: "test", SHEYNA_BASE_URL: "http://127.0.0.1:9/v1", SHEYNA_API_KEY: "test-key" },
      null,
    );
    assert.equal(resolved?.apiKey, "test-key");
  });
});

describe("history", () => {
  it("saves and loads REPL history in order", async () => {
    const paths = freshPaths("history");
    await saveHistory(paths, ["first", "second\nline", "third"]);
    assert.deepEqual(await loadHistory(paths), ["first", "second\nline", "third"]);
    assert.deepEqual(await loadHistory(paths, 2), ["second\nline", "third"]);
  });

  it("returns an empty list for a missing history file", async () => {
    assert.deepEqual(await loadHistory(freshPaths("no-history")), []);
  });
});

describe("data folder and location settings", () => {
  it("saves custom data folders, copies data into an empty destination and resets back", async () => {
    const env = { SHEYNA_HOME: path.join(tmpRoot, "data-source") };
    const userHome = path.join(tmpRoot, "location-user");
    await fsp.mkdir(env.SHEYNA_HOME, { recursive: true });
    await fsp.writeFile(path.join(env.SHEYNA_HOME, "config.json"), "{}\n", "utf8");

    // Setting a custom folder is refused while SHEYNA_HOME is active.
    await assert.rejects(setDataHome(path.join(tmpRoot, "data-target"), { env, userHome }), /SHEYNA_HOME/);

    const defaultEnv = {};
    const defaultHome = getConfigPaths(defaultEnv, userHome).home;
    await fsp.mkdir(defaultHome, { recursive: true });
    await fsp.writeFile(path.join(defaultHome, "config.json"), '{"providers":{}}\n', "utf8");
    const target = path.join(tmpRoot, "data-target");
    const changed = await setDataHome(target, { env: defaultEnv, userHome });
    assert.equal(changed.home, target);
    assert.equal(changed.migrated, true);
    assert.equal(readLocationSettings(userHome).home, target);
    assert.equal(await fsp.readFile(path.join(target, "config.json"), "utf8"), '{"providers":{}}\n');

    const reset = await resetDataHome({ env: defaultEnv, userHome });
    assert.equal(reset.home, defaultHome);
    assert.equal(readLocationSettings(userHome).home, undefined);
  });

  it("refuses the filesystem root as a data folder", async () => {
    const userHome = path.join(tmpRoot, "root-user");
    const env = {};
    await assert.rejects(setDataHome(path.parse(path.resolve(tmpRoot)).root, { env, userHome }), /root/);
  });

  it("validates saved desktop CLI and Node paths", async () => {
    const userHome = path.join(tmpRoot, "paths-user");
    const file = path.join(tmpRoot, "fake-cli.js");
    await fsp.writeFile(file, "// cli\n", "utf8");
    const saved = await saveLocationPaths({ cliPath: file, nodePath: null }, { userHome });
    assert.equal(saved.cliPath, path.resolve(file));
    assert.equal(readLocationSettings(userHome).cliPath, path.resolve(file));
    await assert.rejects(saveLocationPaths({ cliPath: path.join(tmpRoot, "missing.js") }, { userHome }), /not found/);
    await saveLocationPaths({ cliPath: null }, { userHome });
    assert.equal(readLocationSettings(userHome).cliPath, undefined);
  });
});
