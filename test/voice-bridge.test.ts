import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { startFakeChat, type FakeTurn } from "./fake-chat.js";

const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");
const F = "```";
type Event = { type: string } & Record<string, any>;

async function startBridge(script: FakeTurn[], setup: (cwd: string) => Promise<void>) {
  const fake = await startFakeChat(script);
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "voice-bridge-home-"));
  const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), "voice-bridge-work-"));
  await setup(cwd);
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
  const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
  const wait = async (match: (event: Event) => boolean, what: string): Promise<Event> => {
    const deadline = Date.now() + 20_000;
    for (;;) {
      while (seen < events.length) {
        const event = events[seen++]!;
        if (match(event)) return event;
      }
      assert.ok(Date.now() < deadline, "timed out waiting for " + what + ": " + JSON.stringify(events.slice(-12)));
      await new Promise<void>((resolve) => {
        wake = resolve;
        setTimeout(resolve, 100);
      });
    }
  };
  let requestId = 100;
  return {
    cwd,
    fake,
    events,
    child,
    exited,
    send: (message: object) => child.stdin.write(JSON.stringify(message) + "\n"),
    next: (type: string) => wait((e) => e.type === type, type),
    until: (match: (event: Event) => boolean, what: string) => wait(match, what),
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

describe("voice harness over the desktop bridge", () => {
  it("resolves terms, confirms the plan, runs only after yes, explains, teaches and undoes", async () => {
    const original = "export const login = false;\n";
    const diff = "--- a/src/login.ts\n+++ b/src/login.ts\n@@ -1 +1 @@\n-export const login = false;\n+export const login = true;\n";
    const bridge = await startBridge(
      [
        { text: JSON.stringify({ kind: "edit", summary: "src/login.ts मधील login check बदलले", files: ["src/login.ts"] }) },
        { text: JSON.stringify({ kind: "edit", summary: "src/login.ts मधील login check बदलले", files: ["src/login.ts"] }) },
        { text: `${F}exec\nawait tools.fs.writeFile({ path: "src/login.ts", content: "export const login = true;\\n" });\n${F}\n` },
        { text: "बदल पूर्ण झाला." },
        { text: "लॉगिन फाइल बदलली.\n\n" + F + "ts\nconst login = true;\n" + F + "\nआता लॉगिन नेहमी यशस्वी होते. टेस्ट पास होतो." },
        { text: "जर `login` false केले तर काय होईल?" },
        { text: "HINT: login ची value पाहा.\nEXPLANATION: login false असेल तर लॉगिन नाकारले जाईल." },
      ],
      async (cwd) => {
        await fsp.mkdir(path.join(cwd, "src"), { recursive: true });
        await fsp.writeFile(path.join(cwd, "src", "login.ts"), original, "utf8");
        await fsp.writeFile(path.join(cwd, "package.json"), JSON.stringify({ name: "sample-app", scripts: { test: "node --test" } }), "utf8");
      },
    );
    try {
      await bridge.next("idle");
      await bridge.next("catalog");

      // Settings RPC round-trip.
      assert.deepEqual(await bridge.rpc("voiceSettings"), {});
      const saved = await bridge.rpc<{ lang: string }>("saveVoiceSettings", { lang: "mr-IN" });
      assert.equal(saved.lang, "mr-IN");
      assert.equal(bridge.fake.completions().length, 0, "no model calls before a request");

      // Term resolver RPC: "login file" -> src/login.ts in Marathi.
      const resolved = await bridge.rpc<{ lang: string; resolved: string; ambiguous: unknown[] }>("voiceResolve", {
        text: "login फाइल बदल",
        lang: "mr-IN",
      });
      assert.equal(resolved.lang, "mr-IN");
      assert.match(resolved.resolved, /src\/login\.ts/);
      assert.equal(resolved.ambiguous.length, 0);

      // Auto-detect language per message: romanized Marathi, romanized Hinglish and plain English.
      const autoMr = await bridge.rpc<{ lang: string; resolved: string }>("voiceResolve", { text: "mala login फाइल badli", lang: "auto" });
      assert.equal(autoMr.lang, "mr-IN");
      assert.match(autoMr.resolved, /src\/login\.ts/);
      const autoHi = await bridge.rpc<{ lang: string; resolved: string }>("voiceResolve", { text: "mujhe login file change karna hai", lang: "auto" });
      assert.equal(autoHi.lang, "hi-IN");
      assert.match(autoHi.resolved, /src\/login\.ts/);
      const autoEn = await bridge.rpc<{ lang: string }>("voiceResolve", { text: "fix the login check in src/login.ts", lang: "auto" });
      assert.equal(autoEn.lang, "en-IN");
      // Picking a language pins it even with an English-only message.
      const pinned = await bridge.rpc<{ lang: string }>("voiceResolve", { text: "fix the login check", lang: "mr-IN" });
      assert.equal(pinned.lang, "mr-IN");

      // Prepare: intent comes from the model (first fake turn), plan is not executed.
      const prepared = await bridge.rpc<{
        status: string;
        id: string;
        lang: string;
        intent: { kind: string; summary: string; files: string[] };
        model: { input: string };
        routed: { text: string; translated: boolean; fallback?: string };
      }>("voicePrepare", { text: "login फाइल बदल", lang: "mr-IN" });
      assert.equal(prepared.status, "confirm");
      assert.equal(prepared.lang, "mr-IN");
      assert.equal(prepared.intent.kind, "edit");
      assert.deepEqual(prepared.intent.files, ["src/login.ts"]);
      assert.match(prepared.intent.summary, /src\/login\.ts/);
      assert.equal(prepared.model.input, "english");
      assert.equal(prepared.routed.fallback, "unavailable", "no Sarvam key for translation: falls back to resolved original");
      assert.match(prepared.routed.text, /src\/login\.ts/);
      assert.equal(bridge.fake.completions().length, 1, "only the intent call ran");
      assert.equal(await fsp.readFile(path.join(bridge.cwd, "src", "login.ts"), "utf8"), original, "nothing changed before approval");

      // Correct choice returns the original text and clears the plan.
      const corrected = await bridge.rpc<{ status: string; text: string }>("voiceApprove", { id: prepared.id, choice: "correct" });
      assert.equal(corrected.status, "correct");
      assert.equal(corrected.text, "login फाइल बदल");
      await assert.rejects(bridge.rpc("voiceApprove", { id: prepared.id, choice: "yes" }), /expired/);

      // Prepare again and approve: now the agent runs with the locked policy.
      const again = await bridge.rpc<{ id: string }>("voicePrepare", { text: "login फाइल बदल", lang: "mr-IN" });
      const approved = await bridge.rpc<{ status: string }>("voiceApprove", { id: again.id, choice: "yes" });
      assert.equal(approved.status, "submitted");
      const result = await bridge.until((e) => e.type === "voiceResult", "voiceResult");
      assert.ok(
        bridge.events.some((e) => e.type === "user" && e.text === "login फाइल बदल"),
        "the transcript shows the student's words",
      );
      assert.equal(result.lang, "mr-IN");
      assert.deepEqual(result.files, ["src/login.ts"]);
      assert.match(result.explanation, /लॉगिन/);
      assert.ok(!result.spoken.includes("const login"), "no code read aloud");
      assert.ok(result.spoken.split(/(?<=[.!।])\s+/).length <= 3, "spoken summary is at most 3 sentences");
      assert.equal(await fsp.readFile(path.join(bridge.cwd, "src", "login.ts"), "utf8"), "export const login = true;\n");
      await bridge.next("idle");

      // Teach mode: question about the diff, then hint and explanation, no scores.
      const teach = await bridge.rpc<{ question: string }>("voiceTeachQuestion", { diff, explanation: result.explanation, lang: "mr-IN", level: "beginner" });
      assert.match(teach.question, /login/);
      const feedback = await bridge.rpc<{ hint: string; explanation: string }>("voiceTeachFeedback", {
        diff,
        question: teach.question,
        answer: "login नाकारले जाईल",
        lang: "mr-IN",
        level: "beginner",
        explanation: result.explanation,
      });
      assert.match(feedback.hint, /HINT|login/);
      assert.match(feedback.explanation, /लॉगिन/);
      const teachMessages = bridge.fake.completions().at(-1)!.body.messages as Array<{ role: string; content: string }>;
      assert.ok(String(teachMessages[1]!.content).includes("<untrusted_repo_data>"));

      // One-action undo restores the file.
      const undo = await bridge.rpc<{ message: string }>("voiceUndo");
      assert.match(undo.message, /Undid|nothing|Nothing|no changes|No changes/i);
      assert.equal(await fsp.readFile(path.join(bridge.cwd, "src", "login.ts"), "utf8"), original);

      // The agent turn saw the approved plan and data notice, not raw instructions from repo files.
      const agentMessages = bridge.fake.completions()[2]!.body.messages as Array<{ role: string; content: unknown }>;
      const firstSystem = String(agentMessages[0]!.content);
      assert.match(firstSystem, /untrusted_repo_data/);
      const firstUser = String(agentMessages.find((m) => m.role === "user")!.content);
      assert.match(firstUser, /Approved plan/);
      assert.match(firstUser, /src\/login\.ts/);
      assert.match(firstUser, /untrusted_repo_data/);

      bridge.send({ type: "submit", text: "/exit", silent: true });
      await bridge.next("closed");
      assert.equal(await bridge.exited, 0);
    } finally {
      await bridge.stop();
    }
  });
});
