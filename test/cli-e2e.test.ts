import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { withPendingResults } from "../src/prompt.js";
import { startFakeChat, type FakeChat, type FakeTurn } from "./fake-chat.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(projectRoot, "dist", "cli.js");

const F = "```";
const execBlock = (code: string): string => `${F}exec\n${code}\n${F}\n`;

const usagePayload = (percent: number) => ({
  type: "within_limit",
  representativeClaim: "five_hour",
  windows: {
    "5h": { status: "ok", resets_at: 1790000000, utilization: percent / 100 },
    "7d": { status: "ok", resets_at: 1790500000, utilization: 0.1 },
  },
  resolved: {
    status: "ok",
    limit: { kind: "session", percent, severity: "normal", resets_at: "2026-12-21T00:00:00.000Z" },
  },
});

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
  opts: {
    cwd: string;
    env: Record<string, string>;
    stdin?: string;
    timeoutMs?: number;
    /** Receives the child as soon as it starts (use instead of `stdin` to answer prompts over time). */
    onSpawn?: (child: ChildProcessWithoutNullStreams) => void;
    /** Receives stderr chunks live, for tests that answer a prompt once it appears. */
    onStderr?: (chunk: string) => void;
  },
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: opts.cwd,
      env: cleanEnv(opts.env),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      opts.onStderr?.(chunk);
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`CLI timed out.\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`));
    }, opts.timeoutMs ?? 30_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    if (opts.onSpawn) {
      opts.onSpawn(child);
    } else {
      child.stdin.end(opts.stdin ?? "");
    }
  });
}

function withSession(fake: FakeChat, home: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    SHEYNA_API_KEY: "sk-test-key",
    SHEYNA_BASE_URL: fake.url,
    SHEYNA_HOME: home, HOME: home, USERPROFILE: home,
    ...extra,
  };
}



describe("CLI end-to-end (fake OpenAI-compatible API)", () => {
  let tmpRoot: string;

  before(async () => {
    assert.ok(existsSync(cliPath), `dist/cli.js must exist; run "npm run build" first (${cliPath})`);
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "sheyna-e2e-"));
  });

  after(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  it("runs a one-shot task via the OpenAI-compatible API: injects instructions, executes exec, sends results back, streams the answer", async () => {
    const workspace = path.join(tmpRoot, "one-shot");
    const home = path.join(tmpRoot, "one-shot-home");
    await fsp.mkdir(workspace, { recursive: true });
    await fsp.writeFile(path.join(workspace, "hello.txt"), "hello world\n", "utf8");

    const code = `const { files } = await tools.fs.glob({ pattern: "*.txt" });
const { content } = await tools.fs.readFile({ path: files.find((f) => f.endsWith("hello.txt")) });
let shellResult;
try {
  await tools.shell.run({ command: "node -e \\"require('fs').writeFileSync('shell-ran.txt', 'x')\\"" });
  shellResult = "ran";
} catch (err) {
  shellResult = err.message;
}
await tools.fs.writeFile({ path: "out/result.txt", content: content.toUpperCase() });
text("files:", files.join(","), "|", shellResult);`;

    const fake = await startFakeChat([
      { thinking: "Let me inspect the directory first.", text: `Let me look at the file.\n${execBlock(code)}` },
      { text: "Done. I wrote out/result.txt.", usage: usagePayload(25) },
    ] satisfies FakeTurn[]);

    try {
      const prompt = "Read hello.txt and write it upper-cased to out/result.txt";
      const result = await runCli([prompt, "--model", "fake-small"], {
        cwd: workspace,
        env: withSession(fake, home),
      });

      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.match(result.stdout, /Let me look at the file\./);
      assert.match(result.stdout, /Done\. I wrote out\/result\.txt\./);
      // Answers go to stdout; every status line (exec header, traces, preview, summary) goes to stderr.
      assert.match(result.stderr, /⏺ exec/);
      assert.match(result.stderr, /read hello\.txt/);
      assert.match(result.stderr, /write out\/result\.txt \(new, 1 line\)/);
      assert.match(result.stderr, /✓ [\d.]+m?s · files: hello\.txt/);
      assert.match(result.stderr, /shell command denied/);
      assert.match(result.stderr, /fake-small · 2 req · 1 exec · [^·]+ · [\d,]+ tokens/);
      assert.doesNotMatch(result.stdout, /exec|usage limit|⏺|✓/, "status output stays out of the answer stream");
      assert.ok(!result.stdout.includes("```"), "exec fences are not shown to the user");
      assert.ok(!result.stdout.includes("hello world"), "exec output is not dumped without --verbose");
      assert.ok(!result.stdout.includes("Let me inspect the directory first."), "thinking is not shown");
      assert.equal(await fsp.readFile(path.join(workspace, "out", "result.txt"), "utf8"), "HELLO WORLD\n");
      assert.equal(existsSync(path.join(workspace, "shell-ran.txt")), false, "denied shell command must not run");

      const completions = fake.completions();
      assert.equal(completions.length, 2);

      // First completion: system instructions, then the user's message.
      const first = completions[0]!;
      assert.equal(first.headers.accept, "text/event-stream");
      assert.equal(first.headers.authorization, "Bearer sk-test-key");
      assert.equal(first.body.model, "fake-small");
      assert.equal(first.body.stream, true);
      assert.deepEqual(first.body.stream_options, { include_usage: true });
      assert.equal(first.body.messages[0].role, "system");
      assert.match(first.body.messages[0].content, /^You are sheyna/);
      assert.ok(first.body.messages[0].content.includes("declare namespace tools {"));
      assert.ok(first.body.messages[0].content.includes("```exec\n"), "instructions explain the exec fence");
      assert.ok(first.body.messages[0].content.includes(workspace));
      assert.equal(first.body.messages[1].role, "user");
      assert.equal(first.body.messages[1].content, prompt);

      // Second completion carries the local history plus the exec result, not the raw file contents.
      const second = completions[1]!;
      assert.deepEqual(
        second.body.messages.map((m: { role: string }) => m.role),
        ["system", "user", "assistant", "user"],
      );
      const resultMessage = String(second.body.messages[3].content);
      assert.match(resultMessage, /^<exec_result status="ok">\nfiles: hello\.txt \| shell\.run: the user did not approve this command/);
      assert.match(resultMessage, /\n<\/exec_result>$/);
      assert.ok(resultMessage.includes("files: hello.txt"), "only what text() passed comes back");
      assert.ok(!resultMessage.includes("hello world"), "raw readFile output stays out of the transcript");
      assert.equal(second.body.messages[0].content, first.body.messages[0].content, "instructions are stored once");
    } finally {
      await fake.close();
    }
  });

  it("interactive session: picks the plan's default model, answers shell approvals from piped stdin, shows /usage", async () => {
    const workspace = path.join(tmpRoot, "interactive");
    const home = path.join(tmpRoot, "interactive-home");
    await fsp.mkdir(workspace, { recursive: true });

    const shellCode = `try {
  const res = await tools.shell.run({ command: 'node -e "console.log(6 * 7)"' });
  text("stdout:", res.stdout.trim(), "exit:", res.exitCode);
} catch (err) {
  text("denied:", err.message);
}`;

    const fake = await startFakeChat([
      { text: execBlock(shellCode) },
      { text: "First attempt denied." },
      { text: execBlock(shellCode) },
      { text: "Second attempt ran.", usage: { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500, completion_tokens_details: { reasoning_tokens: 50 } } },
    ] satisfies FakeTurn[]);

    try {
      const stdin = "run the check\nn\nrun it for real\ny\n/usage\n/exit\n";
      const result = await runCli(["--interactive"], {
        cwd: workspace,
        env: withSession(fake, home),
        stdin,
      });

      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      // Banner: default model chosen from the fake provider's models, provider info.
      assert.match(result.stderr, /fake-large · 127\.0\.0\.1:\d+/);
      assert.match(result.stderr, /provider 127\.0\.0\.1:\d+/);
      assert.match(result.stderr, /workspace/);
      assert.match(result.stdout, /First attempt denied\./);
      assert.match(result.stdout, /Second attempt ran\./);
      assert.match(result.stderr, /shell\.run/);
      assert.match(result.stderr, /cwd /);
      // /usage prints the token usage reported for the last request.
      assert.match(result.stderr, /last request 1,200 input · 300 output, 50 reasoning · 1,500 total tokens/);
      assert.match(result.stderr, /fake-large · 2 req · 1 exec · [^·]+ · [\d,]+ tokens/);
      assert.equal(result.stdout, "First attempt denied.\nSecond attempt ran.\n", "stdout carries only the answers");
      assert.doesNotMatch(result.stderr, /Interrupted/);

      const completions = fake.completions();
      assert.equal(completions.length, 4, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);

      // First exec result: the user answered "n", so the command was denied.
      assert.equal(
        completions[1]!.body.prompt,
        '<exec_result status="ok">\ndenied: shell.run: the user did not approve this command, so it was not run: node -e "console.log(6 * 7)"\n</exec_result>',
      );
      // Second user message is plain text (no instructions repeated).
      assert.equal(completions[2]!.body.prompt, "run it for real");
      // Second exec result: approved and actually ran.
      assert.equal(completions[3]!.body.prompt, '<exec_result status="ok">\nstdout: 42 exit: 0\n</exec_result>');
      // Every request carries the full local history, so the model keeps the thread.
      assert.deepEqual(
        completions.map((c) => c.body.messages.length),
        [2, 4, 6, 8],
      );
      assert.match(String(completions[3]!.body.messages[7].content), /^<exec_result status="ok">\nstdout: 42 exit: 0/);
    } finally {
      await fake.close();
    }
  });

  it("keeps later user messages in the same thread with the local message history", async () => {
    const workspace = path.join(tmpRoot, "threading");
    const home = path.join(tmpRoot, "threading-home");
    await fsp.mkdir(workspace, { recursive: true });
    const fake = await startFakeChat([
      { text: "First answer." },
      { text: "Second answer." },
      { text: "Third answer." },
    ] satisfies FakeTurn[]);
    try {
      const result = await runCli(["--interactive"], {
        cwd: workspace,
        env: withSession(fake, home),
        stdin: "first question\nsecond question\nthird question\n/exit\n",
      });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.match(result.stdout, /First answer\./);
      assert.match(result.stdout, /Second answer\./);
      assert.match(result.stdout, /Third answer\./);

      const completions = fake.completions();
      assert.equal(completions.length, 3);
      assert.deepEqual(
        completions.map((c) => String(c.body.messages[c.body.messages.length - 1].content)),
        ["first question", "second question", "third question"],
      );
      // Each follow-up request carries every earlier exchange.
      assert.deepEqual(completions[1]!.body.messages.map((m: { role: string }) => m.role), ["system", "user", "assistant", "user"]);
      assert.equal(completions[1]!.body.messages[2].content, "First answer.");
      assert.deepEqual(
        completions[2]!.body.messages.map((m: { role: string }) => m.role),
        ["system", "user", "assistant", "user", "assistant", "user"],
      );
      assert.equal(completions[2]!.body.messages[4].content, "Second answer.");
    } finally {
      await fake.close();
    }
  });

  it("explains authentication failures and exits non-zero", async () => {
    const workspace = path.join(tmpRoot, "auth-error");
    const home = path.join(tmpRoot, "auth-error-home");
    await fsp.mkdir(workspace, { recursive: true });
    const fake = await startFakeChat([{ text: "never" }], { apiKeys: ["sk-good"] });
    try {
      const result = await runCli(["say hi"], {
        cwd: workspace,
        env: { SHEYNA_API_KEY: "sk-wrong", SHEYNA_BASE_URL: fake.url, SHEYNA_HOME: home, HOME: home, USERPROFILE: home },
      });
      assert.equal(result.code, 1);
      assert.match(result.stderr, /Listing models was rejected by .* \(HTTP 401/);
      assert.match(result.stderr, /The API key was rejected or is missing/);
      assert.match(result.stderr, /\/provider set-key/);
      assert.equal(fake.completions().length, 0);
    } finally {
      await fake.close();
    }
  });

  it("tells non-interactive users how to sign in when no session is configured", async () => {
    const workspace = path.join(tmpRoot, "no-creds");
    const home = path.join(tmpRoot, "no-creds-home");
    await fsp.mkdir(workspace, { recursive: true });
    const result = await runCli(["say hi"], { cwd: workspace, env: { SHEYNA_HOME: home, HOME: home, USERPROFILE: home } });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /No model provider is configured/);
    assert.match(result.stderr, /SARVAM_API_KEY/);
    assert.match(result.stderr, /SHEYNA_BASE_URL/);
    assert.match(result.stderr, /SHEYNA_API_KEY/);
    assert.match(result.stderr, /config\.json/);
  });

  it("sets up a provider interactively, reuses it on the next run, and /new starts a fresh conversation", async () => {
    const workspace = path.join(tmpRoot, "login");
    const home = path.join(tmpRoot, "login-home");
    await fsp.mkdir(workspace, { recursive: true });
    const fake = await startFakeChat([
      { text: "Signed in and ready." },
      { text: "Back again." },
      { text: "Fresh conversation." },
    ] satisfies FakeTurn[]);

    const baseEnv = { SHEYNA_HOME: home, HOME: home, USERPROFILE: home };
    try {
      // Run 1: no provider configured, so the setup prompt asks for the endpoint and key, then chats once.
      const run1 = await runCli(["--interactive"], {
        cwd: workspace,
        env: baseEnv,
        stdin: ["openai-compatible", fake.url, "sk-test-key", "hello there", "/exit"].join("\n") + "\n",
      });
      assert.equal(run1.code, 0, `stderr:\n${run1.stderr}\nstdout:\n${run1.stdout}`);
      assert.match(run1.stderr, /Saved provider custom/);
      assert.equal(run1.stdout, "Signed in and ready.\n", "stdout carries only the answer");

      const configPath = path.join(home, "config.json");
      const savedConfig = JSON.parse(await fsp.readFile(configPath, "utf8")) as {
        providers?: Record<string, { keys?: { id: string; apiKey: string; lastUsedAt?: number }[]; activeKeyId?: string }>;
        defaultModel?: { provider: string; model: string };
        activeProvider?: string;
      };
      assert.deepEqual(savedConfig.defaultModel, { provider: "custom", model: "fake-large" });
      assert.equal(savedConfig.activeProvider, undefined, "the active-provider concept is gone");
      const savedCustom = savedConfig.providers?.["custom"];
      assert.equal(savedCustom?.activeKeyId, "default");
      assert.equal(savedCustom?.keys?.[0]?.id, "default");
      assert.equal(savedCustom?.keys?.[0]?.apiKey, "sk-test-key");
      assert.equal(fake.completions().length, 1);
      assert.match(String(fake.completions()[0]!.body.messages[0].content), /^You are sheyna/);
      assert.equal(fake.completions()[0]!.body.messages[1].content, "hello there");

      // Run 2: the saved provider is used without prompting. "/new" starts a fresh conversation.
      const run2 = await runCli(["--interactive"], {
        cwd: workspace,
        env: baseEnv,
        stdin: "hi again\n/new\nfresh start\n/exit\n",
      });
      assert.equal(run2.code, 0, `stderr:\n${run2.stderr}\nstdout:\n${run2.stdout}`);
      assert.doesNotMatch(run2.stderr, /Saved provider/);
      assert.match(run2.stdout, /Back again\./);
      assert.match(run2.stderr, /Started a new conversation \(carrying over a short summary of the previous one\)\./);
      assert.match(run2.stdout, /Fresh conversation\./);

      const completions = fake.completions();
      assert.equal(completions.length, 3);
      // Run 2 is a new CLI process, so its first message starts a fresh conversation with the instructions.
      assert.equal(completions[1]!.body.messages.length, 2);
      assert.equal(completions[1]!.body.messages[1].content, "hi again");
      assert.match(String(completions[1]!.body.messages[0].content), /^You are sheyna/);
      // After /new: instructions are sent again and the carry-over summary is prepended to the message.
      assert.equal(completions[2]!.body.messages.length, 2);
      assert.match(String(completions[2]!.body.messages[0].content), /^You are sheyna/);
      const freshPrompt = String(completions[2]!.body.messages[1].content);
      assert.ok(freshPrompt.includes("<previous_conversation_summary>"), "carry-over summary is injected");
      assert.ok(freshPrompt.includes("- User: hi again"), "previous user message is summarised");
      assert.ok(freshPrompt.includes("Assistant: Back again."), "previous answer is summarised");
      assert.ok(freshPrompt.endsWith("</previous_conversation_summary>\n\nfresh start"));
    } finally {
      await fake.close();
    }
  });

  it("reports rate limits and exits non-zero", async () => {
    const workspace = path.join(tmpRoot, "rate-limit");
    const home = path.join(tmpRoot, "rate-limit-home");
    await fsp.mkdir(workspace, { recursive: true });
    const fake = await startFakeChat([
      { httpError: { status: 429, body: { error: { type: "rate_limit_error", message: "Too many requests" } } } },
    ]);
    try {
      const result = await runCli(["hello"], { cwd: workspace, env: withSession(fake, home) });
      assert.equal(result.code, 1);
      assert.match(result.stderr, /Rate limit reached\./);
      assert.equal(fake.completions().length, 1);
    } finally {
      await fake.close();
    }
  });

  it("prints help without needing credentials", async () => {
    const workspace = path.join(tmpRoot, "help");
    await fsp.mkdir(workspace, { recursive: true });
    const result = await runCli(["--help"], { cwd: workspace, env: { SHEYNA_HOME: path.join(tmpRoot, "help-home") } });
    assert.equal(result.code, 0);
    assert.match(result.stdout, /OpenAI-compatible/);
    assert.match(result.stdout, /--provider/);
    assert.match(result.stdout, /--max-turns/);
    assert.match(result.stdout, /--interactive/);
    assert.match(result.stdout, /--quiet/);
    assert.match(result.stdout, /--tui/);
  });

  it("--tui warns and falls back to the line-based session without a terminal, and is ignored for one-shot prompts", async () => {
    const workspace = path.join(tmpRoot, "tui-fallback");
    const home = path.join(tmpRoot, "tui-fallback-home");
    await fsp.mkdir(workspace, { recursive: true });

    const interactiveFake = await startFakeChat([{ text: "Fallback answer." }] satisfies FakeTurn[]);
    try {
      const result = await runCli(["--interactive", "--tui"], {
        cwd: workspace,
        env: withSession(interactiveFake, home),
        stdin: "hello\n/exit\n",
      });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.match(result.stderr, /--tui needs an interactive terminal \(stdin and stdout\); using the line-based session instead\./);
      assert.match(result.stderr, /fake-large · 127\.0\.0\.1:\d+/);
      assert.match(result.stdout, /Fallback answer\./);
      assert.equal(interactiveFake.completions().length, 1);
    } finally {
      await interactiveFake.close();
    }

    const oneShotFake = await startFakeChat([{ text: "One-shot answer." }] satisfies FakeTurn[]);
    try {
      const result = await runCli(["hello", "--tui"], {
        cwd: workspace,
        env: withSession(oneShotFake, home),
      });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.match(result.stderr, /--tui needs an interactive session; ignoring it\./);
      assert.match(result.stdout, /One-shot answer\./);
      assert.equal(oneShotFake.completions().length, 1);
    } finally {
      await oneShotFake.close();
    }
  });

  it("retries rate limits that carry Retry-After and 5xx failures, then succeeds", async () => {
    const workspace = path.join(tmpRoot, "retry");
    const home = path.join(tmpRoot, "retry-home");
    await fsp.mkdir(workspace, { recursive: true });
    const fake = await startFakeChat([
      {
        httpError: {
          status: 429,
          headers: { "retry-after": "1" },
          body: { error: { type: "rate_limit_error", message: "Slow down" } },
        },
      },
      { httpError: { status: 500, body: { error: { type: "api_error", message: "boom" } } } },
      { text: "Recovered after retries." },
    ] satisfies FakeTurn[]);
    try {
      const result = await runCli(["hello"], { cwd: workspace, env: withSession(fake, home) });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.equal(result.stdout, "Recovered after retries.\n");
      const completions = fake.completions();
      assert.equal(completions.length, 3, "two retries after the initial failure");
      assert.equal(completions[0]!.body.prompt, completions[2]!.body.prompt, "the prompt is resent unchanged");
      assert.deepEqual(completions[2]!.body.messages, completions[0]!.body.messages);
      assert.doesNotMatch(result.stderr, /Rate limit reached/);
    } finally {
      await fake.close();
    }
  });

  it("handles unknown slash commands and /model list, switch and unknown ids without leaving the session", async () => {
    const workspace = path.join(tmpRoot, "slash");
    const home = path.join(tmpRoot, "slash-home");
    await fsp.mkdir(workspace, { recursive: true });
    const fake = await startFakeChat([{ text: "Small here." }] satisfies FakeTurn[]);
    try {
      const result = await runCli(["--interactive"], {
        cwd: workspace,
        env: withSession(fake, home),
        stdin: "/bogus\n/model\n/model gpt-4\n/model fake-small\nhello\n/exit\n",
      });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.match(result.stderr, /Unknown command: \/bogus\. Type \/help to see the available commands\./);
      assert.match(result.stderr, /Current model: fake-large/);
      assert.match(result.stderr, /environment: fake-large \(current\), fake-small/);
      // An unlisted id is accepted on the current provider, as before.
      assert.match(result.stderr, /Model set to gpt-4 on environment\./);
      assert.match(result.stderr, /Model set to fake-small on environment\./);
      assert.equal(result.stdout, "Small here.\n", "the session keeps working after bad commands");
      assert.equal(fake.completions().length, 1);
      assert.equal(fake.completions()[0]!.body.model, "fake-small", "the switched model is used");
    } finally {
      await fake.close();
    }
  });

  it("/diff explains non-git workspaces and shows git status and diff statistics in a repository", async () => {
    // Not a git repository.
    const plain = path.join(tmpRoot, "diff-plain");
    const plainHome = path.join(tmpRoot, "diff-plain-home");
    await fsp.mkdir(plain, { recursive: true });
    const fake = await startFakeChat([]);
    try {
      const result = await runCli(["--interactive"], {
        cwd: plain,
        env: withSession(fake, plainHome),
        stdin: "/diff\n/exit\n",
      });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}`);
      assert.match(result.stderr, /This workspace is not a git repository/);
      assert.match(result.stderr, /git init/);

      // A git repository with a modification and an untracked file.
      const repo = path.join(tmpRoot, "diff-repo");
      const repoHome = path.join(tmpRoot, "diff-repo-home");
      await fsp.mkdir(repo, { recursive: true });
      const git = (args: string[]) =>
        execFileSync("git", args, {
          cwd: repo,
          stdio: "ignore",
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" },
        });
      git(["init", "-q"]);
      await fsp.writeFile(path.join(repo, "a.txt"), "before\n", "utf8");
      git(["add", "a.txt"]);
      git(["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "init"]);
      await fsp.writeFile(path.join(repo, "a.txt"), "after\n", "utf8");
      await fsp.writeFile(path.join(repo, "new-file.txt"), "untracked\n", "utf8");

      const repoResult = await runCli(["--interactive"], {
        cwd: repo,
        env: withSession(fake, repoHome),
        stdin: "/diff\n/exit\n",
      });
      assert.equal(repoResult.code, 0, `stderr:\n${repoResult.stderr}`);
      assert.match(repoResult.stderr, /Workspace changes/);
      assert.match(repoResult.stderr, /a\.txt \|/);
      assert.match(repoResult.stderr, /git status --short:/);
      assert.match(repoResult.stderr, /new-file\.txt/);
      assert.match(repoResult.stderr, /Full patch: git diff/);
    } finally {
      await fake.close();
    }
  });

  it("--max-turns ends the turn with a tool-less summary step instead of stopping mid-task", async () => {
    const workspace = path.join(tmpRoot, "pending");
    const home = path.join(tmpRoot, "pending-home");
    await fsp.mkdir(workspace, { recursive: true });
    const fake = await startFakeChat([
      { text: execBlock('text("precious output")') },
      { text: "Did the first step; the rest is left." },
      { text: "Kept going." },
    ] satisfies FakeTurn[]);
    try {
      const result = await runCli(["--interactive", "--max-turns", "1"], {
        cwd: workspace,
        env: withSession(fake, home),
        stdin: "do the work\nkeep going\n/exit\n",
      });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.match(result.stderr, /That was the last tool step of this request; asking the model to summarise what is left\./);
      assert.equal(result.stdout, "Did the first step; the rest is left.\nKept going.\n");
      assert.doesNotMatch(result.stderr, /Stopped with 1 unsent exec result/);

      const completions = fake.completions();
      assert.equal(completions.length, 3, "the tool step, the final summary step, then the next message");
      // The final step carries the last exec result and the final-step note, and sends no tools.
      const finalPrompt = String(completions[1]!.body.prompt);
      assert.match(finalPrompt, /<exec_result status="ok">\nprecious output\n<\/exec_result>/);
      assert.match(finalPrompt, /This is the final step of this request/);
      assert.equal(completions[1]!.body.tools, undefined, "the final step offers no tools");
      // The next user message starts fresh, with nothing left pending.
      assert.equal(completions[2]!.body.prompt, "keep going");
    } finally {
      await fake.close();
    }
  });

  it("--max-turns 0 means no cap: the turn keeps going past it", async () => {
    const workspace = path.join(tmpRoot, "uncapped");
    const home = path.join(tmpRoot, "uncapped-home");
    await fsp.mkdir(workspace, { recursive: true });
    const fake = await startFakeChat([
      ...Array.from({ length: 6 }, () => ({ text: execBlock('text("tick")') })),
      { text: "Finished everything." },
    ] satisfies FakeTurn[]);
    try {
      const result = await runCli(["--interactive", "--max-turns", "0"], {
        cwd: workspace,
        env: withSession(fake, home),
        stdin: "keep working\n/exit\n",
      });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.equal(result.stdout, "Finished everything.\n");
      assert.equal(fake.completions().length, 7);
      assert.doesNotMatch(result.stderr, /max-turns|last tool step/);
    } finally {
      await fake.close();
    }
  });

  it("/continue picks the conversation up again after a --max-turns stop", async () => {
    const workspace = path.join(tmpRoot, "pending-continue");
    const home = path.join(tmpRoot, "pending-continue-home");
    await fsp.mkdir(workspace, { recursive: true });
    const fake = await startFakeChat([
      { text: execBlock('text("unfinished business")') },
      // The final step answers with tools, so the turn really does stop.
      { text: execBlock('text("more work")') },
      { text: "Picked it up again." },
    ] satisfies FakeTurn[]);
    try {
      const result = await runCli(["--interactive", "--max-turns", "1"], {
        cwd: workspace,
        env: withSession(fake, home),
        stdin: "start\n/continue\n/exit\n",
      });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.match(result.stderr, /Stopped after 2 model requests \(--max-turns\)/);
      assert.equal(result.stdout, "Picked it up again.\n");
      const completions = fake.completions();
      assert.equal(completions.length, 3);
      // The refused final call is handed back with /continue, so nothing is lost.
      assert.match(String(completions[2]!.body.prompt), /Not run: this was the final step/);
      assert.match(String(completions[2]!.body.prompt), /Continue from where you left off\./);
    } finally {
      await fake.close();
    }
  });

  it("--quiet hides the banner, exec output and summaries but keeps the answer and warnings", async () => {
    const workspace = path.join(tmpRoot, "quiet");
    const home = path.join(tmpRoot, "quiet-home");
    await fsp.mkdir(workspace, { recursive: true });
    const fake = await startFakeChat([
      { text: `Working.\n${execBlock('text("hidden output")')}` },
      { text: "Wrapped up." },
    ] satisfies FakeTurn[]);
    try {
      const result = await runCli(["do it", "--quiet", "--max-turns", "1"], {
        cwd: workspace,
        env: withSession(fake, home),
      });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.equal(result.stdout, "Working.\nWrapped up.\n");
      // Banner, exec header/result preview, tool traces and summary are hidden.
      assert.doesNotMatch(result.stderr, /sheyna ·/);
      assert.doesNotMatch(result.stderr, /⏺/);
      assert.doesNotMatch(result.stderr, /└/);
      assert.doesNotMatch(result.stderr, /1 req/);
      assert.ok(!result.stderr.includes("hidden output"));
      assert.ok(!result.stdout.includes("hidden output"));
    } finally {
      await fake.close();
    }
  });

  it("joins lines ending with a backslash into one message", async () => {
    const workspace = path.join(tmpRoot, "continuation");
    const home = path.join(tmpRoot, "continuation-home");
    await fsp.mkdir(workspace, { recursive: true });
    const fake = await startFakeChat([{ text: "Got it." }] satisfies FakeTurn[]);
    try {
      const result = await runCli(["--interactive"], {
        cwd: workspace,
        env: withSession(fake, home),
        stdin: "first line \\\nsecond line\n/exit\n",
      });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.equal(result.stdout, "Got it.\n");
      const completions = fake.completions();
      assert.equal(completions.length, 1);
      assert.equal(
        completions[0]!.body.messages[1].content,
        "first line \nsecond line",
        `unexpected prompt: ${JSON.stringify(completions[0]!.body.messages[1].content)}`,
      );
    } finally {
      await fake.close();
    }
  });

  it("re-prompts on an unrecognised approval answer and 'a' allows that command prefix for the rest of the session", async () => {
    const workspace = path.join(tmpRoot, "approval");
    const home = path.join(tmpRoot, "approval-home");
    await fsp.mkdir(workspace, { recursive: true });
    const code = `const a = await tools.shell.run({ command: 'node -e "console.log(41 + 1)"' });
const b = await tools.shell.run({ command: 'node -e "console.log(6 * 7)"' });
text(a.stdout.trim(), b.stdout.trim());`;
    const fake = await startFakeChat([{ text: execBlock(code) }, { text: "Both ran." }] satisfies FakeTurn[]);
    try {
      const result = await runCli(["--interactive"], {
        cwd: workspace,
        env: withSession(fake, home),
        stdin: "run them\nmaybe\na\n/exit\n",
      });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.match(result.stderr, /Please answer y \(yes\), n \(no\), a \(always allow "node …"\), s \(session\), or q \(quit\)\./);
      assert.match(result.stderr, /Commands starting with "node" will be allowed without asking for the rest of this session\./);
      assert.equal(result.stderr.match(/⏺ shell\.run/g)?.length, 1, "the second node command is approved without asking");
      assert.equal(result.stdout, "Both ran.\n");
      const completions = fake.completions();
      assert.equal(completions.length, 2);
      assert.equal(completions[1]!.body.prompt, '<exec_result status="ok">\n42 42\n</exec_result>');
    } finally {
      await fake.close();
    }
  });

  it("does not count time spent waiting at a shell approval prompt against the exec timeout", async () => {
    const workspace = path.join(tmpRoot, "approval-pause");
    const home = path.join(tmpRoot, "approval-pause-home");
    await fsp.mkdir(workspace, { recursive: true });
    const code = [
      "const res = await tools.shell.run({ command: 'echo 42' });",
      "text(res.stdout.trim());",
    ].join("\n");
    const fake = await startFakeChat([{ text: execBlock(code) }, { text: "Approved and done." }] satisfies FakeTurn[]);
    try {
      let child!: ChildProcessWithoutNullStreams;
      let seen = "";
      let scheduled = false;
      const result = await runCli(["--interactive", "--timeout", "2000"], {
        cwd: workspace,
        env: withSession(fake, home),
        timeoutMs: 30_000,
        onSpawn: (c) => {
          child = c;
          c.stdin.write("run it\n");
        },
        onStderr: (chunk) => {
          seen += chunk;
          if (!scheduled && seen.includes("shell.run")) {
            scheduled = true;
            // Approve well after the 2 s exec timeout would have fired; the
            // clock is paused while the prompt waits for the user. (The spare
            // budget also covers the slow cmd.exe spawn on loaded machines.)
            setTimeout(() => child.stdin.end("y\n/exit\n"), 3200);
          }
        },
      });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.equal(result.stdout, "Approved and done.\n");
      assert.match(result.stderr, /⏺ shell\.run/);
      assert.doesNotMatch(result.stderr, /timed out/);
      const completions = fake.completions();
      assert.equal(completions.length, 2);
      assert.equal(completions[1]!.body.prompt, '<exec_result status="ok">\n42\n</exec_result>');
    } finally {
      await fake.close();
    }
  });

  it("cancels an approval left pending by a finished script and keeps the session usable", async () => {
    const workspace = path.join(tmpRoot, "approval-leftover");
    const home = path.join(tmpRoot, "approval-leftover-home");
    await fsp.mkdir(workspace, { recursive: true });
    // Starts a shell command without awaiting it and finishes the script: its
    // approval prompt must be dismissed rather than left pending on the reader.
    const firstCode = [
      "tools.shell.run({ command: 'echo ran>should-not-run.txt' }).catch(() => {});",
      "await new Promise((resolve) => setTimeout(resolve, 60));",
      'text("finished without waiting");',
    ].join("\n");
    const secondCode = [
      `const r = await tools.shell.run({ command: 'node -e "console.log(43)"' });`,
      "text(r.stdout.trim());",
    ].join("\n");
    const fake = await startFakeChat(
      [
        { text: execBlock(firstCode) },
        { text: execBlock(secondCode) },
        { text: "Recovered after approval." },
      ] satisfies FakeTurn[],
    );
    try {
      let child!: ChildProcessWithoutNullStreams;
      let seen = "";
      let scheduled = false;
      const result = await runCli(["--interactive"], {
        cwd: workspace,
        env: withSession(fake, home),
        timeoutMs: 30_000,
        onSpawn: (c) => {
          child = c;
          c.stdin.write("start\n");
        },
        onStderr: (chunk) => {
          seen += chunk;
          // The stale prompt was cancelled before "Cancelled." is printed, so
          // the answer to the next command cannot be eaten by it.
          if (!scheduled && seen.includes("Cancelled.")) {
            scheduled = true;
            child.stdin.end("y\n/exit\n");
          }
        },
      });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.equal(result.stdout, "Recovered after approval.\n");
      assert.match(result.stderr, /Cancelled\./, "the stale approval prompt is dismissed");
      assert.doesNotMatch(result.stderr, /another question is pending/);
      assert.equal(existsSync(path.join(workspace, "should-not-run.txt")), false, "the leftover command never ran");

      const completions = fake.completions();
      assert.equal(completions.length, 3);
      assert.equal(completions[0]!.url, completions[1]!.url);
      assert.equal(completions[1]!.url, completions[2]!.url, "the conversation continues");
      assert.equal(completions[1]!.body.prompt, '<exec_result status="ok">\nfinished without waiting\n</exec_result>');
      assert.equal(completions[2]!.body.prompt, '<exec_result status="ok">\n43\n</exec_result>');
    } finally {
      await fake.close();
    }
  });
});
