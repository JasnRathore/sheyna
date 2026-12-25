import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startFakeChat, type FakeChat, type FakeTurn } from "./fake-chat.js";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const KEY = "sk-test-key";

async function run(script: FakeTurn[], stdin: string): Promise<{ fake: FakeChat; output: string }> {
  const fake = await startFakeChat(script);
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "sheyna-rewind-"));
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(ANTHROPIC_|CLAUDE|SHEYNA_|SARVAM_|OPENAI_)/i.test(k)) env[k] = v;
  Object.assign(env, { NO_COLOR: "1", SHEYNA_TEST: "1", NODE_ENV: "test", SHEYNA_API_KEY: KEY, SHEYNA_BASE_URL: fake.url, SHEYNA_HOME: path.join(root, "home") });
  await fsp.mkdir(path.join(root, "ws"));
  let output = "";
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, "--interactive"], { cwd: path.join(root, "ws"), env, windowsHide: true });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("CLI timed out: " + output));
    }, 40_000);
    child.stdout.on("data", (c) => (output += String(c)));
    child.stderr.on("data", (c) => (output += String(c)));
    child.on("error", reject);
    child.on("close", () => {
      clearTimeout(timer);
      resolve();
    });
    child.stdin.end(stdin);
  });
  await fake.close();
  await fsp.rm(root, { recursive: true, force: true });
  return { fake, output };
}

test("/rewind drops the rewound exchange from the message history", async () => {
  const { fake, output } = await run(
    [{ text: "reply one" }, { text: "reply two" }, { text: "reply three" }],
    ["first", "second", "/rewind 1", "third", "/exit", ""].join("\n"),
  );
  const sent = fake.completions();
  assert.equal(sent.length, 3, output);
  const roles = sent[2]!.body.messages.map((m: { role: string }) => m.role);
  assert.deepEqual(roles, ["system", "user", "assistant", "user"]);
  assert.equal(sent[2]!.body.messages[1].content, "first");
  assert.equal(sent[2]!.body.messages[2].content, "reply one");
  assert.equal(sent[2]!.body.messages[3].content, "third");
  assert.ok(!JSON.stringify(sent[2]!.body.messages).includes("reply two"), "the rewound reply is gone");
  assert.match(output, /Rewound to before: second/);
});

test("a 429 with Retry-After is retried automatically", async () => {
  const { fake, output } = await run(
    [
      { httpError: { status: 429, headers: { "retry-after": "0" } } },
      { text: "after the retry" },
    ],
    ["hello", "/exit", ""].join("\n"),
  );
  assert.equal(fake.completions().length, 2, output);
  assert.match(output, /after the retry/);
  assert.ok(!output.includes("Rate limit reached"), "the retry succeeded without showing an error");
});
