import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { startFakeChat } from "./fake-chat.js";

const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");
type Event = { type: string } & Record<string, any>;

async function startBridge() {
  const fake = await startFakeChat([]);
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "voice-rpc-home-"));
  const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), "voice-rpc-work-"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ANTHROPIC_|CLAUDE|SHEYNA_|SARVAM_|OPENAI_)/i.test(k)));
  const child = spawn(process.execPath, [cliPath, "--bridge"], {
    cwd,
    env: { ...env, SHEYNA_HOME: home, SHEYNA_NOTIFY: "off", SHEYNA_TEST: "1", NODE_ENV: "test", SHEYNA_BASE_URL: fake.url, SHEYNA_API_KEY: "sk-test-key" },
    windowsHide: true,
  });
  const events: Event[] = [];
  let seen = 0;
  let wake = () => {};
  createInterface({ input: child.stdout }).on("line", (line) => {
    events.push(JSON.parse(line) as Event);
    wake();
  });
  const wait = async (match: (event: Event) => boolean, what: string): Promise<Event> => {
    const deadline = Date.now() + 20_000;
    for (;;) {
      while (seen < events.length) {
        const event = events[seen++]!;
        if (match(event)) return event;
      }
      assert.ok(Date.now() < deadline, "timed out waiting for " + what);
      await new Promise<void>((resolve) => {
        wake = resolve;
        setTimeout(resolve, 100);
      });
    }
  };
  let requestId = 100;
  return {
    next: (type: string) => wait((e) => e.type === type, type),
    async rpc<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      const id = ++requestId;
      child.stdin.write(JSON.stringify({ type: "request", id, method, params }) + "\n");
      const res = await wait((e) => e.type === "response" && e.id === id, "response " + method);
      if (res.error !== undefined) throw new Error(String(res.error));
      return res.result as T;
    },
    async stop() {
      child.kill();
      await fake.close();
      await fsp.rm(home, { recursive: true, force: true }).catch(() => {});
      await fsp.rm(cwd, { recursive: true, force: true }).catch(() => {});
    },
  };
}

describe("voice bridge RPCs", () => {
  it("saves language and tts settings and refuses spoken replies while tts is off", async () => {
    const bridge = await startBridge();
    try {
      await bridge.next("catalog");
      assert.deepEqual(await bridge.rpc("voiceSettings"), {});
      const saved = await bridge.rpc<{ lang: string; tts: boolean }>("saveVoiceSettings", { lang: "mr-IN", tts: true });
      assert.deepEqual(saved, { lang: "mr-IN", tts: true });
      const off = await bridge.rpc<{ lang: string; tts: boolean }>("saveVoiceSettings", { tts: false });
      assert.deepEqual(off, { lang: "mr-IN", tts: false });
      await assert.rejects(bridge.rpc("voiceSpeak", { text: "hello" }), /turned off/i);
      await assert.rejects(bridge.rpc("voiceTeachQuestion", { diff: "d" }), /Unknown|method|not/i);
    } finally {
      await bridge.stop();
    }
  });
});
