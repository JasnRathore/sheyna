import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { startFakeChat, type FakeChat, type FakeChatOptions, type FakeTurn } from "./fake-chat.js";

const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");
const F = "```";
type Event = { type: string } & Record<string, any>;

interface BridgeOptions {
  apiKeys?: string[];
  apiKey?: string | null;
  args?: string[];
  setup?: (home: string, cwd: string, fake: FakeChat) => Promise<void>;
}

const SAMPLE_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

async function startBridge(script: FakeTurn[], opts: BridgeOptions = {}) {
  const fakeOpts: FakeChatOptions = opts.apiKeys ? { apiKeys: opts.apiKeys } : {};
  const fake = await startFakeChat(script, fakeOpts);
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "bridge-home-"));
  const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), "bridge-work-"));
  await opts.setup?.(home, cwd, fake);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(ANTHROPIC_|CLAUDE|SHEYNA_|SARVAM_|OPENAI_)/i.test(k)),
  );
  const apiKey = opts.apiKey === undefined ? "sk-test-key" : opts.apiKey;
  const child = spawn(process.execPath, [cliPath, "--bridge", ...(opts.args ?? [])], {
    cwd,
    env: {
      ...env,
      SHEYNA_HOME: home,
      SHEYNA_NOTIFY: "off",
      SHEYNA_TEST: "1",
      NODE_ENV: "test",
      ...(apiKey ? { SHEYNA_BASE_URL: fake.url, SHEYNA_API_KEY: apiKey } : {}),
    },
    windowsHide: true,
  });
  const events: Event[] = [];
  let seen = 0;
  let wake = () => {};
  createInterface({ input: child.stdout }).on("line", (line) => {
    events.push(JSON.parse(line) as Event);
    wake();
  });
  const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
  return {
    cwd,
    home,
    fake,
    events,
    child,
    exited,
    send: (message: object) => child.stdin.write(JSON.stringify(message) + "\n"),
    /** The next unread event of this type. */
    async next(type: string): Promise<Event> {
      const deadline = Date.now() + 20_000;
      for (;;) {
        while (seen < events.length) {
          const event = events[seen++]!;
          if (event.type === type) return event;
        }
        assert.ok(Date.now() < deadline, "timed out waiting for " + type + ": " + JSON.stringify(events));
        await new Promise<void>((resolve) => {
          wake = resolve;
          setTimeout(resolve, 100);
        });
      }
    },
    /** Wait until an unread event matches the predicate. */
    async until(predicate: (event: Event) => boolean): Promise<Event> {
      const deadline = Date.now() + 20_000;
      for (;;) {
        while (seen < events.length) {
          const event = events[seen++]!;
          if (predicate(event)) return event;
        }
        assert.ok(Date.now() < deadline, "timed out waiting for event: " + JSON.stringify(events));
        await new Promise<void>((resolve) => {
          wake = resolve;
          setTimeout(resolve, 100);
        });
      }
    },
    async stop() {
      child.kill();
      await fake.close();
    },
  };
}

describe("desktop bridge", () => {
  it("runs a turn with a shell approval, steering data and catalog, then exits on /exit", async () => {
    const bridge = await startBridge([
      { text: `${F}exec\nconst r = await tools.shell.run({ command: "echo hi" });\ntext(r.stdout.trim());\n${F}\n` },
      { text: "All **done**." },
    ]);
    try {
      await bridge.next("idle");
      const catalog = await bridge.next("catalog");
      assert.ok(catalog.models.length > 0);
      assert.deepEqual(catalog.providers, []);
      assert.equal(catalog.provider, "environment");
      assert.equal(catalog.providerKind, "openai-compatible");
      assert.equal(catalog.baseUrl, bridge.fake.url);
      assert.ok(!JSON.stringify(bridge.events).includes("sk-test-key"), "API keys never reach the client");

      bridge.send({ type: "complete", id: 7, line: "/comp" });
      assert.equal((await bridge.next("completion")).result.line, "/compact ");

      bridge.send({ type: "submit", text: "say hi" });
      const question = await bridge.next("question");
      assert.equal(question.kind, "approval");
      assert.equal(question.context.command, "echo hi");
      bridge.send({ type: "answer", id: question.id, value: "y" });
      assert.equal((await bridge.next("exec_result")).output, "hi");
      assert.equal((await bridge.next("delta")).text.startsWith("All"), true);
      const summary = await bridge.next("summary");
      assert.equal(summary.requests, 2);
      assert.equal(typeof summary.usage.promptTokens, "number");
      await bridge.next("idle");

      bridge.send({ type: "request", id: 60, method: "usage" });
      const usage = await bridge.next("response");
      assert.equal(usage.id, 60);
      assert.equal(typeof usage.result.usage.promptTokens, "number");

      bridge.send({ type: "request", id: 61, method: "changes" });
      const changes = await bridge.next("response");
      assert.equal(changes.id, 61);
      assert.equal(typeof changes.result.repository, "boolean");
      assert.equal(typeof changes.result.status, "string");
      assert.equal(typeof changes.result.patch, "string");

      bridge.send({ type: "submit", text: "/exit", silent: true });
      await bridge.next("closed");
      assert.equal(await bridge.exited, 0);
    } finally {
      await bridge.stop();
    }
  });

  it("runs model, effort, thinking and provider commands while a turn is still running", async () => {
    const bridge = await startBridge([{ text: "Working slowly on it.", textChunkSize: 1, delayMs: 150 }]);
    try {
      await bridge.next("idle");
      await bridge.next("catalog");
      bridge.send({ type: "submit", text: "start the task" });
      await bridge.next("busy");

      bridge.send({ type: "submit", text: "/model fake-small", silent: true });
      assert.equal((await bridge.next("catalog")).model, "fake-small");
      bridge.send({ type: "submit", text: "/effort high", silent: true });
      assert.equal((await bridge.next("catalog")).effort, "high");
      bridge.send({ type: "submit", text: "/thinking on", silent: true });
      assert.equal((await bridge.next("catalog")).thinking, true);

      bridge.send({ type: "submit", text: `/provider add second ${bridge.fake.url}`, silent: true });
      const question = await bridge.next("question");
      assert.equal(question.kind, "secret");
      bridge.send({ type: "answer", id: question.id, value: "second-key" });
      const providerCatalog = await bridge.until((e) => e.type === "catalog" && Array.isArray(e.providers) && e.providers.includes("second"));
      assert.deepEqual(providerCatalog.providers, ["second"]);
      assert.equal(bridge.events.filter((event) => event.type === "idle").length, 1, "the turn had not finished yet");

      await bridge.next("idle");
      const lastCatalog = [...bridge.events].reverse().find((event) => event.type === "catalog");
      assert.equal(lastCatalog?.model, "fake-small", "the old reply's model does not undo the choice");
      const cfg = JSON.parse(await fsp.readFile(path.join(bridge.home, "config.json"), "utf8")) as {
        providers?: Record<string, { apiKey?: string; keys?: { id: string; apiKey: string }[] }>;
      };
      assert.equal(cfg.providers?.["second"]?.keys?.[0]?.apiKey, "second-key");
    } finally {
      await bridge.stop();
    }
  });

  it("manages providers through bridge requests: save, check, export, import and remove", async () => {
    const bridge = await startBridge([{ text: "unused" }]);
    try {
      await bridge.next("idle");
      await bridge.next("catalog");

      bridge.send({
        type: "request",
        id: 30,
        method: "saveProvider",
        params: { name: "sarvam-test", kind: "sarvam", baseUrl: bridge.fake.url, apiKey: "sk_sarvam_x" },
      });
      const saved = await bridge.next("response");
      assert.equal(saved.id, 30);
      assert.equal(saved.result.provider.name, "sarvam-test");
      assert.equal(saved.result.provider.model, "fake-large");
      assert.deepEqual(saved.result.providers, ["sarvam-test"]);

      bridge.send({ type: "request", id: 31, method: "checkProviders", params: { name: "sarvam-test" } });
      const checked = await bridge.next("response");
      assert.equal(checked.result.results[0].status, "valid");
      assert.equal(checked.result.results[0].kind, "sarvam");
      assert.ok(checked.result.results[0].modelCount > 0);

      bridge.send({ type: "request", id: 32, method: "exportProviders" });
      const exported = await bridge.next("response");
      assert.equal(exported.result.version, 1);
      assert.equal(exported.result.providers["sarvam-test"].apiKey, "sk_sarvam_x");
      assert.deepEqual(exported.result.providers["sarvam-test"].keys, [{ id: "default", apiKey: "sk_sarvam_x" }]);
      assert.equal(exported.result.activeProvider, null, "saving a provider no longer makes it active");

      bridge.send({
        type: "request",
        id: 33,
        method: "importProviders",
        params: {
          data: {
            providers: {
              imported: { kind: "openai-compatible", baseUrl: "http://localhost:11434/v1", model: "qwen3" },
            },
          },
          overwrite: true,
        },
      });
      const imported = await bridge.next("response");
      assert.equal(imported.result.imported, 1);
      assert.deepEqual(imported.result.providers, ["imported", "sarvam-test"]);

      bridge.send({ type: "request", id: 34, method: "checkProviders", params: { name: "imported" } });
      const checkLocal = await bridge.next("response");
      assert.equal(checkLocal.result.results[0].status, "error", "an unreachable local server reports an error without crashing");
      assert.equal(typeof checkLocal.result.results[0].error, "string");

      bridge.send({ type: "request", id: 35, method: "removeProvider", params: { name: "sarvam-test" } });
      const removed = await bridge.next("response");
      assert.equal(removed.result.removed, true);
      assert.deepEqual(removed.result.providers, ["imported"]);
      // Removing a provider that was not selected leaves the selection alone.
      const catalog = await bridge.until((e) => e.type === "catalog" && Array.isArray(e.providers) && e.providers.length === 1);
      assert.equal(catalog.provider, "environment");
      assert.equal(catalog.model, "fake-large");
      assert.deepEqual(catalog.providerGroups.map((g) => g.provider), ["environment", "imported"]);

    } finally {
      await bridge.stop();
    }
  });

  it("starts with no provider configured and selects the first provider saved through the bridge", async () => {
    const bridge = await startBridge([{ text: "Configured and ready." }], { apiKey: null, apiKeys: ["sk_sarvam_ui"] });
    try {
      await bridge.next("idle");
      const initial = await bridge.next("catalog");
      assert.equal(initial.provider, "");
      assert.deepEqual(initial.providers, []);
      assert.deepEqual(initial.models, []);

      bridge.send({
        type: "request",
        id: 50,
        method: "saveProvider",
        params: { name: "sarvam", kind: "sarvam", baseUrl: bridge.fake.url, apiKey: "sk_sarvam_ui" },
      });
      const saved = await bridge.next("response");
      assert.equal(saved.id, 50);
      assert.equal(saved.result.provider.name, "sarvam");
      assert.equal(saved.result.provider.keys?.[0]?.apiKey, "sk_sarvam_ui");
      assert.equal(saved.result.provider.activeKeyId, "default");

      const catalog = await bridge.until((e) => e.type === "catalog" && e.provider === "sarvam");
      assert.deepEqual(catalog.providers, ["sarvam"]);
      assert.equal(catalog.model, "fake-large");
      assert.ok(catalog.models.length > 0);
      assert.equal(catalog.baseUrl, bridge.fake.url);
      assert.deepEqual(catalog.providerGroups?.map((g) => g.provider), ["sarvam"]);
      assert.equal(catalog.providerGroups?.[0]?.models?.some((m) => m.id === "fake-large"), true);

      const cfg = JSON.parse(await fsp.readFile(path.join(bridge.home, "config.json"), "utf8")) as {
        activeProvider?: string;
        defaultModel?: { provider: string; model: string };
      };
      assert.equal(cfg.activeProvider, undefined, "there is no active provider any more");
      assert.deepEqual(cfg.defaultModel, { provider: "sarvam", model: "fake-large" });

      bridge.send({ type: "submit", text: "say hi" });
      assert.equal((await bridge.next("delta")).text, "Configured and ready.");
      await bridge.next("idle");
      assert.equal(bridge.fake.completions()[0]!.headers.authorization, "Bearer sk_sarvam_ui");
    } finally {
      await bridge.stop();
    }
  });

  it("keeps the bridge alive when a saved key is rejected and does not ask for a new key", async () => {
    const bridge = await startBridge([{ text: "Fixed and ready." }], { apiKey: "bad-key", apiKeys: ["good-key"] });
    try {
      await bridge.next("idle");
      const initial = await bridge.next("catalog");
      assert.equal(initial.provider, "environment");
      assert.equal(bridge.events.some((event) => event.type === "question"), false, "no stray rekey prompt");
      const note = bridge.events.find((event) => event.type === "note" && String(event.text).includes("Could not list models"));
      assert.ok(note, "the rejected key is reported as a note");
      assert.match(String(note.text), /rejected|401/);

      bridge.send({
        type: "request",
        id: 70,
        method: "saveProvider",
        params: { name: "fixed", kind: "openai-compatible", baseUrl: bridge.fake.url, apiKey: "good-key" },
      });
      const saved = await bridge.next("response");
      assert.equal(saved.id, 70);
      // The rejected environment key stays selected until a model is picked on the new provider.
      await bridge.until((e) => e.type === "catalog" && e.provider === "environment" && e.providerGroups.some((g) => g.provider === "fixed"));
      bridge.send({ type: "request", id: 71, method: "useModel", params: { provider: "fixed", model: "fake-large" } });
      assert.equal((await bridge.next("response")).id, 71);
      await bridge.until((e) => e.type === "catalog" && e.provider === "fixed" && e.model === "fake-large");
      bridge.send({ type: "submit", text: "hello" });
      assert.equal((await bridge.next("delta")).text, "Fixed and ready.");
      await bridge.next("idle");
      assert.equal(bridge.fake.completions()[0]!.headers.authorization, "Bearer good-key");
    } finally {
      await bridge.stop();
    }
  });

  it("updates the running client when the active provider's key changes", async () => {
    const bridge = await startBridge([{ text: "First." }, { text: "Second." }], { apiKey: null, apiKeys: ["old-key", "new-key"] });
    try {
      await bridge.next("idle");
      await bridge.next("catalog");
      bridge.send({
        type: "request",
        id: 80,
        method: "saveProvider",
        params: { name: "local", kind: "openai-compatible", baseUrl: bridge.fake.url, apiKey: "old-key" },
      });
      await bridge.next("response");
      await bridge.until((e) => e.type === "catalog" && e.provider === "local");
      bridge.send({ type: "submit", text: "first" });
      assert.equal((await bridge.next("delta")).text, "First.");
      await bridge.next("idle");

      bridge.send({
        type: "request",
        id: 81,
        method: "saveProvider",
        params: { name: "local", kind: "openai-compatible", baseUrl: bridge.fake.url, apiKey: "new-key" },
      });
      const saved = await bridge.next("response");
      assert.equal(saved.id, 81);
      bridge.send({ type: "submit", text: "second" });
      assert.equal((await bridge.next("delta")).text, "Second.");
      await bridge.next("idle");
      const last = bridge.fake.completions()[1]!;
      assert.equal(last.headers.authorization, "Bearer new-key");
    } finally {
      await bridge.stop();
    }
  });

  it("activates an imported provider when none is configured", async () => {
    const bridge = await startBridge([{ text: "Imported and ready." }], { apiKey: null, apiKeys: ["imported-key"] });
    try {
      await bridge.next("idle");
      const initial = await bridge.next("catalog");
      assert.equal(initial.provider, "");
      bridge.send({
        type: "request",
        id: 90,
        method: "importProviders",
        params: {
          data: {
            version: 1,
            activeProvider: "imported",
            providers: { imported: { kind: "openai-compatible", baseUrl: bridge.fake.url, apiKey: "imported-key" } },
          },
          overwrite: true,
        },
      });
      const imported = await bridge.next("response");
      assert.equal(imported.result.imported, 1);
      const catalog = await bridge.until((e) => e.type === "catalog" && e.provider === "imported");
      assert.deepEqual(catalog.providers, ["imported"]);
      bridge.send({ type: "submit", text: "hi" });
      assert.equal((await bridge.next("delta")).text, "Imported and ready.");
      await bridge.next("idle");
      assert.equal(bridge.fake.completions()[0]!.headers.authorization, "Bearer imported-key");
    } finally {
      await bridge.stop();
    }
  });

  it("shows a clear error when a message is sent before any provider is configured", async () => {
    const bridge = await startBridge([{ text: "Now it works." }], { apiKey: null });
    try {
      await bridge.next("idle");
      await bridge.next("catalog");
      bridge.send({ type: "submit", text: "hello" });
      const note = await bridge.until((e) => e.type === "note" && e.level === "error");
      assert.match(note.text, /No model provider is configured/);
      assert.equal(bridge.fake.completions().length, 0);

      bridge.send({
        type: "request",
        id: 51,
        method: "saveProvider",
        params: { name: "custom", kind: "openai-compatible", baseUrl: bridge.fake.url, apiKey: "local-key" },
      });
      await bridge.next("response");
      await bridge.until((e) => e.type === "catalog" && e.provider === "custom");
      bridge.send({ type: "submit", text: "hello again" });
      assert.equal((await bridge.next("delta")).text, "Now it works.");
      await bridge.next("idle");
      assert.equal(bridge.fake.completions().length, 1);
    } finally {
      await bridge.stop();
    }
  });

  it("renames local sessions and /new starts a fresh conversation", async () => {
    const bridge = await startBridge([{ text: "First answer." }, { text: "Second answer." }]);
    try {
      await bridge.next("idle");
      await bridge.next("catalog");
      bridge.send({ type: "submit", text: "Fix the parser" });
      assert.equal((await bridge.next("delta")).text, "First answer.");
      await bridge.next("idle");

      const catalog = [...bridge.events].reverse().find((event) => event.type === "catalog" && typeof event.sessionId === "string");
      const sessionId = String(catalog!.sessionId);
      bridge.send({ type: "request", id: 21, method: "renameSession", params: { id: sessionId, title: "Better name" } });
      const renamed = await bridge.next("response");
      assert.equal(renamed.id, 21);
      assert.equal(renamed.result.sessions[0].title, "Better name");
      assert.equal(renamed.result.sessionId, sessionId);
      assert.equal(bridge.fake.requests.filter((r) => r.method === "PUT" || r.method === "DELETE").length, 0, "renames stay local");

      bridge.send({ type: "submit", text: "/new", silent: true });
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "next task" });
      assert.equal((await bridge.next("delta")).text, "Second answer.");
      await bridge.next("idle");
      const completions = bridge.fake.completions();
      assert.equal(completions.length, 2);
      assert.equal(completions[1]!.body.messages.length, 2, "the /new message starts a fresh conversation");
      assert.match(String(completions[1]!.body.messages[1].content), /next task/);
    } finally {
      await bridge.stop();
    }
  });

  it("attaches a pasted image to the next message", async () => {
    const bridge = await startBridge([{ text: "seen" }]);
    try {
      await bridge.next("idle");
      bridge.send({ type: "request", id: 7, method: "pasteImage", params: { type: "image/png", data: SAMPLE_PNG.toString("base64") } });
      bridge.send({ type: "submit", text: "look" });
      const note = await bridge.until((event) => event.type === "note" && event.text.startsWith("Attached "));
      assert.match(note.text, /pasted\.png \(image, image\/png, 12 B\)/);
      await bridge.next("idle");
      const content = bridge.fake.completions()[0]!.body.messages[1].content as Array<{ type: string; image_url?: { url: string } }>;
      assert.equal(content[0]?.type, "text");
      assert.equal(content[1]?.type, "image_url");
      assert.equal(content[1]?.image_url?.url, "data:image/png;base64," + SAMPLE_PNG.toString("base64"));
    } finally {
      await bridge.stop();
    }
  });

  it("attaches files outside the workspace to the next message and echoes them", async () => {
    const outside = await fsp.mkdtemp(path.join(os.tmpdir(), "bridge-outside-"));
    const file = path.join(outside, "notes.md");
    await fsp.writeFile(file, "outside notes\n", "utf8");
    const bridge = await startBridge([{ text: "read it" }]);
    try {
      await bridge.next("idle");
      bridge.send({ type: "request", id: 7, method: "attachFiles", params: { paths: [file] } });
      bridge.send({ type: "submit", text: "look at this", attachments: [file] });
      const user = await bridge.next("user");
      assert.equal(user.text, "look at this");
      assert.deepEqual(user.attachments, [file]);
      const note = await bridge.until((event) => event.type === "note" && event.text.startsWith("Attached "));
      assert.ok(note.text.endsWith("notes.md (text, 1 line, 14 B)"), note.text);
      await bridge.next("idle");
      const content = bridge.fake.completions()[0]!.body.messages[1].content as string;
      assert.ok(content.includes('<attached_file path="' + file + '">'));
      assert.ok(content.includes("outside notes"));
    } finally {
      await bridge.stop();
      await fsp.rm(outside, { recursive: true, force: true });
    }
  });

  it("reads a saved session's transcript without attaching to it", async () => {
    const bridge = await startBridge([{ text: "unused" }]);
    try {
      await bridge.next("idle");
      await bridge.next("catalog");
      const id = "20260101-000000-abcd";
      const file = path.join(bridge.home, "sessions", id + ".jsonl");
      await fsp.mkdir(path.dirname(file), { recursive: true });
      const lines = [
        { type: "session", v: 1, id, workspace: bridge.cwd, createdAt: "2026-01-01T00:00:00.000Z", model: "m" },
        { type: "state", model: "m", provider: "tokenharbour", pending: [] },
        { type: "user", text: "hello", at: "2026-01-01T00:00:01.000Z" },
        { type: "assistant", text: "hi", at: "2026-01-01T00:00:02.000Z" },
        { type: "permissions", mode: "ask", allShell: false, allWrites: false, prefixes: [], at: "2026-01-01T00:00:03.000Z" },
      ];
      await fsp.writeFile(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
      bridge.send({ type: "request", id: 9, method: "transcript", params: { id } });
      const response = await bridge.next("response");
      assert.equal(response.id, 9);
      assert.equal(response.result.id, id);
      assert.equal(response.result.mode, "ask");
      assert.equal(response.result.provider, "tokenharbour");
      assert.deepEqual(response.result.history, [
        { kind: "user", text: "hello" },
        { kind: "assistant", text: "hi" },
      ]);
      bridge.send({ type: "request", id: 10, method: "transcript", params: { id: "../outside" } });
      const missing = await bridge.next("response");
      assert.equal(missing.id, 10);
      assert.match(missing.error, /no longer exists/);
    } finally {
      await bridge.stop();
    }
  });

  it("settles sessions, saves settling settings, auto-settles old sessions and exports session data", async () => {
    const oldId = "20260101-000000-abcd";
    const recentId = "20261223-000000-recent";
    const recentAt = new Date(Date.now() - 86_400_000).toISOString();
    const bridge = await startBridge([{ text: "unused" }], {
      setup: async (home, cwd) => {
        const dir = path.join(home, "sessions");
        await fsp.mkdir(dir, { recursive: true });
        const write = async (id: string, at: string) => {
          const lines = [
            { type: "session", v: 1, id, workspace: cwd, createdAt: at, model: "fake-large" },
            { type: "user", text: "task " + id, at },
            { type: "assistant", text: "answer " + id, at },
            { type: "exchange", user: "task " + id, assistant: "answer " + id, at },
          ];
          const file = path.join(dir, id + ".jsonl");
          await fsp.writeFile(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
          await fsp.writeFile(
            path.join(dir, id + ".messages.json"),
            JSON.stringify([{ role: "user", content: "task " + id }]) + "\n",
            "utf8",
          );
          const t = new Date(at);
          await fsp.utimes(file, t, t);
        };
        await write(oldId, "2026-01-01T00:00:00.000Z");
        await write(recentId, recentAt);
      },
    });
    try {
      await bridge.next("idle");
      const catalog = await bridge.next("catalog");
      assert.equal(catalog.sessions.find((s: { id: string }) => s.id === oldId)?.settled, true, "old session auto-settled");
      assert.equal(catalog.sessions.find((s: { id: string }) => s.id === recentId)?.settled, false);

      bridge.send({ type: "request", id: 21, method: "settleSession", params: { id: recentId, settled: true } });
      const settled = await bridge.next("response");
      assert.equal(settled.id, 21);
      assert.equal(settled.result.id, recentId);
      assert.equal(settled.result.settled, true);
      assert.equal(settled.result.sessions.find((s: { id: string }) => s.id === recentId)?.settled, true);

      bridge.send({ type: "request", id: 22, method: "settleSession", params: { id: oldId, settled: false } });
      const unsettled = await bridge.next("response");
      assert.equal(unsettled.result.sessions.find((s: { id: string }) => s.id === oldId)?.settled, false);

      bridge.send({ type: "request", id: 23, method: "settleSession", params: { id: "missing-session", settled: true } });
      const missing = await bridge.next("response");
      assert.equal(missing.id, 23);
      assert.match(missing.error, /no longer exists/);

      bridge.send({ type: "request", id: 24, method: "getSessionSettings" });
      const defaults = await bridge.next("response");
      assert.deepEqual(defaults.result, { autoSettleDays: 7 });

      bridge.send({ type: "request", id: 25, method: "saveSessionSettings", params: { autoSettleDays: 30 } });
      const saved = await bridge.next("response");
      assert.equal(saved.id, 25);
      assert.deepEqual(saved.result.settings, { autoSettleDays: 30 });
      const cfg = JSON.parse(await fsp.readFile(path.join(bridge.home, "config.json"), "utf8")) as {
        sessionSettings?: { autoSettleDays?: number };
      };
      assert.deepEqual(cfg.sessionSettings, { autoSettleDays: 30 });

      bridge.send({ type: "request", id: 26, method: "exportSessions" });
      const exported = await bridge.next("response");
      assert.equal(exported.id, 26);
      assert.equal(exported.result.version, 1);
      assert.deepEqual(exported.result.settings, { autoSettleDays: 30 });
      const oldExport = exported.result.sessions.find((s: { id: string }) => s.id === oldId);
      assert.ok(oldExport);
      assert.equal(oldExport.workspace, bridge.cwd);
      assert.equal(oldExport.settled, false);
      assert.deepEqual(oldExport.history, [
        { kind: "user", text: "task " + oldId },
        { kind: "assistant", text: "answer " + oldId },
      ]);
      assert.deepEqual(oldExport.messages, [{ role: "user", content: "task " + oldId }], "messages are included in the export");
      assert.ok(!JSON.stringify(exported.result).includes("sk-test-key"));
    } finally {
      await bridge.stop();
    }
  });

  it("unsettles a settled session when it is resumed", async () => {
    const id = "20260101-000000-abcd";
    const bridge = await startBridge([{ text: "unused" }], {
      args: ["--resume", id],
      setup: async (home, cwd) => {
        const dir = path.join(home, "sessions");
        await fsp.mkdir(dir, { recursive: true });
        const lines = [
          { type: "session", v: 1, id, workspace: cwd, createdAt: "2026-01-01T00:00:00.000Z", model: "fake-large" },
          { type: "user", text: "old task", at: "2026-01-01T00:00:01.000Z" },
          { type: "assistant", text: "old answer", at: "2026-01-01T00:00:02.000Z" },
          { type: "exchange", user: "old task", assistant: "old answer", at: "2026-01-01T00:00:02.000Z" },
          { type: "settle", settled: true, at: "2026-01-08T00:00:00.000Z" },
        ];
        await fsp.writeFile(path.join(dir, id + ".jsonl"), lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
      },
    });
    try {
      await bridge.next("idle");
      const catalog = await bridge.next("catalog");
      assert.equal(catalog.sessions.find((s: { id: string }) => s.id === id)?.settled, false);
      const file = await fsp.readFile(path.join(bridge.home, "sessions", id + ".jsonl"), "utf8");
      assert.match(file, /"type":"settle","settled":false/);
    } finally {
      await bridge.stop();
    }
  });

  it("deletes a session's transcript and message sidecar without touching other sessions", async () => {
    const bridge = await startBridge([{ text: "First answer." }]);
    try {
      await bridge.next("idle");
      await bridge.next("catalog");
      bridge.send({ type: "submit", text: "remember this" });
      await bridge.next("idle");
      const catalog = [...bridge.events].reverse().find((event) => event.type === "catalog" && typeof event.sessionId === "string");
      const id = String(catalog!.sessionId);
      bridge.send({ type: "request", id: 41, method: "deleteSession", params: { id } });
      const deleted = await bridge.next("response");
      assert.equal(deleted.id, 41);
      assert.equal(deleted.result.deletedConversations, undefined);
      assert.notEqual(deleted.result.sessionId, id, "a fresh session replaces the deleted one");
      const files = await fsp.readdir(path.join(bridge.home, "sessions"));
      assert.equal(files.some((name) => name.startsWith(id)), false, "both the transcript and messages file are removed");
      assert.equal(bridge.fake.requests.filter((r) => r.method === "DELETE").length, 0, "deleting a session makes no remote calls");
    } finally {
      await bridge.stop();
    }
  });

  it("resumes a session with its saved messages and sends them to the model", async () => {
    const id = "20260101-000000-abcd";
    const bridge = await startBridge([{ text: "Carried on." }], {
      args: ["--resume", id],
      setup: async (home, cwd) => {
        const file = path.join(home, "sessions", id + ".jsonl");
        await fsp.mkdir(path.dirname(file), { recursive: true });
        const lines = [
          { type: "session", v: 1, id, workspace: cwd, createdAt: "2026-01-01T00:00:00.000Z", model: "fake-large" },
          { type: "user", text: "earlier question", at: "2026-01-01T00:00:01.000Z" },
          { type: "assistant", text: "earlier answer", at: "2026-01-01T00:00:02.000Z" },
          { type: "exchange", user: "earlier question", assistant: "earlier answer", at: "2026-01-01T00:00:02.000Z" },
          {
            type: "state",
            model: "fake-large",
            pending: [],
            carryOver: null,
            mode: "edit",
            effort: "medium",
            project: "",
            contextChars: 10,
          },
        ];
        await fsp.writeFile(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
        await fsp.writeFile(
          path.join(home, "sessions", id + ".messages.json"),
          JSON.stringify([
            { role: "system", content: "You are sheyna" },
            { role: "user", content: "earlier question" },
            { role: "assistant", content: "earlier answer" },
          ]) + "\n",
          "utf8",
        );
      },
    });
    try {
      await bridge.next("idle");
      await bridge.next("catalog");
      bridge.send({ type: "submit", text: "next step" });
      assert.equal((await bridge.next("delta")).text, "Carried on.");
      await bridge.next("idle");
      const messages = bridge.fake.completions()[0]!.body.messages as Array<{ role: string; content: unknown }>;
      assert.deepEqual(messages.map((m) => m.role), ["system", "user", "assistant", "user"]);
      assert.equal(messages[0]!.content, "You are sheyna");
      assert.equal(messages[1]!.content, "earlier question");
      assert.equal(messages[2]!.content, "earlier answer");
      assert.ok(String(messages[3]!.content).endsWith("next step"));
    } finally {
      await bridge.stop();
    }
  });

  it("restores a resumed session's provider and model together and refuses a foreign model", async () => {
    const id = "20260101-000000-prov";
    const bridge = await startBridge([{ text: "Resumed." }], {
      args: ["--resume", id],
      setup: async (home, cwd, fake) => {
        const { getConfigPaths, saveProvider } = await import("../src/config.js");
        const paths = getConfigPaths({ SHEYNA_HOME: home }, cwd);
        await saveProvider(paths, {
          name: "alpha",
          kind: "openai-compatible",
          baseUrl: fake.url,
          apiKey: "saved-key",
          model: "fake-small",
          models: ["fake-large"],
        });
        await saveProvider(paths, {
          name: "beta",
          kind: "openai-compatible",
          baseUrl: fake.url,
          apiKey: "other-key",
          model: "beta-only",
          models: ["beta-only"],
        });
        await fsp.mkdir(path.join(home, "sessions"), { recursive: true });
        const lines = [
          { type: "session", v: 1, id, workspace: cwd, createdAt: "2026-01-01T00:00:00.000Z", model: "beta-only" },
          { type: "state", model: "beta-only", provider: "alpha", pending: [] },
          { type: "user", text: "old task", at: "2026-01-01T00:00:01.000Z" },
          { type: "assistant", text: "old answer", at: "2026-01-01T00:00:02.000Z" },
        ];
        await fsp.writeFile(path.join(home, "sessions", id + ".jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
      },
    });
    try {
      await bridge.next("idle");
      const catalog = await bridge.next("catalog");
      assert.equal(catalog.provider, "alpha");
      assert.equal(catalog.model, "fake-small", "a foreign catalogued model is replaced by the provider's own model");
      const cfg = JSON.parse(await fsp.readFile(path.join(bridge.home, "config.json"), "utf8")) as { defaultModel?: unknown };
      assert.equal(cfg.defaultModel, undefined, "attaching does not rewrite the saved default model");

      bridge.send({ type: "submit", text: "go on" });
      await bridge.next("idle");
      const completion = bridge.fake.completions()[0]!;
      assert.equal(completion.body.model, "fake-small");
      assert.equal(completion.headers.authorization, "Bearer saved-key", "the provider's client and key switch with the model");
    } finally {
      await bridge.stop();
    }
  });

  it("shows a write preview in ask mode, and exits when the host closes stdin", async () => {
    const bridge = await startBridge([
      { text: `${F}exec\nawait tools.fs.writeFile({ path: "a.txt", content: "x" });\n${F}\n` },
      { text: "ok" },
    ]);
    try {
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "/mode ask", silent: true });
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "write it" });
      const question = await bridge.next("question");
      assert.equal(question.kind, "write-approval");
      assert.equal(question.context.path, "a.txt");
      bridge.send({ type: "answer", id: question.id, value: "y" });
      await bridge.next("idle");
      assert.equal(await fsp.readFile(path.join(bridge.cwd, "a.txt"), "utf8"), "x");

      bridge.child.stdin.end();
      assert.equal(await bridge.exited, 0);
    } finally {
      await bridge.stop();
    }
  });
});
