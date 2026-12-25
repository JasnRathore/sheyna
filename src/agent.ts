import type { PreparedAttachment } from "./attachments.js";
import type { CompletionResult, TokenUsage, ToolDefinition } from "./openai-compat.js";
import {
  CONTINUE_AFTER_EMPTY_RESPONSE,
  CONTINUE_AFTER_OUTPUT_LIMIT,
  FINAL_STEP_PROMPT,
  buildExecResultMessage,
  buildMisfenceNudge,
  withPendingResults,
  STEER_NOTE,
  type ExecOutcome,
} from "./prompt.js";
import type { ExecResult } from "./sandbox.js";
import { ExecStreamFilter, findMisfencedToolCode } from "./toolparse.js";

/** The one native tool exposed to Chat Completions providers. */
export const EXEC_TOOL: ToolDefinition = {
  type: "function",
  function: {
    name: "exec",
    description:
      "Run one JavaScript async function body in the sheyna sandbox. Call host tools as tools.<namespace>.<fn>(args) and return output with text(...) or a return value.",
    parameters: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description:
            "JavaScript async function body. Top-level await is allowed. Use tools.* (not require, import, process, or fs) and call text(...) for the result.",
        },
      },
      required: ["code"],
      additionalProperties: false,
    },
  },
};

export interface ToolResultMessage {
  toolCallId: string;
  name: string;
  content: string;
}

export interface CompletionRequest {
  prompt: string;
  /** Tool results answering the previous assistant tool calls. */
  toolResults?: ToolResultMessage[];
  /** System instructions, passed only with the first request of a new conversation. */
  instructions?: string;
  /** Images attached to the user's message, passed only with the first request of a turn. */
  images?: PreparedAttachment[];
  signal?: AbortSignal;
  /** Receives raw assistant text deltas (prose and `exec` fences alike). */
  onTextDelta?: (delta: string) => void;
  /**
   * Set when the transport supports it: polled during the stream and, once it
   * returns true, the transport stops reading and resolves with the text so far.
   */
  shouldStop?: () => boolean;
  /** Send the request without native tool definitions (final step, continuations). */
  noTools?: boolean;
}

/**
 * Sends one prompt with the local conversation context and resolves with the
 * complete raw reply. Injected so the turn loop can be tested without the
 * network.
 */
export type Complete = (request: CompletionRequest) => Promise<CompletionResult>;

export type TurnStopReason = "end_turn" | "max_turns" | "max_tokens" | "refusal";

export interface TurnSummary {
  stopReason: TurnStopReason;
  /** Model requests made during this turn (each request may run several exec scripts). */
  requests: number;
  /** exec scripts actually run during this turn. */
  execCalls: number;
  durationMs: number;
  /** Token usage reported by the provider for the last request of this turn, if any. */
  usage: TokenUsage | null;
}

/** UI callbacks. All optional so tests and one-shot modes can stay silent. */
export interface TurnUi {
  onRequestStart?(): void;
  onRequestEnd?(): void;
  onAssistantStart?(): void;
  onTextDelta?(delta: string): void;
  onAssistantEnd?(): void;
  onExecStart?(code: string): void;
  onExecEnd?(result: ExecResult): void;
  onInfo?(message: string): void;
  onWarning?(message: string): void;
  onTurnEnd?(summary: TurnSummary): void;
}

export interface RunTurnOptions {
  complete: Complete;
  prompt: string;
  /** System instructions for a new conversation. */
  instructions: string;
  /** True when this is the first message of a new conversation. */
  firstMessage: boolean;
  /**
   * Maximum number of model round-trips for this user request. When the budget
   * runs out the model gets one last request with a "final step" note and no
   * tools, so it can summarise instead of stopping mid-task. Undefined means no
   * cap: the context window and auto-compaction bound the turn instead.
   */
  maxTurns?: number;
  /** Runs the model's script (sandbox + host tools + store). Receives the turn signal. */
  runExec: (code: string, signal?: AbortSignal) => Promise<ExecResult>;
  /**
   * Exec results from an earlier turn that never reached the model. They are
   * delivered ahead of `prompt` so nothing the scripts produced is lost.
   */
  pending?: ExecOutcome[];
  /** Overrides the note shown above carried-over exec results. */
  pendingNote?: string;
  /**
   * Called with the exec results that were produced but not delivered when the
   * turn ends (max-turns, abort) or fails (network/auth error). Called with an
   * empty array once everything has been delivered.
   */
  onPendingResults?: (outcomes: ExecOutcome[]) => void;
  /**
   * Messages the user typed while the turn was running. Asked for between tool
   * calls, so they reach the model with the exec results at no extra request.
   */
  steer?: () => string[];
  ui?: TurnUi;
  signal?: AbortSignal;
  /**
   * When a reply has no exec block but contains tool-calling code in an
   * ordinary js/ts fence, ask the model once per turn to resend it as an exec
   * block. Default true.
   */
  nudgeMisfencedCode?: boolean;
  /**
   * Stop consuming each reply as soon as its first exec block closes and run it
   * right away. Later prose or additional exec blocks in that reply are
   * ignored, and transports that can cancel the stream do so. Default false.
   */
  stopAtFirstExec?: boolean;
  /**
   * Compact the conversation mid-turn when the context estimate nears the
   * limit, instead of waiting for the next user message. Returns the handoff
   * summary to carry into the continuation, or null when nothing was compacted.
   */
  compact?: CompactDuringTurn;
  /** Images attached to the user's message (sent with the first request of the turn). */
  images?: PreparedAttachment[];
  /**
   * When true, no native tool definitions are sent: the request is plain chat.
   * Used for the tool-less final step and for automatic continuations.
   */
  noTools?: boolean;
}

/** Options for {@link RunTurnOptions.compact}. */
export interface CompactDuringTurn {
  /**
   * Called between requests. When the context estimate is near the limit, the
   * host compacts the conversation and returns the handoff summary to seed the
   * continuation prompt; null when nothing was compacted.
   */
  (): Promise<string | null>;
}

function abortError(): Error {
  const err = new Error("Request cancelled");
  err.name = "AbortError";
  return err;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw abortError();
}

export function formatToolResult(result: ExecResult): string {
  if (!result.isError) return result.output;
  const error = result.error ?? "exec failed";
  if (result.hasOutput && result.output.trim().length > 0) {
    return `Error: ${error}\n\nOutput produced before the error:\n${result.output}`;
  }
  return `Error: ${error}`;
}

const INTERRUPTED_BEFORE_START = "Not run: the user interrupted the turn before this script started.";
const INTERRUPTED_MID_RUN = "Interrupted by the user before this script finished.";

/** Automatic continuations allowed for a reply cut off at the output token limit. */
const MAX_OUTPUT_LIMIT_CONTINUATIONS = 2;
/** Automatic continuations allowed for a reply with no visible output. */
const MAX_EMPTY_CONTINUATIONS = 2;

/**
 * Code Mode turn loop.
 *
 * One user request goes in. Each round-trip sends a prompt (the user's text on
 * a new conversation, with the bridge instructions as the system message, or
 * the `<exec_result>` message for the previous reply's exec blocks). The
 * streamed reply is split into prose (forwarded to the UI live) and `exec`
 * blocks, which are run in order. When a reply contains no `exec` block, the
 * turn is over. The transport keeps the message history locally.
 *
 * Exec results that are produced but never accepted by the model (the turn was
 * interrupted, hit maxTurns, or the next request failed) are reported through
 * `onPendingResults` so the caller can hand them over on the next message.
 */
export async function runTurn(opts: RunTurnOptions): Promise<TurnSummary> {
  const ui = opts.ui ?? {};
  const startedAt = Date.now();
  let requests = 0;
  let execCalls = 0;
  let stopReason: TurnStopReason = "max_turns";
  let usage: TokenUsage | null = null;
  let nudged = false;
  let prompt = opts.prompt;
  let nextToolResults: ToolResultMessage[] | undefined;
  /** Exec results that have been produced but not yet accepted by the model. */
  let unsent: ExecOutcome[] = opts.pending ? [...opts.pending] : [];

  const reportPending = (): void => {
    try {
      opts.onPendingResults?.(unsent.length > 0 ? [...unsent] : []);
    } catch {
      /* reporting must never mask the turn outcome */
    }
  };

  try {
    // The request budget is a soft limit. When it runs out the model gets one
    // last request with no tools (the "final step"), so it can summarise
    // instead of being cut off mid-task. Undefined means no budget at all.
    const maxTurns = opts.maxTurns ?? Number.POSITIVE_INFINITY;
    /** Tool steps used so far. */
    let step = 0;
    /** Requests made, including automatic continuations (which cost no budget). */
    let request = 0;
    let finalStep = false;
    let outputLimitContinuations = 0;
    let emptyContinuations = 0;
    /** Set for automatic continuations, which run without tools. */
    let noToolsNext = false;
    /** Set when a mid-turn compaction restarted the conversation. */
    let restarted = false;

    for (;;) {
      throwIfAborted(opts.signal);
      const noTools = finalStep || noToolsNext;
      noToolsNext = false;

      if (request === 0) {
        if (unsent.length > 0) {
          prompt = withPendingResults(opts.prompt, unsent, {
            wrapUserMessage: false,
            ...(opts.pendingNote !== undefined ? { note: opts.pendingNote } : {}),
          });
        } else {
          prompt = opts.prompt;
        }
      } else if (opts.compact !== undefined) {
        // Compact mid-turn when the context is nearly full, and carry the
        // handoff summary into this continuation instead of stopping the turn.
        const summary = await opts.compact();
        if (summary !== null) {
          // The conversation restarted, so the instructions go out again.
          restarted = true;
          if (nextToolResults !== undefined && nextToolResults.length > 0) {
            const lastResult = nextToolResults[nextToolResults.length - 1]!;
            lastResult.content = summary + "\n\n" + lastResult.content;
          } else {
            prompt = prompt.length > 0 ? summary + "\n\n" + prompt : summary;
          }
        }
      }

      let textStarted = false;
      const stopAtFirstExec = opts.stopAtFirstExec === true && !noTools;
      const filter = new ExecStreamFilter(
        (prose) => {
          if (!textStarted) {
            textStarted = true;
            ui.onAssistantStart?.();
          }
          ui.onTextDelta?.(prose);
        },
        stopAtFirstExec ? { stopAtFirstExec: true } : {},
      );

      ui.onRequestStart?.();
      let result: CompletionResult | undefined;
      let failure: unknown;
      let failed = false;
      let gotDelta = false;
      let raw = "";
      try {
        result = await opts.complete({
          prompt: nextToolResults !== undefined ? "" : prompt,
          ...(nextToolResults !== undefined ? { toolResults: nextToolResults } : {}),
          ...(request === 0 && opts.firstMessage ? { instructions: opts.instructions } : {}),
          ...(restarted ? { instructions: opts.instructions } : {}),
          ...(request === 0 && opts.images !== undefined && opts.images.length > 0 ? { images: opts.images } : {}),
          onTextDelta: (delta) => {
            gotDelta = true;
            raw += delta;
            filter.push(delta);
          },
          ...(stopAtFirstExec ? { shouldStop: () => filter.halted } : {}),
          ...(noTools ? { noTools: true } : {}),
          ...(opts.signal ? { signal: opts.signal } : {}),
        });
        // Tolerate transports that resolve without streaming deltas.
        if (!gotDelta && result.text.length > 0) {
          filter.push(result.text);
          raw = result.text;
        }
      } catch (err) {
        failed = true;
        failure = err;
      }
      try {
        filter.finish();
      } catch {
        /* finishing the parser must never mask the real outcome */
      }
      if (textStarted) ui.onAssistantEnd?.();
      ui.onRequestEnd?.();
      if (failed) throw failure;
      if (result === undefined) throw new Error("The model request finished without a reply.");

      // The model accepted this prompt (and anything carried in it).
      unsent = [];
      requests++;
      request++;
      if (result.usage !== null) usage = result.usage;

      const nativeCalls = result.toolCalls ?? [];
      if (result.stopReason === "max_tokens" && (filter.endedInsideExec || nativeCalls.length > 0)) {
        stopReason = "max_tokens";
        ui.onWarning?.(
          "The reply was cut off in the middle of a tool call, so it was not run. Ask the model to continue or split the task into smaller steps.",
        );
        break;
      }

      type PendingBlock = { code: string; toolCallId?: string; error?: string };
      let blocks: PendingBlock[];
      if (nativeCalls.length > 0) {
        blocks = nativeCalls.map((call) => {
          if (call.function.name !== "exec") {
            return { code: "", toolCallId: call.id, error: 'Unknown tool "' + call.function.name + '". Only exec is available.' };
          }
          let parsed: unknown;
          try {
            parsed = call.function.arguments.trim().length > 0 ? JSON.parse(call.function.arguments) : {};
          } catch {
            return { code: "", toolCallId: call.id, error: "The exec tool arguments were not valid JSON." };
          }
          const code =
            parsed !== null && typeof parsed === "object" && typeof (parsed as Record<string, unknown>)["code"] === "string"
              ? String((parsed as Record<string, unknown>)["code"])
              : "";
          if (code.trim().length === 0) {
            return { code: "", toolCallId: call.id, error: "The exec tool needs a non-empty `code` string." };
          }
          return { code, toolCallId: call.id };
        });
      } else {
        blocks = filter.execBlocks.map((code) => ({ code }));
      }

      // The final step has no tools: a tool call there is refused and ends the
      // turn. The refused call is reported as an error result so nothing the
      // model produced is lost when the next message carries it over.
      if (finalStep && blocks.length > 0) {
        stopReason = "max_turns";
        ui.onWarning?.("The model asked for more tools on the final step of this request, so they were not run.");
        unsent = blocks.map((block) => ({
          ok: false,
          content: "Not run: this was the final step of the request, so tools are unavailable.",
          ...(block.toolCallId !== undefined ? { toolCallId: block.toolCallId } : {}),
        }));
        break;
      }

      if (blocks.length === 0) {
        if (
          opts.nudgeMisfencedCode !== false &&
          !nudged &&
          result.stopReason !== "refusal" &&
          result.stopReason !== "max_tokens" &&
          findMisfencedToolCode(raw) !== null
        ) {
          nudged = true;
          ui.onInfo?.("The model put tool-calling code in a non-`exec` fence, so nothing ran. Asking it to resend it as `exec`.");
          nextToolResults = undefined;
          prompt = buildMisfenceNudge();
          continue;
        }
        // A reply cut off at the output token limit is continued automatically,
        // instead of ending the turn mid-sentence.
        if (result.stopReason === "max_tokens" && outputLimitContinuations < MAX_OUTPUT_LIMIT_CONTINUATIONS) {
          outputLimitContinuations += 1;
          ui.onInfo?.("The reply hit the output limit; continuing automatically.");
          nextToolResults = undefined;
          prompt = CONTINUE_AFTER_OUTPUT_LIMIT;
          noToolsNext = true;
          continue;
        }
        // A reply with no visible output at all gets the same treatment.
        if (
          result.stopReason !== "refusal" &&
          result.stopReason !== "max_tokens" &&
          raw.trim().length === 0 &&
          emptyContinuations < MAX_EMPTY_CONTINUATIONS
        ) {
          emptyContinuations += 1;
          ui.onInfo?.("The model replied with nothing visible; asking it to continue.");
          nextToolResults = undefined;
          prompt = CONTINUE_AFTER_EMPTY_RESPONSE;
          noToolsNext = true;
          continue;
        }
        if (result.stopReason === "refusal") {
          stopReason = "refusal";
          ui.onWarning?.("The model declined this request (stop_reason: refusal).");
        } else if (result.stopReason === "max_tokens") {
          stopReason = "max_tokens";
          ui.onWarning?.("The reply hit the output limit and was cut off. Ask the model to continue.");
        } else {
          stopReason = "end_turn";
        }
        break;
      }

      const outcomes: ExecOutcome[] = [];
      const native = nativeCalls.length > 0;
      for (let blockIndex = 0; blockIndex < blocks.length; blockIndex++) {
        const block = blocks[blockIndex]!;
        const callId = block.toolCallId !== undefined ? { toolCallId: block.toolCallId } : {};
        if (opts.signal?.aborted) {
          for (let rest = blockIndex; rest < blocks.length; rest++) {
            const restId = blocks[rest]!.toolCallId;
            outcomes.push({ ok: false, content: INTERRUPTED_BEFORE_START, ...(restId !== undefined ? { toolCallId: restId } : {}) });
          }
          unsent = outcomes;
          throw abortError();
        }
        if (block.error !== undefined) {
          ui.onWarning?.(block.error);
          outcomes.push({ ok: false, content: "Error: " + block.error, ...callId });
          continue;
        }
        const code = block.code;
        ui.onExecStart?.(code);
        let execResult: ExecResult;
        try {
          execResult = await opts.runExec(code, opts.signal);
        } catch (err) {
          // runExec normally returns errors as results; never let a harness bug hang the turn.
          execResult = {
            output: "",
            hasOutput: false,
            isError: true,
            error: err instanceof Error ? err.message : String(err),
            logs: [],
            durationMs: 0,
          };
        }
        execCalls++;
        if (opts.signal?.aborted) {
          // The turn was interrupted: keep what this script produced (if it
          // finished) or say that it was cut short. Any later blocks never ran.
          ui.onExecEnd?.(execResult);
          outcomes.push(
            execResult.aborted === true
              ? { ok: false, content: INTERRUPTED_MID_RUN, ...callId }
              : { ok: !execResult.isError, content: formatToolResult(execResult), ...callId },
          );
          for (let rest = blockIndex + 1; rest < blocks.length; rest++) {
            const restId = blocks[rest]!.toolCallId;
            outcomes.push({ ok: false, content: INTERRUPTED_BEFORE_START, ...(restId !== undefined ? { toolCallId: restId } : {}) });
          }
          unsent = outcomes;
          throw abortError();
        }
        ui.onExecEnd?.(execResult);
        outcomes.push({ ok: !execResult.isError, content: formatToolResult(execResult), ...callId });
      }

      unsent = outcomes;
      throwIfAborted(opts.signal);

      // This tool step used one unit of the budget.
      step += 1;
      const budgetSpent = step >= maxTurns;

      // Build the next request's tool results or prompt.
      if (native) {
        nextToolResults = outcomes.map((outcome) => ({
          toolCallId: outcome.toolCallId ?? "call_unknown",
          name: "exec",
          content: outcome.content,
        }));
        prompt = "";
      } else {
        nextToolResults = undefined;
        prompt = buildExecResultMessage(outcomes);
      }

      if (budgetSpent) {
        if (finalStep) {
          // The final step still produced tool calls; nothing more runs this turn.
          stopReason = "max_turns";
          break;
        }
        // One last tool-less request so the model can say where things stand.
        finalStep = true;
        if (nextToolResults !== undefined && nextToolResults.length > 0) {
          const lastResult = nextToolResults[nextToolResults.length - 1]!;
          lastResult.content = lastResult.content + "\n\n" + FINAL_STEP_PROMPT;
        } else {
          prompt = prompt.length > 0 ? prompt + "\n\n" + FINAL_STEP_PROMPT : FINAL_STEP_PROMPT;
        }
        ui.onInfo?.("That was the last tool step of this request; asking the model to summarise what is left.");
        continue;
      }

      // Messages typed while the turn ran are handed over with the results.
      const typed = opts.steer?.() ?? [];
      if (typed.length > 0) {
        const note = typed.join("\n\n");
        if (nextToolResults !== undefined && nextToolResults.length > 0) {
          const lastResult = nextToolResults[nextToolResults.length - 1]!;
          lastResult.content = lastResult.content + "\n\n" + STEER_NOTE + "\n<user_message>\n" + note + "\n</user_message>";
        } else {
          prompt = prompt + "\n\n" + STEER_NOTE + "\n<user_message>\n" + note + "\n</user_message>";
        }
      }
    }

    if (stopReason === "max_turns") {
      ui.onWarning?.(
        `Stopped after ${requests} model requests (--max-turns). Send another message to continue.`,
      );
    }

    reportPending();
    const summary: TurnSummary = {
      stopReason,
      requests,
      execCalls,
      durationMs: Date.now() - startedAt,
      usage,
    };
    ui.onTurnEnd?.(summary);
    return summary;
  } catch (err) {
    reportPending();
    throw err;
  }
}
