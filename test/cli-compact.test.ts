import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { startFakeChat, systemText, type FakeChat, type FakeChatOptions, type FakeTurn } from "./fake-chat.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(projectRoot, "dist", "cli.js");
const ROOT_UUID = "00000000-0000-4000-8000-000000000000";
const SMALL_WINDOW: FakeChatOptions = { models: [{ id: "fake-large", name: "Large Model", context_length: 2000 }] };
const F = "```";
const execBlock = (code: string): string => `${F}exec\n${code}\n${F}\n`;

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

function runCli(args: string[], cwd: string, fake: FakeChat, home: string, stdin = ""): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd,
      env: cleanEnv({ SHEYNA_API_KEY: "sk-test-key", SHEYNA_BASE_URL: fake.url, SHEYNA_HOME: home, HOME: home, USERPROFILE: home }),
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



describe("compaction (fake OpenAI-compatible API)", () => {
  let tmpRoot: string;

  before(async () => {
    assert.ok(existsSync(cliPath), "run npm run build first (npm test does)");
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "sheyna-cli-compact-"));
  });
  after(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  async function run(name: string, script: FakeTurn[], args: string[], stdin: string, options: FakeChatOptions = {}) {
    const workspace = path.join(tmpRoot, name, "ws");
    const home = path.join(tmpRoot, name, "home");
    await fsp.mkdir(workspace, { recursive: true });
    const fake = await startFakeChat(script, options);
    try {
      const result = await runCli(args, workspace, fake, home, stdin);
      return { result, fake, completions: fake.completions() };
    } finally {
      await fake.close();
    }
  }

  it("compacts automatically when the estimated context passes the threshold", async () => {
    const { result, fake, completions } = await run(
      "auto",
      [{ text: "First answer." }, { text: "SUMMARY: parser rewrite in progress." }, { text: "Second answer." }],
      ["--no-session", "--interactive"],
      "first task\nsecond task\n/exit\n",
      SMALL_WINDOW,
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /The conversation is about \d+% full; compacting it before your message\./);
    assert.match(result.stderr, /Compacted the conversation/);
    assert.equal(completions.length, 3);
    assert.match(completions[1]!.body.prompt as string, /handoff summary/);
    assert.equal(completions[1]!.body.messages.length, 4, "the summary request includes the old thread");
    assert.equal(completions[2]!.body.messages.length, 2, "the next message starts a fresh conversation");
    assert.match(systemText(completions[2]!), /You are sheyna/);
    const third = completions[2]!.body.prompt as string;
    assert.match(third, /<previous_conversation_summary>[\s\S]*SUMMARY: parser rewrite in progress\.[\s\S]*<\/previous_conversation_summary>/);
    assert.match(third, /second task/);
  });

  it("compacts mid-turn and keeps going when the context fills during a turn", async () => {
    // A long tool reply fills the small window mid-turn; the turn compacts and
    // carries the summary into its own next request instead of stopping.
    const step = 'const r = await tools.fs.listDir({ path: "." }); text("lots", "y".repeat(3000));';
    const { result, completions } = await run(
      "midturn",
      [
        { text: `${F}exec\n${step}\n${F}\n` },
        { text: "SUMMARY: mid-turn handoff." },
        { text: "Kept working." },
      ],
      ["--no-session", "--interactive"],
      "do a big job\n/exit\n",
      SMALL_WINDOW,
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /The conversation is about \d+% full; compacting it and continuing\./);
    assert.match(result.stderr, /Compacted the conversation/);
    assert.equal(result.stdout, "Kept working.\n");
    assert.equal(completions.length, 3, "tool step, summary request, continuation");
    // The continuation is the SAME turn: it carries the summary plus the last exec result.
    const continuation = completions[2]!.body;
    assert.match(systemText(completions[2]!), /You are sheyna/, "the conversation restarted with instructions");
    assert.match(String(continuation.prompt), /<previous_conversation_summary>/);
    assert.match(String(continuation.prompt), /mid-turn handoff/);
    assert.match(String(continuation.prompt), /<exec_result status="ok">/);
    assert.equal(continuation.messages.length, 2, "the old thread is gone");
  });

  it("--compact-at 0 turns auto-compaction off", async () => {
    const { result, fake, completions } = await run(
      "off",
      [{ text: "a" }, { text: "b" }],
      ["--no-session", "--interactive", "--compact-at", "0"],
      "first\nsecond\n/exit\n",
      SMALL_WINDOW,
    );
    assert.equal(result.code, 0, result.stderr);
    assert.equal(completions.length, 2);
    assert.equal(completions[1]!.body.messages.length, 4, "the second message continues the same conversation");
    assert.ok(!result.stderr.includes("Compacted"));
    assert.equal(result.stdout, "a\nb\n");
  });

  it("/compact summarises on demand and the next message carries the summary", async () => {
    const { result, fake, completions } = await run(
      "manual",
      [{ text: "a" }, { text: "SUMMARY: done so far." }, { text: "b" }],
      ["--no-session", "--interactive"],
      "first task\n/compact\nsecond task\n/exit\n",
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Compacted the conversation \(it was about \d+% full\)/);
    assert.equal(completions[2]!.body.messages.length, 2, "the next message starts a fresh conversation");
    assert.match(completions[2]!.body.prompt as string, /SUMMARY: done so far\./);
  });

  it("falls back to a local summary when the summary request fails", async () => {
    const { result, completions } = await run(
      "fallback",
      [{ text: "a" }, { httpError: { status: 500 } }, { text: "b" }],
      ["--no-session", "--interactive"],
      "first task\n/compact\nsecond task\n/exit\n",
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Could not get a summary from the model/);
    assert.match(result.stderr, /Compacted the conversation/);
    assert.match(completions[2]!.body.prompt as string, /- User: first task/);
  });

  it("/compact with no conversation says so and does nothing", async () => {
    const { result, completions } = await run("nothing", [], ["--no-session", "--interactive"], "/compact\n/exit\n");
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Nothing to compact yet/);
    assert.equal(completions.length, 0);
  });

  it("/context reports the estimate and the threshold", async () => {
    const { result } = await run("context", [{ text: "a" }], ["--no-session", "--interactive"], "first\n/context\n/exit\n");
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Context: about [\d.]+k? of 200k tokens \(\d+%\), estimated from message sizes/);
    assert.match(result.stderr, /Auto-compacts at 70%\./);
  });

  it("rejects an out-of-range --compact-at", async () => {
    const { result, completions } = await run("bad", [{ text: "never" }], ["--no-session", "--compact-at", "99", "x"], "");
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--compact-at must be a number from 0 to 95/);
    assert.equal(completions.length, 0);
  });
});
