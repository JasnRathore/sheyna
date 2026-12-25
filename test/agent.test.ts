import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatToolResult, runTurn, type Complete, type CompletionRequest, type TurnUi } from "../src/agent.js";
import type { PreparedAttachment } from "../src/attachments.js";
import type { CompletionResult, TokenUsage } from "../src/openai-compat.js";
import { runExec, type ExecResult } from "../src/sandbox.js";
import {
  CONTINUE_AFTER_EMPTY_RESPONSE,
  CONTINUE_AFTER_OUTPUT_LIMIT,
  FINAL_STEP_PROMPT,
  PENDING_RESULTS_NOTE,
  buildExecResultMessage,
  withPendingResults,
  type ExecOutcome,
} from "../src/prompt.js";
import type { RuntimeTools } from "../src/tools/types.js";

const F = "```";
const execBlock = (code: string): string => `${F}exec\n${code}\n${F}\n`;

type ScriptedReply =
  | { text?: string; chunkSize?: number; stopReason?: string; usage?: TokenUsage; model?: string }
  | { throws: unknown };

function scripted(replies: ScriptedReply[]) {
  const requests: Array<{ prompt: string; instructions?: string; images?: PreparedAttachment[] }> = [];
  let index = 0;
  const complete: Complete = async (req) => {
    requests.push({
      prompt: req.prompt,
      ...(req.instructions !== undefined ? { instructions: req.instructions } : {}),
      ...(req.images !== undefined ? { images: req.images } : {}),
    });
    const next = replies[index++];
    if (next === undefined) throw new Error("scripted model ran out of replies");
    if ("throws" in next) throw next.throws;
    const text = next.text ?? "";
    const size = next.chunkSize ?? Math.max(1, Math.ceil(text.length / 3));
    for (let offset = 0; offset < text.length; offset += size) {
      req.onTextDelta?.(text.slice(offset, offset + size));
    }
    const result: CompletionResult = {
      text,
      stopReason: next.stopReason ?? "end_turn",
      model: next.model ?? "fake-large",
      usage: next.usage ?? null,
      stoppedEarly: false,
    };
    return result;
  };
  return { complete, requests };
}

function makeEnv() {
  const runtime: RuntimeTools = {
    math: {
      add: async (args) => {
        const { a, b } = (args ?? {}) as { a: number; b: number };
        return a + b;
      },
    },
  };
  const store = new Map<string, unknown>();
  const runExecCall = (code: string): Promise<ExecResult> =>
    runExec(code, { tools: runtime, store, timeoutMs: 5_000 });
  return { runExec: runExecCall, store };
}

const baseOpts = {
  prompt: "add 2 and 3",
  instructions: "BRIDGE INSTRUCTIONS",
  firstMessage: true,
  maxTurns: 5,
};

describe("web turn loop", () => {
  it("injects instructions on the first message, runs exec, sends results back, ends on plain text", async () => {
    const env = makeEnv();
    const { complete, requests } = scripted([
      {
        text: `Let me check.\n${execBlock(`const r = await tools.math.add({ a: 2, b: 3 }); text("sum is", r);`)}`,
        usage: { promptTokens: 10, completionTokens: 1, totalTokens: 11 },
      },
      { text: "The sum is 5.", usage: { promptTokens: 11, completionTokens: 1, totalTokens: 12 } },
    ]);

    const streamed: string[] = [];
    const execs: string[] = [];
    const ui: TurnUi = {
      onTextDelta: (delta) => streamed.push(delta),
      onExecStart: (code) => execs.push(code),
    };
    const summary = await runTurn({ ...baseOpts, complete, runExec: env.runExec, ui });

    assert.equal(summary.stopReason, "end_turn");
    assert.equal(summary.requests, 2);
    assert.equal(summary.execCalls, 1);
    assert.equal(summary.usage?.totalTokens, 12);
    assert.equal(streamed.join(""), "Let me check.\nThe sum is 5.");
    assert.deepEqual(execs, [`const r = await tools.math.add({ a: 2, b: 3 }); text("sum is", r);`]);

    assert.equal(requests.length, 2);
    assert.equal(requests[0]?.prompt, "add 2 and 3");
    assert.equal(requests[0]?.instructions, "BRIDGE INSTRUCTIONS");
    assert.equal(requests[1]?.prompt, `<exec_result status="ok">\nsum is 5\n</exec_result>`);
    assert.ok(!(requests[1]?.prompt ?? "").includes("BRIDGE INSTRUCTIONS"), "instructions are not repeated");
  });

  it("runs every exec block in order and combines their results in one message", async () => {
    const env = makeEnv();
    const { complete, requests } = scripted([
      {
        text:
          "Two steps:\n" +
          execBlock(`store("n", await tools.math.add({ a: 1, b: 2 })); text("stored");`) +
          "now the second:\n" +
          execBlock(`text("loaded", load("n"));`),
      },
      { text: "done" },
    ]);
    const summary = await runTurn({ ...baseOpts, complete, runExec: env.runExec });
    assert.equal(summary.execCalls, 2);
    assert.equal(
      requests[1]?.prompt,
      buildExecResultMessage([
        { ok: true, content: "stored" },
        { ok: true, content: "loaded 3" },
      ]),
    );
    assert.equal(
      requests[1]?.prompt,
      '<exec_result status="ok">\nstored\n</exec_result>\n\n<exec_result status="ok">\nloaded 3\n</exec_result>',
    );
  });

  it("marks failed scripts as error results and includes partial output", async () => {
    const env = makeEnv();
    const { complete, requests } = scripted([
      { text: execBlock(`text("before"); throw new Error("kaput");`) },
      { text: "ok" },
    ]);
    const summary = await runTurn({ ...baseOpts, complete, runExec: env.runExec });
    assert.equal(summary.stopReason, "end_turn");
    const prompt = requests[1]?.prompt ?? "";
    assert.match(prompt, /^<exec_result status="error">\nError: .*kaput/);
    assert.match(prompt, /Output produced before the error:\nbefore\n<\/exec_result>$/);
  });

  it("sends later user messages as plain text without the instructions", async () => {
    const { complete, requests } = scripted([{ text: "hi" }]);
    await runTurn({ ...baseOpts, firstMessage: false, prompt: "second question", complete, runExec: makeEnv().runExec });
    assert.equal(requests[0]?.prompt, "second question");
  });

  it("does not show exec blocks or non-exec examples as prose incorrectly", async () => {
    const env = makeEnv();
    const { complete } = scripted([
      { text: `Example:\n${F}js\nconst a = 1;\n${F}\n${execBlock('text("real");')}Bye.` },
      { text: "ok" },
    ]);
    const streamed: string[] = [];
    const summary = await runTurn({
      ...baseOpts,
      complete,
      runExec: env.runExec,
      ui: { onTextDelta: (d) => streamed.push(d) },
    });
    assert.equal(summary.execCalls, 1);
    assert.equal(streamed.join(""), `Example:\n${F}js\nconst a = 1;\n${F}\nBye.ok`);
  });

  it("stopAtFirstExec runs only the first exec block and ignores later prose and blocks", async () => {
    const env = makeEnv();
    const { complete, requests } = scripted([
      {
        text:
          "Intro.\n" +
          execBlock('text("first")') +
          "Trailing prose.\n" +
          execBlock('text("second")'),
      },
      { text: "Done." },
    ]);
    const streamed: string[] = [];
    const summary = await runTurn({
      ...baseOpts,
      complete,
      runExec: env.runExec,
      stopAtFirstExec: true,
      ui: { onTextDelta: (d) => streamed.push(d) },
    });
    assert.equal(summary.stopReason, "end_turn");
    assert.equal(summary.execCalls, 1);
    assert.equal(requests.length, 2);
    assert.equal(streamed.join(""), "Intro.\nDone.", "prose after the block is not shown");
    assert.equal(
      requests[1]?.prompt,
      buildExecResultMessage([{ ok: true, content: "first" }]),
      "only the first block's result is sent back",
    );
  });

  it("stopAtFirstExec offers shouldStop to the transport, which can end the stream when it turns true", async () => {
    const env = makeEnv();
    const prompts: string[] = [];
    const stops: Array<(() => boolean) | undefined> = [];
    const replies = [
      `Intro.\n${execBlock('text("first")')}Trailing prose.\n${execBlock('text("second")')}`,
      "Done.",
    ];
    let index = 0;
    const complete: Complete = async (req) => {
      prompts.push(req.prompt);
      stops.push(req.shouldStop);
      const full = replies[index++] ?? "";
      let delivered = "";
      let stoppedEarly = false;
      for (let offset = 0; offset < full.length; offset += 4) {
        const piece = full.slice(offset, offset + 4);
        delivered += piece;
        req.onTextDelta?.(piece);
        if (req.shouldStop?.() === true) {
          stoppedEarly = true;
          break;
        }
      }
      return {
        text: delivered,
        stopReason: stoppedEarly ? null : "end_turn",
        model: "fake-large",
        usage: null,
        stoppedEarly,
      };
    };
    const streamed: string[] = [];
    const summary = await runTurn({
      ...baseOpts,
      complete,
      runExec: env.runExec,
      stopAtFirstExec: true,
      ui: { onTextDelta: (d) => streamed.push(d) },
    });
    assert.equal(stops.length, 2);
    assert.equal(typeof stops[0], "function");
    assert.equal(typeof stops[1], "function", "shouldStop is offered on plain replies too");
    assert.equal(summary.stopReason, "end_turn");
    assert.equal(summary.execCalls, 1);
    assert.equal(streamed.join(""), "Intro.\nDone.");
    assert.equal(prompts[1], buildExecResultMessage([{ ok: true, content: "first" }]));
  });

  it("does not offer shouldStop unless stopAtFirstExec is on", async () => {
    const env = makeEnv();
    let offered: (() => boolean) | undefined = () => false;
    const complete: Complete = async (req) => {
      offered = req.shouldStop;
      return {
        text: "plain",
        stopReason: "end_turn",
        model: "fake-large",
        usage: null,
        stoppedEarly: false,
      };
    };
    await runTurn({ ...baseOpts, complete, runExec: env.runExec });
    assert.equal(offered, undefined);
  });

  it("passes images only on the first request of a turn", async () => {
    const env = makeEnv();
    const seen: Array<{ images?: PreparedAttachment[]; instructions?: string }> = [];
    let replies = 0;
    const complete: Complete = async (req) => {
      seen.push({
        ...(req.images !== undefined ? { images: req.images } : {}),
        ...(req.instructions !== undefined ? { instructions: req.instructions } : {}),
      });
      replies++;
      return {
        text: replies === 1 ? execBlock('text("step one")') : "done",
        stopReason: "end_turn",
        model: "fake-large",
        usage: null,
        stoppedEarly: false,
      };
    };
    const images: PreparedAttachment[] = [
      { path: "shot.png", fileName: "shot.png", mimeType: "image/png", bytes: 3, kind: "image", dataBase64: "AAAA" },
    ];
    const summary = await runTurn({
      ...baseOpts,
      images,
      complete,
      runExec: env.runExec,
    });
    assert.equal(summary.requests, 2);
    assert.deepEqual(seen[0], { images, instructions: "BRIDGE INSTRUCTIONS" });
    assert.deepEqual(seen[1], {}, "exec follow-ups must not resend images or instructions");
  });

  it("asks for a tool-less final step when max_turns runs out, then ends the turn", async () => {
    const env = makeEnv();
    const warnings: string[] = [];
    const { complete, requests } = scripted([
      { text: execBlock('text("again")') },
      { text: execBlock('text("again")') },
      { text: "Here is where things stand." },
    ]);
    const summary = await runTurn({
      ...baseOpts,
      maxTurns: 2,
      complete,
      runExec: env.runExec,
      ui: { onWarning: (m) => warnings.push(m) },
    });
    // Two tool steps, then one final tool-less request that summarises.
    assert.equal(summary.stopReason, "end_turn");
    assert.equal(summary.requests, 3);
    assert.equal(requests.length, 3);
    assert.equal(warnings.some((w) => /max-turns/.test(w)), false, "the model was not cut off");
    assert.match(requests[2]?.prompt ?? "", new RegExp(FINAL_STEP_PROMPT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  });

  it("ends the turn as max_turns when the final step still asks for tools", async () => {
    const env = makeEnv();
    const warnings: string[] = [];
    const { complete, requests } = scripted([0, 1].map(() => ({ text: execBlock('text("again")') })));
    const summary = await runTurn({
      ...baseOpts,
      maxTurns: 1,
      complete,
      runExec: env.runExec,
      ui: { onWarning: (m) => warnings.push(m) },
    });
    assert.equal(summary.stopReason, "max_turns");
    assert.equal(summary.requests, 2, "one tool step plus the refused final step");
    assert.equal(requests.length, 2);
    assert.ok(warnings.some((w) => /max-turns/.test(w)));
  });

  it("has no request cap when maxTurns is not given", async () => {
    const env = makeEnv();
    const { complete, requests } = scripted([
      ...Array.from({ length: 12 }, () => ({ text: execBlock('text("more")') })),
      { text: "All done." },
    ]);
    const summary = await runTurn({ ...baseOpts, maxTurns: undefined, complete, runExec: env.runExec });
    assert.equal(summary.stopReason, "end_turn");
    assert.equal(summary.requests, 13);
    assert.equal(requests.length, 13);
  });

  it("reports refusal and max_tokens stop reasons", async () => {
    const warnings: string[] = [];
    const refusal = await runTurn({
      ...baseOpts,
      complete: scripted([{ text: "I can't help with that.", stopReason: "refusal" }]).complete,
      runExec: makeEnv().runExec,
      ui: { onWarning: (m) => warnings.push(m) },
    });
    assert.equal(refusal.stopReason, "refusal");
    assert.ok(warnings.some((w) => /declined/.test(w)));

    // A truncated reply is continued automatically (up to twice); only a
    // third one in a row ends the turn as max_tokens.
    const warnings2: string[] = [];
    const truncated = await runTurn({
      ...baseOpts,
      complete: scripted([
        { text: "cut off", stopReason: "max_tokens" },
        { text: "cut off", stopReason: "max_tokens" },
        { text: "cut off", stopReason: "max_tokens" },
      ]).complete,
      runExec: makeEnv().runExec,
      ui: { onWarning: (m) => warnings2.push(m) },
    });
    assert.equal(truncated.stopReason, "max_tokens");
    assert.equal(truncated.requests, 3);
    assert.ok(warnings2.some((w) => /output limit/.test(w)));
  });

  it("continues automatically when a reply is cut off at the output limit", async () => {
    const warnings: string[] = [];
    const { complete, requests } = scripted([
      { text: "Half a sentence", stopReason: "max_tokens" },
      { text: " and the rest." },
    ]);
    const summary = await runTurn({
      ...baseOpts,
      complete,
      runExec: makeEnv().runExec,
      ui: { onWarning: (m) => warnings.push(m) },
    });
    assert.equal(summary.stopReason, "end_turn");
    assert.equal(summary.requests, 2);
    assert.equal(requests[1]?.prompt, CONTINUE_AFTER_OUTPUT_LIMIT);
    assert.equal(warnings.length, 0);
  });

  it("continues automatically when the model replies with nothing visible", async () => {
    const { complete, requests } = scripted([{ text: "   " }, { text: "Here is the answer." }]);
    const summary = await runTurn({ ...baseOpts, complete, runExec: makeEnv().runExec });
    assert.equal(summary.stopReason, "end_turn");
    assert.equal(summary.requests, 2);
    assert.equal(requests[1]?.prompt, CONTINUE_AFTER_EMPTY_RESPONSE);
  });

  it("gives up on empty replies after two continuations", async () => {
    const { complete, requests } = scripted([{ text: "" }, { text: "" }, { text: "" }]);
    const summary = await runTurn({ ...baseOpts, complete, runExec: makeEnv().runExec });
    assert.equal(summary.stopReason, "end_turn");
    assert.equal(summary.requests, 3);
    assert.equal(requests.length, 3);
  });

  it("compacts mid-turn and carries the summary into the continuation", async () => {
    const env = makeEnv();
    const { complete, requests } = scripted([
      { text: execBlock('text("step one")') },
      { text: "carried on from the summary" },
    ]);
    let compactions = 0;
    const summary = await runTurn({
      ...baseOpts,
      complete,
      runExec: env.runExec,
      compact: async () => {
        compactions += 1;
        return "<previous_conversation_summary>\nhandoff\n</previous_conversation_summary>";
      },
    });
    assert.equal(compactions, 1);
    assert.equal(summary.stopReason, "end_turn");
    assert.match(requests[1]?.prompt ?? "", /<previous_conversation_summary>/);
    assert.match(requests[1]?.prompt ?? "", /step one/);
  });

  it("does not run an exec block that was cut off by max_tokens", async () => {
    const env = makeEnv();
    const { complete, requests } = scripted([
      { text: `${F}exec\ntext("partial")`, stopReason: "max_tokens" },
    ]);
    const warnings: string[] = [];
    let runs = 0;
    const summary = await runTurn({
      ...baseOpts,
      complete,
      runExec: async (code) => {
        runs++;
        return env.runExec(code);
      },
      ui: { onWarning: (m) => warnings.push(m) },
    });
    assert.equal(summary.stopReason, "max_tokens");
    assert.equal(summary.execCalls, 0);
    assert.equal(runs, 0);
    assert.equal(requests.length, 1);
    assert.ok(warnings.some((w) => /cut off/.test(w)));
  });

  it("runs an exec block whose closing fence ends the reply with no trailing newline", async () => {
    const env = makeEnv();
    const { complete, requests } = scripted([
      { text: `Checking.\n${F}exec\ntext("ran");\n${F}` },
      { text: "ok" },
    ]);
    const summary = await runTurn({ ...baseOpts, complete, runExec: env.runExec });
    assert.equal(summary.execCalls, 1);
    assert.equal(summary.stopReason, "end_turn");
    assert.equal(requests[1]?.prompt, '<exec_result status="ok">\nran\n</exec_result>');
  });

  it("still runs an unclosed exec block when the reply ended normally", async () => {
    const env = makeEnv();
    const { complete } = scripted([{ text: `${F}exec\ntext("no closing fence")` }, { text: "ok" }]);
    const summary = await runTurn({ ...baseOpts, complete, runExec: env.runExec });
    assert.equal(summary.execCalls, 1);
    assert.equal(summary.stopReason, "end_turn");
  });

  it("uses result.text when the transport did not stream deltas", async () => {
    const env = makeEnv();
    const replies = [`Working.\n${execBlock('text("from text field");')}`, "Done."];
    let i = 0;
    const complete: Complete = async () => ({
      text: replies[i++] ?? "",
      stopReason: "end_turn",
      model: "fake-large",
      usage: null,
    });
    const streamed: string[] = [];
    const summary = await runTurn({
      ...baseOpts,
      complete,
      runExec: env.runExec,
      ui: { onTextDelta: (d) => streamed.push(d) },
    });
    assert.equal(summary.execCalls, 1);
    assert.equal(summary.requests, 2);
    assert.equal(streamed.join(""), "Working.\nDone.");
  });

  it("stops the turn when a request fails and still closes request UI hooks", async () => {
    const env = makeEnv();
    const events: string[] = [];
    const { complete, requests } = scripted([
      { text: `Working.\n${execBlock('text("hi")')}` },
      { throws: new Error("network down") },
    ]);
    const ui: TurnUi = {
      onRequestStart: () => events.push("start"),
      onAssistantStart: () => events.push("assistant-start"),
      onRequestEnd: () => events.push("end"),
      onAssistantEnd: () => events.push("assistant-end"),
    };
    await assert.rejects(runTurn({ ...baseOpts, complete, runExec: env.runExec, ui }), /network down/);
    assert.equal(requests.length, 2);
    assert.deepEqual(events, ["start", "assistant-start", "assistant-end", "end", "start", "end"]);
  });

  it("stops immediately when interrupted mid-exec", async () => {
    const controller = new AbortController();
    let requests = 0;
    const complete: Complete = async (req) => {
      requests++;
      req.onTextDelta?.(execBlock('text("ran")'));
      return { text: execBlock('text("ran")'), stopReason: "end_turn", model: "m", usage: null, stoppedEarly: false };
    };
    await assert.rejects(
      runTurn({
        ...baseOpts,
        complete,
        runExec: async () => {
          controller.abort();
          return { output: "ran", hasOutput: true, isError: false, logs: [], durationMs: 0 };
        },
        signal: controller.signal,
      }),
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
    assert.equal(requests, 1);
  });

  it("refuses to start when already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    let requests = 0;
    const complete: Complete = async () => {
      requests++;
      return { text: "never", stopReason: "end_turn", model: "m", usage: null, stoppedEarly: false };
    };
    await assert.rejects(
      runTurn({ ...baseOpts, complete, runExec: makeEnv().runExec, signal: controller.signal }),
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
    assert.equal(requests, 0);
  });

  it("passes the turn signal through to runExec", async () => {
    const controller = new AbortController();
    const seen: Array<AbortSignal | undefined> = [];
    const env = makeEnv();
    const { complete } = scripted([{ text: execBlock('text("hi")') }, { text: "ok" }]);
    await runTurn({
      ...baseOpts,
      complete,
      runExec: (code, signal) => {
        seen.push(signal);
        return env.runExec(code);
      },
      signal: controller.signal,
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0], controller.signal);
  });
});

describe("pending exec results", () => {
  const pending: ExecOutcome[] = [
    { ok: true, content: "the value is 42" },
    { ok: false, content: "Error: boom" },
  ];

  it("delivers undelivered results ahead of the next user message", async () => {
    const { complete, requests } = scripted([{ text: "got it" }]);
    const reported: ExecOutcome[][] = [];
    const summary = await runTurn({
      ...baseOpts,
      prompt: "what next?",
      firstMessage: false,
      pending,
      complete,
      runExec: makeEnv().runExec,
      onPendingResults: (outcomes) => reported.push(outcomes),
    });
    assert.equal(summary.stopReason, "end_turn");
    assert.equal(
      requests[0]?.prompt,
      withPendingResults("what next?", pending, { wrapUserMessage: false }),
    );
    assert.ok(requests[0]?.prompt.startsWith(PENDING_RESULTS_NOTE));
    assert.match(requests[0]?.prompt ?? "", /<exec_result status="ok">\nthe value is 42\n<\/exec_result>/);
    assert.match(requests[0]?.prompt ?? "", /<exec_result status="error">\nError: boom\n<\/exec_result>/);
    assert.ok(requests[0]?.prompt.endsWith("\n\nwhat next?"));
    assert.deepEqual(reported, [[]], "everything was delivered, so nothing stays pending");
  });

  it("passes instructions separately from pending results on a new conversation", async () => {
    const { complete, requests } = scripted([{ text: "done" }]);
    await runTurn({
      ...baseOpts,
      prompt: "continue please",
      firstMessage: true,
      pending,
      complete,
      runExec: makeEnv().runExec,
    });
    assert.equal(
      requests[0]?.prompt,
      withPendingResults("continue please", pending, { wrapUserMessage: false }),
    );
    assert.equal(requests[0]?.instructions, "BRIDGE INSTRUCTIONS");
    assert.ok(requests[0]?.prompt.includes("<exec_result status=\"ok\">\nthe value is 42\n</exec_result>"));
    assert.ok(!requests[0]?.prompt.includes("<user_message>\ncontinue please"), "no nested user_message tags");
  });

  it("supports a custom note above the carried-over results", async () => {
    const { complete, requests } = scripted([{ text: "done" }]);
    await runTurn({
      ...baseOpts,
      prompt: "hi",
      firstMessage: false,
      pending: [{ ok: true, content: "x" }],
      pendingNote: "CUSTOM NOTE",
      complete,
      runExec: makeEnv().runExec,
    });
    assert.equal(
      requests[0]?.prompt,
      withPendingResults("hi", [{ ok: true, content: "x" }], { note: "CUSTOM NOTE", wrapUserMessage: false }),
    );
    assert.ok(requests[0]?.prompt.startsWith("CUSTOM NOTE\n\n"));
  });

  it("delivers the last step's results to the tool-less final step", async () => {
    const reported: ExecOutcome[][] = [];
    const { complete, requests } = scripted([
      { text: execBlock('text("precious output")') },
      { text: "Wrapped up." },
    ]);
    const summary = await runTurn({
      ...baseOpts,
      maxTurns: 1,
      complete,
      runExec: makeEnv().runExec,
      onPendingResults: (outcomes) => reported.push(outcomes),
    });
    assert.equal(summary.stopReason, "end_turn");
    assert.deepEqual(reported, [[]], "nothing was left undelivered");
    assert.match(requests[1]?.prompt ?? "", /precious output/);
  });

  it("keeps results pending when the final step still asks for tools", async () => {
    const reported: ExecOutcome[][] = [];
    const warnings: string[] = [];
    const { complete } = scripted([
      { text: execBlock('text("precious output")') },
      { text: execBlock('text("more")') },
    ]);
    const summary = await runTurn({
      ...baseOpts,
      maxTurns: 1,
      complete,
      runExec: makeEnv().runExec,
      onPendingResults: (outcomes) => reported.push(outcomes),
      ui: { onWarning: (m) => warnings.push(m) },
    });
    assert.equal(summary.stopReason, "max_turns");
    assert.equal(reported.length, 1);
    assert.equal(reported[0]!.length, 1, "the refused final call is reported as pending");
    assert.equal(reported[0]![0]!.ok, false);
    assert.match(reported[0]![0]!.content, /final step/);
    assert.ok(warnings.some((w) => /max-turns/.test(w)));
  });

  it("reports the results that were produced when the next request fails", async () => {
    const env = makeEnv();
    const reported: ExecOutcome[][] = [];
    const { complete } = scripted([
      { text: execBlock('const n = await tools.math.add({ a: 2, b: 2 }); text("sum", n);') },
      { throws: new Error("network down") },
    ]);
    await assert.rejects(
      runTurn({
        ...baseOpts,
        complete,
        runExec: env.runExec,
        onPendingResults: (outcomes) => reported.push(outcomes),
      }),
      /network down/,
    );
    assert.deepEqual(reported, [[{ ok: true, content: "sum 4" }]]);
  });

  it("keeps interrupted-mid-run and not-started results when the user aborts", async () => {
    const controller = new AbortController();
    const reported: ExecOutcome[][] = [];
    const { complete } = scripted([
      { text: execBlock('text("one")') + execBlock('text("two")') },
    ]);
    await assert.rejects(
      runTurn({
        ...baseOpts,
        complete,
        runExec: async () => {
          controller.abort();
          return {
            output: "",
            hasOutput: false,
            isError: true,
            error: "Interrupted.",
            logs: [],
            durationMs: 5,
            aborted: true,
          };
        },
        signal: controller.signal,
        onPendingResults: (outcomes) => reported.push(outcomes),
      }),
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
    assert.deepEqual(reported, [
      [
        { ok: false, content: "Interrupted by the user before this script finished." },
        { ok: false, content: "Not run: the user interrupted the turn before this script started." },
      ],
    ]);
  });

  it("records a script that completed just as the abort arrived, and skips the next block", async () => {
    const controller = new AbortController();
    const reported: ExecOutcome[][] = [];
    let runs = 0;
    const { complete } = scripted([
      { text: execBlock('text("one")') + execBlock('text("two")') },
    ]);
    await assert.rejects(
      runTurn({
        ...baseOpts,
        complete,
        runExec: async () => {
          runs++;
          controller.abort();
          // Finished normally, then the abort landed before the next block.
          return { output: "partial work", hasOutput: true, isError: false, logs: [], durationMs: 5 };
        },
        signal: controller.signal,
        onPendingResults: (outcomes) => reported.push(outcomes),
      }),
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
    assert.equal(runs, 1, "the second block never ran");
    assert.deepEqual(reported, [
      [
        { ok: true, content: "partial work" },
        { ok: false, content: "Not run: the user interrupted the turn before this script started." },
      ],
    ]);
  });

  it("does not crash when onPendingResults throws", async () => {
    const { complete } = scripted([{ text: "plain answer" }]);
    const summary = await runTurn({
      ...baseOpts,
      complete,
      runExec: makeEnv().runExec,
      onPendingResults: () => {
        throw new Error("ui bug");
      },
    });
    assert.equal(summary.stopReason, "end_turn");
  });
});

describe("result formatting", () => {
  it("formatToolResult handles error results with and without output", () => {
    const base: ExecResult = { output: "", hasOutput: false, isError: false, logs: [], durationMs: 1 };
    assert.equal(formatToolResult({ ...base, output: "ok" }), "ok");
    assert.equal(formatToolResult({ ...base, isError: true, error: "bad" }), "Error: bad");
    assert.equal(
      formatToolResult({ ...base, isError: true, error: "bad", output: "half", hasOutput: true }),
      "Error: bad\n\nOutput produced before the error:\nhalf",
    );
  });
});
