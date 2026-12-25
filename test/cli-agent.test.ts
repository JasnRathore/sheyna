import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { startFakeChat, type FakeChat } from "./fake-chat.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(projectRoot, "dist", "cli.js");
const F = "```";
const execBlock = (code: string): string => F + "exec\n" + code + "\n" + F + "\n";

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

function runCli(args: string[], cwd: string, fake: FakeChat, home: string): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd,
      env: cleanEnv({ SHEYNA_API_KEY: "sk-test-key", SHEYNA_BASE_URL: fake.url, SHEYNA_HOME: home, HOME: home, USERPROFILE: home }),
      stdio: ["ignore", "pipe", "pipe"],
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
  });
}

function systemOf(req: { body: any }): string {
  const first = req.body?.messages?.[0];
  return first !== null && typeof first === "object" && first.role === "system" && typeof first.content === "string" ? first.content : "";
}

function freshConversation(req: { body: any }): boolean {
  return Array.isArray(req.body?.messages) && req.body.messages.length === 2 && req.body.messages[0]?.role === "system" && req.body.messages[1]?.role === "user";
}

describe("agent.run sub-agents (fake OpenAI-compatible API)", () => {
  let tmpRoot: string;

  before(async () => {
    assert.ok(existsSync(cliPath), "run npm run build first (npm test does)");
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "sheyna-cli-agent-"));
  });
  after(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  async function workspace(name: string): Promise<{ workspace: string; home: string }> {
    const ws = path.join(tmpRoot, name);
    const home = path.join(tmpRoot, name + "-home");
    await fsp.mkdir(ws, { recursive: true });
    await fsp.mkdir(home, { recursive: true });
    await fsp.writeFile(path.join(ws, "note.txt"), "hello\n", "utf8");
    return { workspace: ws, home };
  }

  it("runs a sub-agent in its own conversation with the host tools and returns its report", async () => {
    const { workspace: ws, home } = await workspace("ws");
    const parentCode = [
      'const r = await tools.agent.run({ prompt: "Inspect the workspace and report" });',
      "text(JSON.stringify(r));",
    ].join("\n");
    const subCode = [
      "const l = await tools.fs.listDir();",
      "text(`files: ${l.entries.map((e) => e.name).sort().join(\",\")}`);",
    ].join("\n");
    const fake = await startFakeChat([
      { text: execBlock(parentCode) },
      { text: execBlock(subCode) },
      { text: "Sub report: note.txt exists." },
      { text: "Parent done." },
    ]);
    try {
      const result = await runCli(["--no-session", "do the task"], ws, fake, home);
      assert.equal(result.code, 0, result.stderr);
      const completions = fake.completions();
      assert.equal(completions.length, 4);

      assert.equal(freshConversation(completions[0]!), true);
      assert.equal(freshConversation(completions[1]!), true, "the sub-agent starts its own conversation");
      assert.equal(freshConversation(completions[2]!), false, "the sub-agent's second request continues its conversation");
      assert.ok(systemOf(completions[2]!).includes("sub-agent"));
      assert.equal(freshConversation(completions[3]!), false, "the parent resumes its own conversation");
      assert.ok(systemOf(completions[3]!).includes("namespace agent {"));

      const parentInstructions = systemOf(completions[0]!);
      assert.ok(parentInstructions.includes("namespace agent {"), "the parent is offered agent.run");
      assert.ok(parentInstructions.includes("function run(args: { prompt: string"), "agent.run is declared");

      const subFirst = systemOf(completions[1]!);
      assert.ok(subFirst.includes("sub-agent"), "the sub-agent is told it is a sub-agent");
      assert.equal(completions[1]!.body.prompt, "Inspect the workspace and report");
      assert.ok(!subFirst.includes("namespace agent {"), "the sub-agent cannot recurse");
      assert.ok(!subFirst.includes("tools.agent.run"), "no guidance points at the missing agent namespace");
      assert.ok(subFirst.includes("namespace fs {"), "the sub-agent has the host tools");

      const subSecond = completions[2]!.body.prompt as string;
      assert.ok(subSecond.includes('<exec_result status="ok">'), subSecond);
      assert.ok(subSecond.includes("files: note.txt"), subSecond);

      const parentSecond = completions[3]!.body.prompt as string;
      assert.ok(parentSecond.includes('<exec_result status="ok">'), parentSecond);
      assert.ok(
        parentSecond.includes('{"text":"Sub report: note.txt exists.","stopReason":"end_turn","requests":2,"execCalls":1}'),
        parentSecond,
      );

      assert.match(result.stdout, /Parent done\./);
      assert.match(result.stderr, /agent Inspect the workspace and report · 2 requests · 1 exec/);
      assert.match(result.stderr, /list \./);
    } finally {
      await fake.close();
    }
  });

  it("serializes concurrent agent.run calls into separate conversations", async () => {
    const { workspace: ws, home } = await workspace("ws-concurrent");
    const parentCode = [
      "const [a, b] = await Promise.all([",
      '  tools.agent.run({ prompt: "Task A" }),',
      '  tools.agent.run({ prompt: "Task B" }),',
      "]);",
      "text(JSON.stringify({ a: a.text, b: b.text }));",
    ].join("\n");
    const fake = await startFakeChat([
      { text: execBlock(parentCode) },
      { text: "A done" },
      { text: "B done" },
      { text: "Both done." },
    ]);
    try {
      const result = await runCli(["--no-session", "parallel"], ws, fake, home);
      assert.equal(result.code, 0, result.stderr);
      const completions = fake.completions();
      assert.equal(completions.length, 4);
      assert.equal(freshConversation(completions[1]!), true, "Task A runs in its own conversation");
      assert.equal(freshConversation(completions[2]!), true, "Task B runs in its own conversation");
      assert.equal(freshConversation(completions[3]!), false, "the parent keeps its own conversation");
      assert.ok(systemOf(completions[1]!).includes("sub-agent"));
      assert.ok(systemOf(completions[2]!).includes("sub-agent"));
      assert.ok((completions[1]!.body.prompt as string).includes("Task A"));
      assert.ok((completions[2]!.body.prompt as string).includes("Task B"));
      const parentSecond = completions[3]!.body.prompt as string;
      assert.ok(parentSecond.includes('{"a":"A done","b":"B done"}'), parentSecond);
      assert.match(result.stderr, /agent Task A · 1 request · 0 execs/);
      assert.match(result.stderr, /agent Task B · 1 request · 0 execs/);
      assert.match(result.stdout, /Both done\./);
    } finally {
      await fake.close();
    }
  });

  it("keeps the sub-agent's store across its exec calls and separate from the parent's", async () => {
    const { workspace: ws, home } = await workspace("ws-store");
    const parentCode = [
      'store("shared", "parent");',
      'const r = await tools.agent.run({ prompt: "Use the store" });',
      "text(JSON.stringify({ report: r.text, parent: load(\"shared\") }));",
    ].join("\n");
    const fake = await startFakeChat([
      { text: execBlock(parentCode) },
      { text: execBlock('store("counter", 1); store("shared", "sub"); text("step one");') },
      {
        text: execBlock(
          'const c = load("counter"); store("counter", c + 1); text(`counter=${c}->${load("counter")} shared=${load("shared")}`);',
        ),
      },
      { text: "Sub done." },
      { text: "Parent done." },
    ]);
    try {
      const result = await runCli(["--no-session", "store isolation"], ws, fake, home);
      assert.equal(result.code, 0, result.stderr);
      const completions = fake.completions();
      assert.equal(completions.length, 5);
      assert.ok((completions[3]!.body.prompt as string).includes("counter=1->2 shared=sub"));
      const parentSecond = completions[4]!.body.prompt as string;
      assert.ok(
        parentSecond.includes('{"report":"Sub done.","parent":"parent"}'),
        "the sub-agent's store changes must not leak into the parent's store",
      );
      assert.match(result.stdout, /Parent done\./);
    } finally {
      await fake.close();
    }
  });

  it("asks the sub-agent for a tool-less final step when its maxTurns runs out", async () => {
    const { workspace: ws, home } = await workspace("ws-max");
    const parentCode = [
      'const r = await tools.agent.run({ prompt: "Keep going", maxTurns: 1 });',
      "text(JSON.stringify(r));",
    ].join("\n");
    const fake = await startFakeChat([
      { text: execBlock(parentCode) },
      { text: execBlock('text("one step");') },
      { text: "Stopped early." },
      { text: "Parent done." },
    ]);
    try {
      const result = await runCli(["--no-session", "bounded"], ws, fake, home);
      assert.equal(result.code, 0, result.stderr);
      const completions = fake.completions();
      assert.equal(completions.length, 4, "parent, sub-agent step, sub-agent final step, parent follow-up");
      const parentSecond = completions[3]!.body.prompt as string;
      assert.ok(parentSecond.includes('"stopReason":"end_turn"'), parentSecond);
      assert.ok(parentSecond.includes('"requests":2'), parentSecond);
      assert.ok(parentSecond.includes('"execCalls":1'), parentSecond);
      assert.ok(parentSecond.includes('"text":"Stopped early."'), parentSecond);
      assert.match(result.stderr, /sub-agent: That was the last tool step of this request/);
      assert.match(result.stdout, /Parent done\./);
    } finally {
      await fake.close();
    }
  });

  it("reports the sub-agent's maxTurns stop reason when its final step still asks for tools", async () => {
    const { workspace: ws, home } = await workspace("ws-max-stop");
    const parentCode = [
      'const r = await tools.agent.run({ prompt: "Keep going", maxTurns: 1 });',
      "text(JSON.stringify(r));",
    ].join("\n");
    const fake = await startFakeChat([
      { text: execBlock(parentCode) },
      { text: execBlock('text("one step");') },
      { text: execBlock('text("refused");') },
      { text: "Parent done." },
    ]);
    try {
      const result = await runCli(["--no-session", "bounded"], ws, fake, home);
      assert.equal(result.code, 0, result.stderr);
      const completions = fake.completions();
      assert.equal(completions.length, 4);
      const parentSecond = completions[3]!.body.prompt as string;
      assert.ok(parentSecond.includes('"stopReason":"max_turns"'), parentSecond);
      assert.ok(parentSecond.includes('"requests":2'), parentSecond);
      assert.ok(parentSecond.includes('"execCalls":1'), parentSecond);
      assert.match(result.stderr, /sub-agent: Stopped after 2 model requests/);
      assert.match(result.stderr, /agent Keep going · 2 requests · 1 exec · max_turns/);
      assert.match(result.stdout, /Parent done\./);
    } finally {
      await fake.close();
    }
  });

  it("turns sub-agent failures into a tool error the parent can handle", async () => {
    const { workspace: ws, home } = await workspace("ws-err");
    const parentCode = [
      "try {",
      '  await tools.agent.run({ prompt: "Will fail" });',
      '  text("unexpected success");',
      "} catch (err) {",
      "  text(`caught: ${err.message}`);",
      "}",
    ].join("\n");
    const fake = await startFakeChat([
      { text: execBlock(parentCode) },
      { httpError: { status: 401, body: { error: { type: "authentication_error", message: "invalid session" } } } },
      { text: "Handled." },
    ]);
    try {
      const result = await runCli(["--no-session", "fail gracefully"], ws, fake, home);
      assert.equal(result.code, 0, result.stderr);
      const completions = fake.completions();
      assert.equal(completions.length, 3);
      const parentSecond = completions[2]!.body.prompt as string;
      assert.ok(parentSecond.includes('<exec_result status="ok">'), parentSecond);
      assert.ok(parentSecond.includes("caught: agent.run: sub-agent failed:"), parentSecond);
      assert.ok(parentSecond.includes("The API key was rejected or is missing"), parentSecond);
      assert.match(result.stderr, /agent Will fail — agent\.run: sub-agent failed:/);
      assert.match(result.stdout, /Handled\./);
    } finally {
      await fake.close();
    }
  });

  it("pauses the parent script timeout while a sub-agent works", async () => {
    const { workspace: ws, home } = await workspace("ws-timeout");
    const parentCode = [
      'const r = await tools.agent.run({ prompt: "Slow task" });',
      "text(r.text);",
    ].join("\n");
    const fake = await startFakeChat([
      { text: execBlock(parentCode) },
      // ~7 SSE events × 150 ms = well over the 500 ms parent script timeout.
      { text: "Slow report", delayMs: 150 },
      { text: "Parent finished." },
    ]);
    try {
      const result = await runCli(["--no-session", "--timeout", "500", "slow sub-agent"], ws, fake, home);
      assert.equal(result.code, 0, result.stderr);
      const completions = fake.completions();
      assert.equal(completions.length, 3);
      const parentSecond = completions[2]!.body.prompt as string;
      assert.ok(parentSecond.includes('<exec_result status="ok">'), parentSecond);
      assert.ok(parentSecond.includes("Slow report"), parentSecond);
      assert.match(result.stdout, /Parent finished\./);
    } finally {
      await fake.close();
    }
  });
});
