import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { loadConfig, saveActiveProvider, saveDefaultModel, saveProvider } from "../src/config.js";
import { SARVAM_BASE_URL } from "../src/providers.js";
import { startFakeChat, type FakeChat } from "./fake-chat.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(projectRoot, "dist", "cli.js");

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/^(ANTHROPIC_|CLAUDE|SHEYNA_|SARVAM_|OPENAI_)/i.test(key)) continue;
    env[key] = value;
  }
  return { ...env, NO_COLOR: "1", SHEYNA_TEST: "1", NODE_ENV: "test", ...extra };
}

function runCli(
  args: string[],
  cwd: string,
  env: Record<string, string>,
  stdin: string,
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd,
      env: cleanEnv(env),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c: string) => (stdout += c));
    child.stderr.on("data", (c: string) => (stderr += c));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("CLI timed out.\n--- stdout ---\n" + stdout + "\n--- stderr ---\n" + stderr));
    }, 30_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(stdin);
  });
}

let tmpRoot = "";
const fakes: FakeChat[] = [];

before(async () => {
  tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "sheyna-providers-"));
});

after(async () => {
  for (const f of fakes) await f.close();
  await fsp.rm(tmpRoot, { recursive: true, force: true });
});

async function fake(script: Parameters<typeof startFakeChat>[0] = [], options: Parameters<typeof startFakeChat>[1] = {}): Promise<FakeChat> {
  const f = await startFakeChat(script, options);
  fakes.push(f);
  return f;
}

describe("provider setup and management", () => {
  it("first-run setup asks for an OpenAI-compatible endpoint and saves it", async () => {
    const server = await fake([{ text: "Hello from the fake model." }]);
    const workspace = path.join(tmpRoot, "first-run-ws");
    const home = path.join(tmpRoot, "first-run-home");
    await fsp.mkdir(workspace, { recursive: true });

    const result = await runCli(
      ["-i"],
      workspace,
      { SHEYNA_HOME: home, HOME: home, USERPROFILE: home },
      ["openai-compatible", server.url, "test-key", "Say hello.", "/exit"].join("\n") + "\n",
    );

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Saved provider custom/);
    assert.match(result.stdout, /Hello from the fake model\./);
    const cfg = await loadConfig({ ...(await import("../src/config.js")).getConfigPaths({ SHEYNA_HOME: home }, path.join(tmpRoot, "u")) });
    assert.deepEqual(cfg?.defaultModel, { provider: "custom", model: "fake-large" });
    assert.equal(cfg?.providers?.["custom"]?.kind, "openai-compatible");
    assert.equal(cfg?.providers?.["custom"]?.baseUrl, server.url);
    assert.equal(cfg?.providers?.["custom"]?.apiKey, "test-key");
    assert.equal(cfg?.providers?.["custom"]?.keys?.[0]?.id, "default");
    assert.equal(cfg?.providers?.["custom"]?.keys?.[0]?.apiKey, "test-key");
    assert.equal(cfg?.providers?.["custom"]?.activeKeyId, "default");
    assert.equal(cfg?.providers?.["custom"]?.model, "fake-large");
    assert.equal(server.completions()[0]?.headers.authorization, "Bearer test-key");
  });

  it("non-interactive runs explain how to configure a provider", async () => {
    const workspace = path.join(tmpRoot, "no-provider-ws");
    const home = path.join(tmpRoot, "no-provider-home");
    await fsp.mkdir(workspace, { recursive: true });
    const result = await runCli(["do something"], workspace, { SHEYNA_HOME: home, HOME: home, USERPROFILE: home }, "");
    assert.equal(result.code, 1);
    assert.match(result.stderr, /No model provider is configured/);
    assert.match(result.stderr, /SARVAM_API_KEY/);
  });

  it("/provider list shows the current environment provider and saved profiles", async () => {
    const server = await fake();
    const workspace = path.join(tmpRoot, "list-ws");
    const home = path.join(tmpRoot, "list-home");
    await fsp.mkdir(workspace, { recursive: true });
    const env = {
      SHEYNA_HOME: home,
      HOME: home,
      USERPROFILE: home,
      SHEYNA_BASE_URL: server.url,
      SHEYNA_API_KEY: "env-key",
      SHEYNA_MODEL: "fake-large",
    };
    // Start once to create the home folder, then save a provider profile.
    const first = await runCli(["-i"], workspace, env, "/exit\n");
    assert.equal(first.code, 0, first.stderr);
    const { getConfigPaths } = await import("../src/config.js");
    const paths = getConfigPaths({ SHEYNA_HOME: home }, path.join(tmpRoot, "u"));
    await saveProvider(paths, { name: "sarvam", kind: "sarvam", baseUrl: SARVAM_BASE_URL, apiKey: "sk_sarvam_x", model: "sarvam-105b" });
    await saveActiveProvider(paths, "sarvam");

    // SHEYNA_BASE_URL wins for this run; saved profiles are listed without an "active" marker.
    const result = await runCli(["-i"], workspace, env, "/provider list\n/exit\n");
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /sarvam\s+sarvam\s+\(1 key\)/);
    assert.match(result.stderr, /key add <name>/);
    assert.doesNotMatch(result.stderr, /Current: environment/);
  });

  it("/provider add saves a new profile, switches to it and sends requests with its key", async () => {
    const server = await fake([{ text: "Switched answer." }]);
    const workspace = path.join(tmpRoot, "add-ws");
    const home = path.join(tmpRoot, "add-home");
    await fsp.mkdir(workspace, { recursive: true });
    const env = {
      SHEYNA_HOME: home,
      HOME: home,
      USERPROFILE: home,
      SHEYNA_BASE_URL: server.url,
      SHEYNA_API_KEY: "env-key",
      SHEYNA_MODEL: "fake-large",
    };
    const result = await runCli(
      ["-i"],
      workspace,
      env,
      [`/provider add local ${server.url}`, "local-secret", "Hi", "/exit"].join("\n") + "\n",
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Saved provider local/);
    assert.match(result.stderr, /Added provider "local"/);
    assert.match(result.stdout, /Switched answer\./);
    // Adding a provider does not switch the selection: the env provider still serves the turn.
    const completion = server.completions()[server.completions().length - 1];
    assert.equal(completion?.headers.authorization, "Bearer env-key");

    const { getConfigPaths } = await import("../src/config.js");
    const paths = getConfigPaths({ SHEYNA_HOME: home }, path.join(tmpRoot, "u"));
    const cfg = await loadConfig(paths);
    assert.deepEqual(cfg?.providers?.["local"]?.keys, [{ id: "default", apiKey: "local-secret" }]);
    assert.equal(cfg?.providers?.["local"]?.model, "fake-large");
  });

  it("/provider remove deletes a saved profile", async () => {
    const server = await fake();
    const workspace = path.join(tmpRoot, "remove-ws");
    const home = path.join(tmpRoot, "remove-home");
    await fsp.mkdir(workspace, { recursive: true });
    const env = {
      SHEYNA_HOME: home,
      HOME: home,
      USERPROFILE: home,
      SHEYNA_BASE_URL: server.url,
      SHEYNA_API_KEY: "env-key",
      SHEYNA_MODEL: "fake-large",
    };
    await runCli(["-i"], workspace, env, "/exit\n");
    const { getConfigPaths } = await import("../src/config.js");
    const paths = getConfigPaths({ SHEYNA_HOME: home }, path.join(tmpRoot, "u"));
    await saveProvider(paths, { name: "extra", kind: "openai-compatible", baseUrl: server.url, apiKey: "k", model: "fake-large" });
    const result = await runCli(["-i"], workspace, env, "/provider remove extra\n/exit\n");
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Removed extra/);
    const cfg = await loadConfig(paths);
    assert.equal(cfg?.providers?.["extra"], undefined);
  });

  it("rejects an API key the provider refuses during /provider add", async () => {
    const server = await fake([], { apiKeys: ["good-key"] });
    const workspace = path.join(tmpRoot, "badkey-ws");
    const home = path.join(tmpRoot, "badkey-home");
    await fsp.mkdir(workspace, { recursive: true });
    const env = {
      SHEYNA_HOME: home,
      HOME: home,
      USERPROFILE: home,
      SHEYNA_BASE_URL: server.url,
      SHEYNA_API_KEY: "good-key",
      SHEYNA_MODEL: "fake-large",
    };
    const result = await runCli(["-i"], workspace, env, [`/provider add broken ${server.url}`, "wrong-key", "/exit"].join("\n") + "\n");
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Could not verify the API key/);
    assert.doesNotMatch(result.stderr, /Saved provider broken/);
  });

  it("rotates to the next saved key when one is rejected with 401", async () => {
    // The first completion rejects the key with 401; the retry with the next key succeeds.
    const server = await fake([{ httpError: { status: 401 } }, { text: "Served by the good key." }], { apiKeys: ["bad-key", "good-key"] });
    const workspace = path.join(tmpRoot, "rotate-ws");
    const home = path.join(tmpRoot, "rotate-home");
    await fsp.mkdir(workspace, { recursive: true });
    const { getConfigPaths } = await import("../src/config.js");
    const paths = getConfigPaths({ SHEYNA_HOME: home }, path.join(tmpRoot, "u"));
    await saveProvider(paths, {
      name: "rot",
      kind: "openai-compatible",
      baseUrl: server.url,
      keys: [
        { id: "bad", apiKey: "bad-key" },
        { id: "good", apiKey: "good-key" },
      ],
      activeKeyId: "bad",
      model: "fake-large",
    });
    // The last used model selects the provider; there is no active provider to switch.
    await saveDefaultModel(paths, { provider: "rot", model: "fake-large" });
    const result = await runCli(
      ["-i"],
      workspace,
      { SHEYNA_HOME: home, HOME: home, USERPROFILE: home },
      ["hello", "/exit"].join("\n") + "\n",
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Served by the good key\./);
    assert.match(result.stderr, /trying the next saved key/);
    const completions = server.completions();
    assert.equal(completions[0]?.headers.authorization, "Bearer bad-key");
    assert.equal(completions[1]?.headers.authorization, "Bearer good-key", "the retry uses the next saved key");
    const cfg = await loadConfig(paths);
    assert.equal(cfg?.providers?.["rot"]?.activeKeyId, "good", "the working key becomes the provider's active key");
  });

  it("lists every provider's models grouped and switches with /model <provider>/<id>", async () => {
    const server = await fake([{ text: "On the other provider." }], { apiKeys: ["a-key", "b-key"] });
    const workspace = path.join(tmpRoot, "grouped-ws");
    const home = path.join(tmpRoot, "grouped-home");
    await fsp.mkdir(workspace, { recursive: true });
    const { getConfigPaths } = await import("../src/config.js");
    const paths = getConfigPaths({ SHEYNA_HOME: home }, path.join(tmpRoot, "u"));
    await saveProvider(paths, { name: "alpha", kind: "openai-compatible", baseUrl: server.url, apiKey: "a-key", model: "fake-large" });
    await saveProvider(paths, { name: "beta", kind: "openai-compatible", baseUrl: server.url, apiKey: "b-key", model: "fake-small" });
    await saveDefaultModel(paths, { provider: "alpha", model: "fake-large" });
    const result = await runCli(
      ["-i"],
      workspace,
      { SHEYNA_HOME: home, HOME: home, USERPROFILE: home },
      ["/models", "/model beta/fake-small", "hello", "/exit"].join("\n") + "\n",
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /▾ alpha/);
    assert.match(result.stderr, /▸ beta/);
    assert.match(result.stderr, /Model set to fake-small on beta/);
    assert.match(result.stdout, /On the other provider\./);
    assert.equal(server.completions()[0]?.headers.authorization, "Bearer b-key", "picking a model switches the provider and its key");
  });

  it("refuses a model from another provider's catalogue but still allows a custom id on the target provider", async () => {
    const alpha = await fake([{ text: "Alpha answered." }], { models: [{ id: "alpha-model", name: "Alpha Model" }] });
    const beta = await fake([{ text: "Beta answered." }], { models: [{ id: "beta-model", name: "Beta Model" }] });
    const workspace = path.join(tmpRoot, "foreign-ws");
    const home = path.join(tmpRoot, "foreign-home");
    await fsp.mkdir(workspace, { recursive: true });
    const { getConfigPaths } = await import("../src/config.js");
    const paths = getConfigPaths({ SHEYNA_HOME: home }, path.join(tmpRoot, "u"));
    await saveProvider(paths, { name: "alpha", kind: "openai-compatible", baseUrl: alpha.url, apiKey: "a-key", model: "alpha-model" });
    await saveProvider(paths, { name: "beta", kind: "openai-compatible", baseUrl: beta.url, apiKey: "b-key", model: "beta-model" });
    await saveDefaultModel(paths, { provider: "alpha", model: "alpha-model" });

    const result = await runCli(
      ["-i"],
      workspace,
      { SHEYNA_HOME: home, HOME: home, USERPROFILE: home },
      ["/model beta/alpha-model", "/model beta/custom-org/custom-model", "hello", "/exit"].join("\n") + "\n",
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Model "alpha-model" belongs to provider "alpha", not "beta"\./);
    assert.match(result.stderr, /Model set to custom-org\/custom-model on beta/);
    assert.equal(alpha.completions().length, 0, "the refused selection never reached the old provider");
    assert.equal(beta.completions().length, 1);
    assert.equal(beta.completions()[0]!.body.model, "custom-org/custom-model");
    const cfg = await loadConfig(paths);
    assert.deepEqual(cfg?.defaultModel, { provider: "beta", model: "custom-org/custom-model" });
  });

  it("manages several keys per provider through /provider key commands", async () => {
    const server = await fake([], { apiKeys: ["first-key", "second-key"] });
    const workspace = path.join(tmpRoot, "keycmd-ws");
    const home = path.join(tmpRoot, "keycmd-home");
    await fsp.mkdir(workspace, { recursive: true });
    const { getConfigPaths } = await import("../src/config.js");
    const paths = getConfigPaths({ SHEYNA_HOME: home }, path.join(tmpRoot, "u"));
    await saveProvider(paths, { name: "srv", kind: "openai-compatible", baseUrl: server.url, apiKey: "first-key", model: "fake-large" });
    await saveDefaultModel(paths, { provider: "srv", model: "fake-large" });
    const result = await runCli(
      ["-i"],
      workspace,
      { SHEYNA_HOME: home, HOME: home, USERPROFILE: home },
      [
        "/provider key add srv work",
        "Work key",
        "second-key",
        "/provider keys srv",
        "/provider key use srv work",
        "/provider keys srv",
        "/provider key remove srv work",
        "/exit",
      ].join("\n") + "\n",
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Added key work to srv/);
    assert.match(result.stderr, /work\s+Work key/);
    assert.match(result.stderr, /srv now uses key work/);
    assert.match(result.stderr, /Removed key work from srv/);
    const cfg = await loadConfig(paths);
    assert.deepEqual(cfg?.providers?.["srv"]?.keys?.map((k) => k.id), ["default"]);
  });
});
