import vm from "node:vm";
import { format } from "node:util";
import { parentPort, workerData } from "node:worker_threads";
import {
  SandboxTimeout,
  buildBootstrap,
  describeError,
  errorInfo,
  formatPart,
  isErrorLike,
} from "./sandbox-core.js";

interface WorkerInit {
  code: string;
  toolSpecs: Record<string, string[]>;
  timeoutMs: number;
  maxOutputChars: number;
  storeEntries: Array<[string, string]>;
  signalBuffer: SharedArrayBuffer;
  dataBuffer: SharedArrayBuffer;
}

interface WorkerRequest {
  type: "started" | "tool" | "describe" | "text" | "log" | "storeSet" | "result";
  [key: string]: unknown;
}

const init = workerData as WorkerInit;
const port = parentPort;
if (port === null) throw new Error("sandbox worker must run in a worker thread");

const timeoutMs = init.timeoutMs;
const maxOutputChars = init.maxOutputChars;
const signal = new Int32Array(init.signalBuffer);
const data = new Uint8Array(init.dataBuffer);
const store = new Map<string, string>(init.storeEntries);
const logs: string[] = [];
const outputChunks: string[] = [];
let closed = false;
let nextTimerId = 1;
const timers = new Map<number, ReturnType<typeof setTimeout>>();
const intervals = new Map<number, ReturnType<typeof setInterval>>();
const pendingCalls = new Map<number, { ok: (json?: string) => void; err: (json?: string) => void }>();
let nextCallId = 1;
let rejectLocalTimeout: ((err: Error) => void) | undefined;
let context: vm.Context;
let timerRunnerName = "";
let hostKey = "";

function post(message: WorkerRequest): void {
  try {
    port?.postMessage(message);
  } catch {
    /* main went away */
  }
}

function writeShared(text: string): void {
  const bytes = Buffer.from(text, "utf8");
  const max = data.length - 4;
  const payload = bytes.length > max ? bytes.subarray(0, max) : bytes;
  const view = new DataView(data.buffer, data.byteOffset, 4);
  view.setUint32(0, payload.length, true);
  data.set(payload, 4);
}

function readShared(): string {
  const view = new DataView(data.buffer, data.byteOffset, 4);
  const length = view.getUint32(0, true);
  return Buffer.from(data.buffer, data.byteOffset + 4, length).toString("utf8");
}

function recordLog(...args: unknown[]): void {
  if (closed) return;
  const line = format(...args);
  logs.push(line);
  post({ type: "log", line });
}

const runTimerCallback = (id: number, repeating: boolean): void => {
  if (closed) return;
  try {
    new vm.Script(`${timerRunnerName}(${id})`, { filename: "timer.js" }).runInContext(context, {
      timeout: Math.max(1, timeoutMs),
    });
  } catch (err) {
    if (isErrorLike(err) && (err as { code?: unknown }).code === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
      try {
        rejectLocalTimeout?.(new SandboxTimeout());
      } catch {
        /* ignore */
      }
    } else {
      recordLog(`Uncaught error in ${repeating ? "setInterval" : "setTimeout"} callback:`, formatPart(err));
    }
  }
};

const bridge: Record<string, unknown> = {};
bridge["callTool"] = (
  fullName: unknown,
  argsJson: unknown,
  okCb: unknown,
  errCb: unknown,
): void => {
  const ok = typeof okCb === "function" ? (okCb as (json?: string) => void) : () => {};
  const err = typeof errCb === "function" ? (errCb as (json?: string) => void) : () => {};
  if (closed) {
    try {
      err(JSON.stringify({ name: "Error", message: "Interrupted." }));
    } catch {
      /* ignore */
    }
    return;
  }
  const callId = nextCallId++;
  pendingCalls.set(callId, { ok, err });
  try {
    post({
      type: "tool",
      callId,
      fullName: typeof fullName === "string" ? fullName : String(fullName),
      argsJson: typeof argsJson === "string" ? argsJson : undefined,
    });
  } catch (e) {
    pendingCalls.delete(callId);
    try {
      err(JSON.stringify(errorInfo(e)));
    } catch {
      /* ignore */
    }
  }
};
bridge["describe"] = (name: unknown): string => {
  try {
    const request = JSON.stringify({ name: typeof name === "string" ? name : { __invalidType: typeof name } });
    writeShared(request);
    Atomics.store(signal, 0, 0);
    post({ type: "describe" });
    Atomics.wait(signal, 0, 0);
    return readShared();
  } catch (err) {
    return JSON.stringify({ ok: false, ...errorInfo(err), error: errorInfo(err).message });
  }
};
bridge["text"] = (parts: unknown): void => {
  try {
    if (Array.isArray(parts)) {
      const chunk = parts.map(formatPart).join(" ");
      outputChunks.push(chunk);
      post({ type: "text", chunk });
    }
  } catch {
    /* ignore */
  }
};
bridge["log"] = (args: unknown): void => {
  try {
    if (Array.isArray(args)) recordLog(...args);
  } catch {
    /* ignore */
  }
};
bridge["store"] = (key: unknown, json: unknown): void => {
  try {
    if (typeof key === "string" && key.length > 0 && typeof json === "string") {
      store.set(key, json);
      post({ type: "storeSet", key, json });
    }
  } catch {
    /* ignore */
  }
};
bridge["load"] = (key: unknown): string | undefined => {
  try {
    return typeof key === "string" ? store.get(key) : undefined;
  } catch {
    return undefined;
  }
};
bridge["setTimer"] = (repeating: unknown, ms: unknown): number => {
  const id = nextTimerId++;
  const delay = typeof ms === "number" && Number.isFinite(ms) ? ms : 0;
  if (repeating === true) {
    const handle = setInterval(() => runTimerCallback(id, true), delay);
    intervals.set(id, handle);
  } else {
    const handle = setTimeout(() => {
      timers.delete(id);
      runTimerCallback(id, false);
    }, delay);
    timers.set(id, handle);
  }
  return id;
};
bridge["clearTimer"] = (id: unknown): void => {
  if (typeof id !== "number") return;
  const timeout = timers.get(id);
  if (timeout !== undefined) {
    clearTimeout(timeout);
    timers.delete(id);
  }
  const interval = intervals.get(id);
  if (interval !== undefined) {
    clearInterval(interval);
    intervals.delete(id);
  }
};
Object.setPrototypeOf(bridge, null);

port.on("message", (message: unknown) => {
  if (message === null || typeof message !== "object") return;
  const msg = message as Record<string, unknown>;
  if (msg["type"] === "toolResult") {
    const callId = msg["callId"];
    if (typeof callId !== "number") return;
    const pending = pendingCalls.get(callId);
    if (pending === undefined) return;
    pendingCalls.delete(callId);
    try {
      if (msg["ok"] === true) pending.ok(msg["json"] === undefined ? undefined : String(msg["json"]));
      else pending.err(msg["errorJson"] === undefined ? undefined : String(msg["errorJson"]));
    } catch {
      /* ignore */
    }
  }
});

async function main(): Promise<void> {
  const startedAt = Date.now();
  let returned: unknown;
  let thrown: unknown;
  let hasThrown = false;
  let timedOut = false;

  const timeoutPromise = new Promise<never>((_, reject) => {
    rejectLocalTimeout = reject;
  });

  timerRunnerName = "__sheynaRunTimer_" + Math.random().toString(36).slice(2);
  hostKey = "__sheynaHost_" + Math.random().toString(36).slice(2);
  const sandbox: Record<string, unknown> = { [hostKey]: bridge };
  context = vm.createContext(sandbox, {
    name: "sheyna-exec",
    codeGeneration: { strings: false, wasm: false },
  });

  try {
    const bootstrap = new vm.Script(buildBootstrap(init.toolSpecs, timerRunnerName, hostKey), {
      filename: "sheyna-bootstrap.js",
    });
    bootstrap.runInContext(context, { timeout: timeoutMs, displayErrors: false });
    delete sandbox[hostKey];

    post({ type: "started" });
    // Wrapping in an async IIFE allows top-level await and `return value`.
    const script = new vm.Script(`(async () => {\n${init.code}\n})()`, {
      filename: "exec.js",
    });
    const vmPromise = script.runInContext(context, { timeout: timeoutMs, displayErrors: false });
    returned = await Promise.race([Promise.resolve(vmPromise as Promise<unknown>), timeoutPromise]);
  } catch (err) {
    hasThrown = true;
    thrown = err;
    const code = isErrorLike(err) ? (err as { code?: unknown }).code : undefined;
    if (err instanceof SandboxTimeout || code === "ERR_SCRIPT_EXECUTION_TIMEOUT") timedOut = true;
  } finally {
    closed = true;
    for (const handle of timers.values()) clearTimeout(handle);
    for (const handle of intervals.values()) clearInterval(handle);
    timers.clear();
    intervals.clear();
  }

  let output = outputChunks.filter((chunk) => chunk.length > 0).join("\n");
  let hasOutput = outputChunks.length > 0;

  if (!hasOutput) {
    if (returned !== undefined) {
      output = formatPart(returned);
      hasOutput = true;
    } else if (logs.length > 0) {
      // Forgiving fallback: models sometimes console.log() instead of calling text().
      output = logs.join("\n");
    }
  }

  if (output.length > maxOutputChars) {
    const fullOutput = output;
    const omitted = fullOutput.length - maxOutputChars;
    const encodedFull = JSON.stringify(fullOutput);
    let stashKey = "";
    for (let n = 1; ; n++) {
      const candidate = `__output_${n}`;
      if (!store.has(candidate)) {
        store.set(candidate, encodedFull);
        post({ type: "storeSet", key: candidate, json: encodedFull });
        stashKey = candidate;
        break;
      }
      if (store.get(candidate) === encodedFull) {
        stashKey = candidate;
        break;
      }
    }
    const quoted = JSON.stringify(stashKey);
    output =
      `${fullOutput.slice(0, maxOutputChars)}\n... [output truncated: ${omitted} more characters; ` +
      `the full ${fullOutput.length}-character output is in store() under ${quoted} — ` +
      `call load(${quoted}) in a later exec script to inspect or summarise it]`;
  }

  const durationMs = Date.now() - startedAt;

  if (hasThrown) {
    const result = {
      output,
      hasOutput,
      isError: true,
      error: describeError(thrown, timedOut, false, timeoutMs),
      logs,
      durationMs,
    };
    post({ type: "result", result, timedOut });
    return;
  }

  if (output.trim().length === 0) {
    output = "(no output — pass results to text(...) to return them to the model)";
  }
  const result = { output, hasOutput, isError: false, logs, durationMs };
  post({ type: "result", result, timedOut: false });
}

void main().catch((err) => {
  post({
    type: "result",
    timedOut: false,
    result: {
      output: "",
      hasOutput: false,
      isError: true,
      error: describeError(err, false, false, timeoutMs),
      logs,
      durationMs: 0,
    },
  });
});
