import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fsp } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { EXEC_TOOL, runTurn, type CompletionRequest } from "../src/agent.js";
import { ChatClient, type CompletionResult } from "../src/openai-compat.js";
import { startFakeChat } from "./fake-chat.js";

const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");

function runCli(args: string[], cwd: string, env: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const baseEnv = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !/^(ANTHROPIC_|CLAUDE|SHEYNA_|SARVAM_|OPENAI_)/i.test(k)),
    );
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd,
      env: { ...baseEnv, SHEYNA_TEST: "1", NODE_ENV: "test", NO_COLOR: "1", ...env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end();
  });
}

describe("native Chat Completions tool calling", () => {
  it("sends tools and accumulates streamed tool_calls", async () => {
    const fake = await startFakeChat([
      {
        text: "\n",
        toolCalls: [{ id: "call_1", name: "exec", arguments: { code: 'text("hi")' }, chunkSize: 5 }],
      },
    ]);
    try {
      const client = new ChatClient({ baseUrl: fake.url, apiKey: "k" });
      const result = await client.streamCompletion({
        messages: [{ role: "user", content: "go" }],
        model: "m",
        tools: [EXEC_TOOL],
      });
      assert.deepEqual(result.toolCalls, [
        { id: "call_1", type: "function", function: { name: "exec", arguments: '{"code":"text(\\"hi\\")"}' } },
      ]);
      const request = fake.completions()[0]!;
      assert.equal(request.body.tools[0].function.name, "exec");
      assert.equal(request.body.tool_choice, "auto");
    } finally {
      await fake.close();
    }
  });

  it("parses tool_calls from a non-streaming JSON response", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "1",
          object: "chat.completion",
          model: "m",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  { id: "call_json", type: "function", function: { name: "exec", arguments: '{"code":"return 1"}' } },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const client = new ChatClient({ baseUrl: `http://127.0.0.1:${port}` });
      const result = await client.streamCompletion({ messages: [{ role: "user", content: "go" }], model: "m" });
      assert.equal(result.toolCalls?.length, 1);
      assert.equal(result.toolCalls?.[0]?.id, "call_json");
      assert.equal(result.toolCalls?.[0]?.function.name, "exec");
      assert.equal(result.toolCalls?.[0]?.function.arguments, '{"code":"return 1"}');
    } finally {
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    }
  });

  it("runs native exec tool calls and sends matching tool results", async () => {
    const requests: CompletionRequest[] = [];
    const replies: Array<Partial<CompletionResult> & { text: string }> = [
      {
        text: "\n",
        toolCalls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "exec", arguments: JSON.stringify({ code: 'text("native ok")' }) },
          },
        ],
        stopReason: "tool_calls",
      },
      { text: "Done.", stopReason: "end_turn" },
    ];
    const complete = async (req: CompletionRequest): Promise<CompletionResult> => {
      requests.push(req);
      const next = replies.shift()!;
      req.onTextDelta?.(next.text);
      return {
        text: next.text,
        ...(next.toolCalls !== undefined ? { toolCalls: next.toolCalls } : {}),
        stopReason: next.stopReason ?? "end_turn",
        model: "m",
        usage: null,
        stoppedEarly: false,
      };
    };
    const execs: string[] = [];
    const summary = await runTurn({
      complete,
      prompt: "go",
      instructions: "sys",
      firstMessage: true,
      maxTurns: 5,
      runExec: async (code) => {
        execs.push(code);
        return { output: "native ok", hasOutput: true, isError: false, logs: [], durationMs: 1 };
      },
    });
    assert.equal(summary.stopReason, "end_turn");
    assert.equal(summary.execCalls, 1);
    assert.deepEqual(execs, ['text("native ok")']);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1]?.toolResults, [{ toolCallId: "call_1", name: "exec", content: "native ok" }]);
    assert.equal(requests[1]?.prompt, "");
  });

  it("runs a CLI turn through native tool calls and stores assistant tool_calls plus tool messages", async () => {
    const fake = await startFakeChat([
      {
        text: "\n",
        toolCalls: [
          {
            id: "call_cli",
            name: "exec",
            arguments: {
              code: 'const { entries } = await tools.fs.listDir({ path: "." }); text(entries.map((f) => f.name).join(","));',
            },
          },
        ],
      },
      { text: "All done." },
    ]);
    const workspace = await fsp.mkdtemp(path.join(os.tmpdir(), "sheyna-native-ws-"));
    const home = await fsp.mkdtemp(path.join(os.tmpdir(), "sheyna-native-home-"));
    await fsp.writeFile(path.join(workspace, "hello.txt"), "hello\n", "utf8");
    try {
      const result = await runCli(["list files"], workspace, {
        SHEYNA_HOME: home,
        HOME: home,
        USERPROFILE: home,
        SHEYNA_BASE_URL: fake.url,
        SHEYNA_API_KEY: "test-key",
      });
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /All done\./);
      const completions = fake.completions();
      assert.equal(completions.length, 2);
      const firstBody = completions[0]!.body;
      assert.equal(firstBody.tools[0].function.name, "exec");
      const secondMessages = completions[1]!.body.messages as Array<Record<string, unknown>>;
      const assistant = secondMessages.find((m) => m["role"] === "assistant" && Array.isArray(m["tool_calls"]));
      assert.ok(assistant, "assistant tool_calls message is kept in history");
      assert.equal((assistant["tool_calls"] as Array<{ id: string }>)[0]?.id, "call_cli");
      const tool = secondMessages.find((m) => m["role"] === "tool");
      assert.ok(tool, "tool result message is sent");
      assert.equal(tool["tool_call_id"], "call_cli");
      assert.match(String(tool["content"]), /hello\.txt/);
    } finally {
      await fake.close();
      await fsp.rm(workspace, { recursive: true, force: true });
      await fsp.rm(home, { recursive: true, force: true });
    }
  });
});
