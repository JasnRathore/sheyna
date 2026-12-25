import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { loadConfig, saveActiveProvider, saveProvider } from "../src/config.js";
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
    assert.equal(cfg?.activeProvider, "custom");
    assert.equal(cfg?.providers?.["custom"]?.kind, "openai-compatible");
    assert.equal(cfg?.providers?.["custom"]?.baseUrl, server.url);
    assert.equal(cfg?.providers?.["custom"]?.apiKey, "test-key");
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

    // SHEYNA_BASE_URL wins for this run, so the active provider stays the environment endpoint.
    const result = await runCli(["-i"], workspace, env, "/provider list\n/exit\n");
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Current: environment/);
    assert.match(result.stderr, /sarvam\s+sarvam\s+\(key saved\)/);
    assert.match(result.stderr, /use <name>/);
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
    assert.match(result.stderr, /Switched to provider local/);
    assert.match(result.stdout, /Switched answer\./);
    // The message after the switch was sent with the new provider's key.
    const completion = server.completions()[server.completions().length - 1];
    assert.equal(completion?.headers.authorization, "Bearer local-secret");

    const { getConfigPaths } = await import("../src/config.js");
    const paths = getConfigPaths({ SHEYNA_HOME: home }, path.join(tmpRoot, "u"));
    const cfg = await loadConfig(paths);
    assert.equal(cfg?.activeProvider, "local");
    assert.equal(cfg?.providers?.["local"]?.apiKey, "local-secret");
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
});
