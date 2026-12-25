import { Worker } from "node:worker_threads";
import type { RuntimeTools } from "./tools/types.js";
import {
  DEFAULT_MAX_OUTPUT_CHARS,
  DEFAULT_TIMEOUT_MS,
  MAX_DESCRIBE_RESPONSE_BYTES,
  SandboxTimeout,
  decodeStoredValue,
  describeError,
  encodeStoredValue,
  errorInfo,
} from "./sandbox-core.js";

declare const __SHEYNA_SANDBOX_WORKER_SOURCE__: string | undefined;

export type SandboxEvent =
  | { type: "log"; line: string }
  | { type: "tool-start"; name: string; args: unknown }
  | { type: "tool-end"; name: string; args: unknown; ok: boolean; ms: number; result?: unknown; error?: string };

/**
 * Handle for the wall-clock timeout of one exec script. Host tools that block
 * on the user (a shell approval prompt, for example) pause the clock while
 * they wait, so time spent deciding does not count against the script's
 * budget. pause() and resume() must be balanced; once the script has ended
 * both are no-ops.
 */
export interface ExecTimeoutControl {
  pause(): void;
  resume(): void;
}

export interface SandboxOptions {
  /** Typed host tools exposed to the script as `tools.<namespace>.<fn>(args)`. */
  tools: RuntimeTools;
  /** Backing map for `store(key, value)` / `load(key)`. Reuse one map across calls to persist state. */
  store?: Map<string, unknown>;
  /** Wall-clock limit for the whole script, including awaited tool calls (and excluding time spent paused via `onTimeoutControl`). */
  timeoutMs?: number;
  /** Cap on what is returned to the model. */
  maxOutputChars?: number;
  /** Backing implementation for the sandbox's `tools.describe(name)` helper (returns declarations for one namespace or tool). */
  describeTool?: (name: string) => string;
  /** Called before the script starts with a handle that can pause and resume its wall-clock timeout. */
  onTimeoutControl?: (control: ExecTimeoutControl) => void;
  /** Called after a timeout fires, before the result is returned (e.g. to kill spawned shell commands). */
  onTimeout?: () => void;
  /** Aborting this signal stops waiting for the script (e.g. the user pressed Esc). */
  signal?: AbortSignal;
  /** Called when the signal aborts, before the result is returned (e.g. to kill spawned shell commands). */
  onAbort?: () => void;
  /** Observability hook for logs and host tool calls. Errors thrown here are ignored. */
  onEvent?: (event: SandboxEvent) => void;
}

export interface ExecResult {
  /** What the model receives: text() output, or a fallback (return value / console logs / placeholder). */
  output: string;
  /** True when text() or a non-undefined return value produced the output. */
  hasOutput: boolean;
  isError: boolean;
  /** Error name + message (and a short stack for script errors) when isError is true. */
  error?: string;
  logs: string[];
  durationMs: number;
  /** True when the script was stopped because the run was interrupted. */
  aborted?: boolean;
}

interface WorkerInit {
  code: string;
  toolSpecs: Record<string, string[]>;
  timeoutMs: number;
  maxOutputChars: number;
  storeEntries: Array<[string, string]>;
  signalBuffer: SharedArrayBuffer;
  dataBuffer: SharedArrayBuffer;
}

function safeEncodeStoreValue(value: unknown): string {
  try {
    return encodeStoredValue(value);
  } catch {
    return JSON.stringify(String(value));
  }
}

function createWorker(workerData: WorkerInit): Worker {
  const injected = typeof __SHEYNA_SANDBOX_WORKER_SOURCE__ === "string" ? __SHEYNA_SANDBOX_WORKER_SOURCE__ : "";
  if (injected.length > 0) return new Worker(injected, { eval: true, workerData });
  const isTs = /\.(?:[cm]?ts)$/.test(import.meta.url);
  const url = new URL(isTs ? "./sandbox-worker.ts" : "./sandbox-worker.js", import.meta.url);
  return new Worker(url, { workerData });
}

/**
 * Run a model-written async JavaScript function body in a `node:vm` context
 * hosted in a worker thread. The worker isolates blocking synchronous code,
 * timers, blocking microtasks and runaway scripts from the main process: the
 * parent enforces the wall-clock timeout by terminating the worker, and all
 * host tools, logging, timeout pausing and events are bridged back to this
 * process.
 *
 * SECURITY: `node:vm` is not a hardened security boundary against adversarial
 * code. The worker context exposes only context-realm objects/functions and
 * host errors are converted to context errors, but a determined escape is
 * still possible in principle. Use QuickJS / isolated-vm for untrusted code.
 */
export async function runExec(code: string, opts: SandboxOptions): Promise<ExecResult> {
  const startedAt = Date.now();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputChars = opts.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  const store = opts.store ?? new Map<string, unknown>();
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const data = new Uint8Array(new SharedArrayBuffer(MAX_DESCRIBE_RESPONSE_BYTES));

  if (opts.signal?.aborted) {
    try {
      opts.onAbort?.();
    } catch {
      /* ignore */
    }
    return {
      output: "",
      hasOutput: false,
      isError: true,
      error: "Interrupted.",
      logs: [],
      durationMs: 0,
      aborted: true,
    };
  }

  const logs: string[] = [];
  const outputChunks: string[] = [];
  let finished = false;
  let timedOut = false;
  let worker: Worker | null = null;
  let resolveRun: (result: ExecResult) => void = () => {};
  const done = new Promise<ExecResult>((resolve) => {
    resolveRun = resolve;
  });

  const mirrorOutput = (): { output: string; hasOutput: boolean } => {
    let output = outputChunks.filter((chunk) => chunk.length > 0).join("\n");
    const hasOutput = outputChunks.length > 0;
    if (!hasOutput && logs.length > 0) output = logs.join("\n");
    return { output, hasOutput };
  };

  const terminateWorker = (): void => {
    const w = worker;
    worker = null;
    if (w !== null) {
      try {
        void w.terminate().catch(() => {});
      } catch {
        /* already gone */
      }
    }
  };

  const finish = (result: ExecResult): void => {
    if (finished) return;
    finished = true;
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
      timeoutHandle = undefined;
    }
    if (abortListener !== undefined) opts.signal?.removeEventListener("abort", abortListener);
    terminateWorker();
    resolveRun(result);
  };

  const emit = (event: SandboxEvent): void => {
    if (finished) return;
    try {
      opts.onEvent?.(event);
    } catch {
      /* UI hooks must never break execution */
    }
  };

  const toolLookup = new Map<string, (args?: unknown) => Promise<unknown>>();
  const toolSpecs: Record<string, string[]> = {};
  for (const [namespace, fns] of Object.entries(opts.tools)) {
    toolSpecs[namespace] = Object.keys(fns);
    for (const [fnName, fn] of Object.entries(fns)) toolLookup.set(`${namespace}.${fnName}`, fn);
  }

  const readShared = (): string => {
    const length = new DataView(data.buffer, data.byteOffset, 4).getUint32(0, true);
    return Buffer.from(data.buffer, data.byteOffset + 4, length).toString("utf8");
  };
  const writeShared = (text: string): void => {
    const bytes = Buffer.from(text, "utf8");
    const max = data.length - 4;
    const payload = bytes.length > max ? bytes.subarray(0, max) : bytes;
    new DataView(data.buffer, data.byteOffset, 4).setUint32(0, payload.length, true);
    data.set(payload, 4);
  };

  let remainingMs = timeoutMs;
  let runningSince = 0;
  let pauseDepth = 0;
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let abortListener: (() => void) | undefined;

  const triggerTimeout = (): void => {
    if (finished) return;
    timedOut = true;
    try {
      opts.onTimeout?.();
    } catch {
      /* ignore */
    }
    terminateWorker();
    const mirror = mirrorOutput();
    finish({
      output: mirror.output,
      hasOutput: mirror.hasOutput,
      isError: true,
      error: describeError(new SandboxTimeout(), true, false, timeoutMs),
      logs: [...logs],
      durationMs: Date.now() - startedAt,
    });
  };

  const armTimeout = (ms: number): void => {
    runningSince = Date.now();
    timeoutHandle = setTimeout(() => {
      timeoutHandle = undefined;
      triggerTimeout();
    }, Math.max(0, ms));
    timeoutHandle.unref?.();
  };

  const timeoutControl: ExecTimeoutControl = {
    pause: () => {
      if (finished) return;
      pauseDepth++;
      if (pauseDepth === 1 && timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
        timeoutHandle = undefined;
        remainingMs = Math.max(0, remainingMs - (Date.now() - runningSince));
      }
    },
    resume: () => {
      if (finished || pauseDepth === 0) return;
      pauseDepth--;
      if (pauseDepth === 0) armTimeout(remainingMs);
    },
  };

  const storeEntries: Array<[string, string]> = [];
  for (const [key, value] of store.entries()) storeEntries.push([key, safeEncodeStoreValue(value)]);

  try {
    worker = createWorker({
      code,
      toolSpecs,
      timeoutMs,
      maxOutputChars,
      storeEntries,
      signalBuffer: signal.buffer as SharedArrayBuffer,
      dataBuffer: data.buffer as SharedArrayBuffer,
    });
  } catch (err) {
    const info = errorInfo(err);
    return {
      output: "",
      hasOutput: false,
      isError: true,
      error: info.message,
      logs: [],
      durationMs: Date.now() - startedAt,
    };
  }

  const sendToolResult = (callId: number, ok: boolean, payload: string | undefined): void => {
    const w = worker;
    if (w === null || finished) return;
    try {
      w.postMessage(ok ? { type: "toolResult", callId, ok: true, json: payload } : { type: "toolResult", callId, ok: false, errorJson: payload });
    } catch {
      /* worker went away */
    }
  };

  worker.on("message", (raw: unknown) => {
    if (raw === null || typeof raw !== "object") return;
    const msg = raw as Record<string, unknown>;
    const type = msg["type"];
    if (type === "started") {
      if (!finished && pauseDepth === 0 && timeoutHandle === undefined) armTimeout(remainingMs);
      return;
    }
    if (type === "text") {
      if (!finished) outputChunks.push(String(msg["chunk"] ?? ""));
      return;
    }
    if (type === "log") {
      if (finished) return;
      const line = String(msg["line"] ?? "");
      logs.push(line);
      emit({ type: "log", line });
      return;
    }
    if (type === "storeSet") {
      if (finished) return;
      const key = msg["key"];
      const json = msg["json"];
      if (typeof key === "string" && typeof json === "string") {
        try {
          store.set(key, decodeStoredValue(json));
        } catch {
          /* ignore malformed store update */
        }
      }
      return;
    }
    if (type === "describe") {
      let response: string;
      try {
        let name: unknown;
        try {
          const request = JSON.parse(readShared()) as Record<string, unknown>;
          name = request["name"];
        } catch {
          name = undefined;
        }
        if (typeof name !== "string") {
          throw new Error('tools.describe(name): name must be a string such as "git" or "git.status"');
        }
        if (opts.describeTool === undefined) throw new Error("tools.describe is not available in this sandbox");
        response = JSON.stringify({ ok: true, value: opts.describeTool(name) });
      } catch (err) {
        const info = errorInfo(err);
        response = JSON.stringify({ ok: false, ...info, error: info.message });
      }
      if (Buffer.byteLength(response, "utf8") > MAX_DESCRIBE_RESPONSE_BYTES - 4) {
        response = JSON.stringify({
          ok: false,
          name: "Error",
          message: "tools.describe response is too large",
          error: "tools.describe response is too large",
        });
      }
      writeShared(response);
      Atomics.store(signal, 0, 1);
      Atomics.notify(signal, 0);
      return;
    }
    if (type === "tool") {
      const callId = typeof msg["callId"] === "number" ? msg["callId"] : 0;
      const fullName = String(msg["fullName"] ?? "");
      const fail = (err: unknown): void => {
        sendToolResult(callId, false, JSON.stringify(errorInfo(err)));
      };
      try {
        if (finished) {
          fail(new Error("Interrupted."));
          return;
        }
        const fn = toolLookup.get(fullName);
        if (fn === undefined) {
          fail(new Error("Unknown tool: " + fullName));
          return;
        }
        const args = msg["argsJson"] === undefined ? undefined : JSON.parse(String(msg["argsJson"]));
        emit({ type: "tool-start", name: fullName, args });
        const toolStartedAt = Date.now();
        void Promise.resolve()
          .then(() => fn(args))
          .then(
            (result) => {
              if (finished) return;
              emit({ type: "tool-end", name: fullName, args, ok: true, ms: Date.now() - toolStartedAt, result });
              let json: string | undefined;
              try {
                json = result === undefined ? undefined : JSON.stringify(result);
              } catch (err) {
                fail(err);
                return;
              }
              sendToolResult(callId, true, json);
            },
            (err) => {
              if (finished) return;
              const wrapped = err instanceof Error ? err : new Error(String(err));
              emit({
                type: "tool-end",
                name: fullName,
                args,
                ok: false,
                ms: Date.now() - toolStartedAt,
                error: wrapped.message,
              });
              fail(wrapped);
            },
          );
      } catch (err) {
        fail(err);
      }
      return;
    }
    if (type === "result") {
      if (finished) return;
      const result = msg["result"] as ExecResult;
      if (msg["timedOut"] === true) {
        timedOut = true;
        try {
          opts.onTimeout?.();
        } catch {
          /* ignore */
        }
      }
      if (result !== null && typeof result === "object") {
        if (!Array.isArray(result.logs)) result.logs = [...logs];
        finish(result);
      }
    }
  });
  worker.on("error", (err) => {
    if (finished) return;
    const mirror = mirrorOutput();
    finish({
      output: mirror.output,
      hasOutput: mirror.hasOutput,
      isError: true,
      error: "exec worker failed: " + (err instanceof Error ? err.message : String(err)),
      logs: [...logs],
      durationMs: Date.now() - startedAt,
    });
  });
  worker.on("exit", (code) => {
    if (finished || timedOut) return;
    const mirror = mirrorOutput();
    finish({
      output: mirror.output,
      hasOutput: mirror.hasOutput,
      isError: true,
      error: "exec worker exited unexpectedly (code " + code + ")",
      logs: [...logs],
      durationMs: Date.now() - startedAt,
    });
  });

  try {
    opts.onTimeoutControl?.(timeoutControl);
  } catch {
    /* host hooks must never break execution */
  }

  const onAbort = (): void => {
    if (finished || timedOut) return;
    try {
      opts.onAbort?.();
    } catch {
      /* ignore */
    }
    terminateWorker();
    const mirror = mirrorOutput();
    finish({
      output: mirror.output,
      hasOutput: mirror.hasOutput,
      isError: true,
      error: "Interrupted.",
      logs: [...logs],
      durationMs: Date.now() - startedAt,
      aborted: true,
    });
  };
  if (opts.signal !== undefined) {
    abortListener = onAbort;
    if (opts.signal.aborted) {
      onAbort();
    } else {
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  return done;
}
