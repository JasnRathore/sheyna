import { format } from "node:util";

export const DEFAULT_TIMEOUT_MS = 180_000;
export const DEFAULT_MAX_OUTPUT_CHARS = 40_000;
export const MAX_ERROR_CHARS = 2_000;
export const MAX_DESCRIBE_RESPONSE_BYTES = 1_000_000;

export class SandboxTimeout extends Error {
  constructor() {
    super("Sandbox timeout");
    this.name = "SandboxTimeout";
  }
}

export class SandboxAbort extends Error {
  constructor() {
    super("Sandbox abort");
    this.name = "SandboxAbort";
  }
}

export function isErrorLike(value: unknown): value is { name: string; message: string; stack?: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { name?: unknown }).name === "string" &&
    typeof (value as { message?: unknown }).message === "string"
  );
}

export function formatPart(part: unknown): string {
  if (typeof part === "string") return part;
  if (part === undefined) return "undefined";
  if (isErrorLike(part)) return `${part.name}: ${part.message}`;
  try {
    const json = JSON.stringify(part, null, 2);
    if (json !== undefined) return json;
  } catch {
    /* fall through to String() */
  }
  return String(part);
}

/** Keep frames from the model's own script (and map them back to its line numbers). */
function scriptFrames(lines: string[]): string[] {
  const frames: string[] = [];
  for (const line of lines) {
    if (!/^\s+at\s/.test(line)) continue;
    const m = /exec\.js:(\d+)(?::(\d+))?/.exec(line);
    if (m === null) continue;
    // The wrapper "(async () => {" is line 1 of exec.js.
    const codeLine = Number(m[1]) - 1;
    if (codeLine < 1) continue;
    frames.push(line.replace(/exec\.js:\d+(?::\d+)?/, `exec.js:${codeLine}${m[2] !== undefined ? `:${m[2]}` : ""}`));
    if (frames.length >= 5) break;
  }
  return frames;
}

export function describeError(err: unknown, timedOut: boolean, aborted: boolean, timeoutMs: number): string {
  if (aborted || err instanceof SandboxAbort || (isErrorLike(err) && err.name === "SandboxAbort")) return "Interrupted.";
  if (
    timedOut ||
    err instanceof SandboxTimeout ||
    (isErrorLike(err) && (err as { code?: unknown }).code === "ERR_SCRIPT_EXECUTION_TIMEOUT")
  ) {
    return `exec timed out after ${timeoutMs} ms. A synchronous loop or an awaited call is likely stuck; simplify the script or run less work per exec.`;
  }
  if (isErrorLike(err)) {
    if (err.name === "ToolError") return err.message.slice(0, MAX_ERROR_CHARS);
    const lines = typeof err.stack === "string" ? err.stack.split("\n") : [];
    const header = `${err.name}: ${err.message}`;
    // Compile errors from `new vm.Script` have a stack that starts with the
    // location ("exec.js:17") followed by the source excerpt and caret, with
    // the "SyntaxError: …" line after them. Report the real message and the
    // line in the model's script instead of just the location.
    const compile = /^exec\.js:(\d+)(?::(\d+))?$/.exec((lines[0] ?? "").trim());
    if (compile !== null) {
      const codeLine = Number(compile[1]) - 1;
      const where = codeLine >= 1 ? ` (line ${codeLine} of the script)` : "";
      return `${header}${where}`.slice(0, MAX_ERROR_CHARS);
    }
    const frames = scriptFrames(lines);
    return (frames.length > 0 ? [header, ...frames].join("\n") : header).slice(0, MAX_ERROR_CHARS);
  }
  return String(err).slice(0, MAX_ERROR_CHARS);
}

export function errorInfo(err: unknown): { name: string; message: string } {
  if (isErrorLike(err)) return { name: err.name, message: err.message };
  return { name: "Error", message: String(err) };
}

/** Hide a host function's prototype chain so host intrinsics are not reachable through it. */
export function hideHostFunction<T extends (...args: never[]) => unknown>(fn: T): T {
  try {
    Object.setPrototypeOf(fn, null);
  } catch {
    /* best effort */
  }
  return fn;
}

export function logLine(...args: unknown[]): string {
  return format(...args);
}

// Host-side structured value codec used between the main process and the worker.
// It mirrors the context-side codec installed by buildBootstrap.
export function encodeStoredValue(value: unknown): string {
  const seen = new Set<object>();
  const enc = (v: unknown): unknown => {
    if (v === undefined) return { t: "u" };
    if (v === null || typeof v === "string" || typeof v === "boolean") return v;
    if (typeof v === "number") return Number.isFinite(v) ? v : { t: "n", v: String(v) };
    if (typeof v === "bigint") return { t: "b", v: String(v) };
    if (typeof v === "function" || typeof v === "symbol") {
      throw new TypeError("store() values must be structured-cloneable");
    }
    if (seen.has(v as object)) throw new TypeError("store() does not support cyclic values");
    seen.add(v as object);
    try {
      if (v instanceof Date) return { t: "d", v: v.getTime() };
      if (v instanceof RegExp) return { t: "r", s: v.source, f: v.flags };
      if (Array.isArray(v)) {
        const items: unknown[] = [];
        for (let i = 0; i < v.length; i++) items.push(enc(v[i]));
        return { t: "a", v: items };
      }
      if (v instanceof Map) return { t: "m", v: [...v.entries()].map(([k, val]) => [enc(k), enc(val)]) };
      if (v instanceof Set) return { t: "s", v: [...v].map((item) => enc(item)) };
      if (v instanceof ArrayBuffer) return { t: "ab", v: Array.from(new Uint8Array(v)) };
      if (ArrayBuffer.isView(v)) {
        const name = v.constructor?.name ?? "";
        return {
          t: "ta",
          c: name,
          v: Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)),
          l: v.byteLength,
        };
      }
      if (v instanceof Error) return { t: "e", n: v.name, m: v.message };
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(v as Record<string, unknown>)) out[key] = enc((v as Record<string, unknown>)[key]);
      return { t: "o", v: out };
    } finally {
      seen.delete(v as object);
    }
  };
  const json = JSON.stringify(enc(value));
  if (json === undefined) throw new TypeError("store() values must be structured-cloneable");
  return json;
}

export function decodeStoredValue(json: string): unknown {
  const dec = (x: unknown): unknown => {
    if (x === null || typeof x !== "object") return x;
    const o = x as Record<string, unknown>;
    switch (o["t"]) {
      case "u":
        return undefined;
      case "n":
        return o["v"] === "NaN" ? NaN : o["v"] === "Infinity" ? Infinity : -Infinity;
      case "b":
        return BigInt(String(o["v"]));
      case "d":
        return new Date(Number(o["v"]));
      case "r":
        return new RegExp(String(o["s"] ?? ""), String(o["f"] ?? ""));
      case "a":
        return (o["v"] as unknown[]).map(dec);
      case "m":
        return new Map((o["v"] as Array<[unknown, unknown]>).map(([k, val]) => [dec(k), dec(val)]));
      case "s":
        return new Set((o["v"] as unknown[]).map(dec));
      case "ab": {
        const bytes = o["v"] as number[];
        const ab = new ArrayBuffer(bytes.length);
        new Uint8Array(ab).set(bytes);
        return ab;
      }
      case "ta": {
        const bytes = o["v"] as number[];
        const buf = new ArrayBuffer(Number(o["l"] ?? bytes.length));
        new Uint8Array(buf).set(bytes);
        const name = String(o["c"] ?? "");
        if (name === "DataView") return new DataView(buf);
        const ctor = (globalThis as Record<string, unknown>)[name];
        if (typeof ctor !== "function") return buf;
        const Ctor = ctor as new (buffer: ArrayBuffer, byteOffset: number, length: number) => unknown;
        const elem = (Ctor as unknown as { BYTES_PER_ELEMENT?: number }).BYTES_PER_ELEMENT ?? 1;
        return new Ctor(buf, 0, Math.floor(buf.byteLength / elem));
      }
      case "e": {
        const err = new Error(String(o["m"] ?? ""));
        err.name = String(o["n"] ?? "Error");
        return err;
      }
      case "o": {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(o["v"] as Record<string, unknown>)) out[k] = dec(v);
        return out;
      }
      default:
        return x;
    }
  };
  return dec(JSON.parse(json));
}

/**
 * Build the JavaScript installed inside the vm context. The host bridge is
 * passed in as a temporary global, captured in local closures, and deleted
 * before any model code runs. Every object, function, Promise and Error that
 * model code can reach is therefore created in the context's own realm; the
 * host answers tool calls with JSON strings and invokes context callbacks.
 */
export function buildBootstrap(toolSpecs: Record<string, string[]>, timerRunnerName: string, hostKey: string): string {
  return `(function (host) {
  "use strict";
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  const timerFns = new Map();

  function makeError(info, fallback) {
    const err = new Error((info && info.message) || fallback || "Tool failed");
    if (info && typeof info.name === "string") err.name = info.name;
    return err;
  }

  function encodeValue(value) {
    const seen = new Set();
    function enc(v) {
      if (v === undefined) return { t: "u" };
      if (v === null || typeof v === "string" || typeof v === "boolean") return v;
      if (typeof v === "number") return Number.isFinite(v) ? v : { t: "n", v: String(v) };
      if (typeof v === "bigint") return { t: "b", v: String(v) };
      if (typeof v === "function" || typeof v === "symbol") {
        throw new TypeError("store() values must be structured-cloneable");
      }
      if (seen.has(v)) throw new TypeError("store() does not support cyclic values");
      seen.add(v);
      try {
        if (v instanceof Date) return { t: "d", v: v.getTime() };
        if (v instanceof RegExp) return { t: "r", s: v.source, f: v.flags };
        if (Array.isArray(v)) {
          const items = [];
          for (let i = 0; i < v.length; i++) items.push(enc(v[i]));
          return { t: "a", v: items };
        }
        if (v instanceof Map) return { t: "m", v: Array.from(v.entries(), ([k, val]) => [enc(k), enc(val)]) };
        if (v instanceof Set) return { t: "s", v: Array.from(v, (item) => enc(item)) };
        if (v instanceof ArrayBuffer) return { t: "ab", v: Array.from(new Uint8Array(v)) };
        if (ArrayBuffer.isView(v)) {
          const name = (v.constructor && v.constructor.name) || "";
          return {
            t: "ta",
            c: name,
            v: Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)),
            l: v.byteLength,
          };
        }
        if (v instanceof Error) return { t: "e", n: v.name, m: v.message };
        const out = {};
        for (const key of Object.keys(v)) out[key] = enc(v[key]);
        return { t: "o", v: out };
      } finally {
        seen.delete(v);
      }
    }
    return stringify(enc(value));
  }

  function decodeValue(json) {
    function dec(x) {
      if (x === null || typeof x !== "object") return x;
      switch (x.t) {
        case "u": return undefined;
        case "n": return x.v === "NaN" ? NaN : x.v === "Infinity" ? Infinity : -Infinity;
        case "b": return BigInt(x.v);
        case "d": return new Date(Number(x.v));
        case "r": return new RegExp(String(x.s || ""), String(x.f || ""));
        case "a": return x.v.map(dec);
        case "m": return new Map(x.v.map(([k, val]) => [dec(k), dec(val)]));
        case "s": return new Set(x.v.map(dec));
        case "ab": {
          const ab = new ArrayBuffer(x.v.length);
          new Uint8Array(ab).set(x.v);
          return ab;
        }
        case "ta": {
          const buf = new ArrayBuffer(Number(x.l || x.v.length));
          new Uint8Array(buf).set(x.v);
          if (x.c === "DataView") return new DataView(buf);
          const Ctor = globalThis[x.c];
          if (typeof Ctor !== "function") return buf;
          const elem = Ctor.BYTES_PER_ELEMENT || 1;
          return new Ctor(buf, 0, Math.floor(buf.byteLength / elem));
        }
        case "e": {
          const err = new Error(String(x.m || ""));
          err.name = String(x.n || "Error");
          return err;
        }
        case "o": {
          const out = {};
          for (const key of Object.keys(x.v)) out[key] = dec(x.v[key]);
          return out;
        }
        default: return x;
      }
    }
    return dec(parse(json));
  }

  function callTool(fullName, args) {
    return new Promise((resolve, reject) => {
      let payload;
      try {
        payload = args === undefined ? undefined : stringify(args);
      } catch (err) {
        reject(new TypeError("Tool arguments must be JSON-serializable"));
        return;
      }
      host.callTool(
        fullName,
        payload,
        (resultJson) => {
          try {
            resolve(resultJson === undefined ? undefined : parse(resultJson));
          } catch (err) {
            reject(err);
          }
        },
        (errorJson) => {
          let info;
          try {
            info = parse(errorJson);
          } catch {
            info = { name: "Error", message: String(errorJson) };
          }
          reject(makeError(info, "Tool failed"));
        },
      );
    });
  }

  const tools = {};
  const names = ${JSON.stringify(toolSpecs)};
  for (const ns of Object.keys(names)) {
    const group = {};
    for (const fn of names[ns]) {
      group[fn] = function (args) {
        return callTool(ns + "." + fn, args);
      };
    }
    tools[ns] = group;
  }
  tools.describe = function (name) {
    let raw;
    try {
      raw = host.describe(name);
    } catch (err) {
      throw makeError(err && { name: err.name, message: err.message }, "tools.describe failed");
    }
    let info;
    try {
      info = parse(raw);
    } catch {
      throw new Error(String(raw));
    }
    if (info.ok) return info.value;
    throw makeError(info, "tools.describe failed");
  };

  const text = function (...parts) {
    host.text(parts);
  };
  const store = function (key, value) {
    if (typeof key !== "string" || key.length === 0) {
      throw new Error("store(key, value): key must be a non-empty string");
    }
    host.store(key, encodeValue(value));
  };
  const load = function (key) {
    if (typeof key !== "string") throw new Error("load(key): key must be a string");
    const raw = host.load(key);
    return raw === undefined ? undefined : decodeValue(raw);
  };
  const structuredClone = function (value) {
    return decodeValue(encodeValue(value));
  };

  const log = function (...args) {
    host.log(args);
  };
  const consoleObj = {
    log,
    info: log,
    warn: log,
    error: log,
    debug: log,
    dir: (value) => host.log([value]),
    table: (value) => host.log([value]),
  };

  const setTimeout = function (fn, ms, ...args) {
    const id = host.setTimer(false, ms);
    timerFns.set(id, { fn, args, repeating: false });
    return id;
  };
  const setInterval = function (fn, ms, ...args) {
    const id = host.setTimer(true, ms);
    timerFns.set(id, { fn, args, repeating: true });
    return id;
  };
  const clearTimeout = function (id) {
    if (typeof id !== "number") return;
    timerFns.delete(id);
    host.clearTimer(id);
  };
  const clearInterval = clearTimeout;
  const queueMicrotask = function (fn) {
    Promise.resolve().then(() => fn());
  };

  const runTimer = function (id) {
    const entry = timerFns.get(id);
    if (!entry) return;
    if (!entry.repeating) timerFns.delete(id);
    if (typeof entry.fn === "function") entry.fn(...entry.args);
  };

  globalThis.tools = tools;
  globalThis.text = text;
  globalThis.store = store;
  globalThis.load = load;
  globalThis.structuredClone = structuredClone;
  globalThis.console = consoleObj;
  globalThis.setTimeout = setTimeout;
  globalThis.clearTimeout = clearTimeout;
  globalThis.setInterval = setInterval;
  globalThis.clearInterval = clearInterval;
  globalThis.queueMicrotask = queueMicrotask;
  Object.defineProperty(globalThis, ${JSON.stringify(timerRunnerName)}, {
    value: runTimer,
    configurable: false,
    enumerable: false,
    writable: false,
  });
})(globalThis[${JSON.stringify(hostKey)}]);
delete globalThis[${JSON.stringify(hostKey)}];`;
}
