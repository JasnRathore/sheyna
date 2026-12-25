import { lookup as dnsLookup } from "node:dns/promises";
import { createRequire } from "node:module";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { ToolError, type ToolNamespace, type ToolSpec } from "./types.js";
import { asObject, errorMessage, getOptionalPositiveInt, getString } from "./validate.js";

const MAX_REDIRECTS = 5;
declare const __SHEYNA_VERSION__: string | undefined;
const USER_AGENT_VERSION = (() => {
  if (typeof __SHEYNA_VERSION__ === "string" && __SHEYNA_VERSION__.length > 0) return __SHEYNA_VERSION__;
  try {
    const pkg = createRequire(import.meta.url)("../../package.json") as { version?: unknown };
    return typeof pkg.version === "string" && pkg.version.length > 0 ? pkg.version : "dev";
  } catch {
    return "dev";
  }
})();
const blockedAddresses = new net.BlockList();
for (const [address, prefix, type] of [
  ["0.0.0.0", 8, "ipv4"],
  ["10.0.0.0", 8, "ipv4"],
  ["100.64.0.0", 10, "ipv4"],
  ["127.0.0.0", 8, "ipv4"],
  ["169.254.0.0", 16, "ipv4"],
  ["172.16.0.0", 12, "ipv4"],
  ["192.0.0.0", 24, "ipv4"],
  ["192.0.2.0", 24, "ipv4"],
  ["192.88.99.0", 24, "ipv4"],
  ["192.168.0.0", 16, "ipv4"],
  ["198.18.0.0", 15, "ipv4"],
  ["198.51.100.0", 24, "ipv4"],
  ["203.0.113.0", 24, "ipv4"],
  ["224.0.0.0", 4, "ipv4"],
  ["240.0.0.0", 4, "ipv4"],
  ["::", 128, "ipv6"],
  ["::1", 128, "ipv6"],
  ["64:ff9b::", 96, "ipv6"],
  ["64:ff9b:1::", 48, "ipv6"],
  ["100::", 64, "ipv6"],
  ["2001::", 32, "ipv6"],
  ["2001:db8::", 32, "ipv6"],
  ["2002::", 16, "ipv6"],
  ["fc00::", 7, "ipv6"],
  ["fe80::", 10, "ipv6"],
  ["ff00::", 8, "ipv6"],
] as const) {
  if (type === "ipv4") blockedAddresses.addSubnet(address, prefix, "ipv4");
  else blockedAddresses.addSubnet(address, prefix, "ipv6");
}

/** True for loopback, private, link-local, multicast and other non-public addresses. */
export function isBlockedAddress(rawAddress: string): boolean {
  let address = rawAddress.trim().replace(/^\[|\]$/g, "");
  const zone = address.indexOf("%");
  if (zone >= 0) address = address.slice(0, zone);
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped !== null) address = mapped[1] as string;
  const family = net.isIP(address);
  if (family === 4) return blockedAddresses.check(address, "ipv4");
  if (family === 6) return blockedAddresses.check(address, "ipv6");
  return true;
}

interface ResolvedAddress {
  address: string;
  family: number;
}

async function validateFetchTarget(
  url: URL,
  tool: string,
  allowPrivateNetwork: boolean,
): Promise<ResolvedAddress[]> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ToolError(`${tool}: only http and https URLs are supported (got "${url.protocol}")`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host.length === 0) throw new ToolError(`${tool}: the URL has no host`);
  if (!allowPrivateNetwork) {
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
      throw new ToolError(`${tool}: refusing to fetch local/private address "${host}"`);
    }
  }
  const literalFamily = net.isIP(host);
  if (literalFamily !== 0) {
    if (!allowPrivateNetwork && isBlockedAddress(host)) {
      throw new ToolError(`${tool}: refusing to fetch local/private address "${host}"`);
    }
    return [{ address: host, family: literalFamily }];
  }
  let addresses: ResolvedAddress[];
  try {
    addresses = await dnsLookup(host, { all: true, verbatim: true });
  } catch (err) {
    throw new ToolError(`${tool}: could not resolve host "${host}": ${errorMessage(err)}`);
  }
  if (addresses.length === 0) throw new ToolError(`${tool}: host "${host}" did not resolve to an address`);
  if (!allowPrivateNetwork) {
    for (const entry of addresses) {
      if (isBlockedAddress(entry.address)) {
        throw new ToolError(`${tool}: refusing to fetch local/private address "${host}" (${entry.address})`);
      }
    }
  }
  return addresses;
}

/**
 * Make one HTTP(S) GET request using a pre-validated address list as the
 * connection target (TLS SNI/HTTP Host still use the original URL). This
 * avoids re-resolving DNS inside the HTTP client and closes the DNS-rebinding
 * race between validation and the actual connection.
 */
function requestText(
  url: URL,
  addresses: readonly ResolvedAddress[],
  signal: AbortSignal,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const lookup =
      net.isIP(host) === 0
        ? ((
            _hostname: string,
            options: { all?: boolean } | number | undefined,
            callback: (...args: unknown[]) => void,
          ): void => {
            if (typeof options === "object" && options !== null && options.all === true) {
              callback(
                null,
                addresses.map((entry) => ({ address: entry.address, family: entry.family })),
              );
            } else {
              callback(null, addresses[0]?.address, addresses[0]?.family);
            }
          }) as unknown as net.LookupFunction
        : undefined;
    const lib = url.protocol === "https:" ? https : http;
    const options: http.RequestOptions & { lookup?: net.LookupFunction } = {
      method: "GET",
      headers: {
        "User-Agent": "sheyna-cli/" + USER_AGENT_VERSION,
        Accept: "text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.5",
      },
      signal,
      ...(lookup !== undefined ? { lookup } : {}),
    };
    let settled = false;
    const req = lib.request(url, options, (res) => {
      if (settled) {
        res.resume();
        return;
      }
      settled = true;
      const status = res.statusCode ?? 0;
      const headers = new Headers();
      for (const [name, value] of Object.entries(res.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const item of value) headers.append(name, item);
        } else {
          headers.set(name, value);
        }
      }
      let stream: Readable = res;
      const encoding = String(res.headers["content-encoding"] ?? "").toLowerCase();
      if (encoding === "gzip" || encoding === "x-gzip") stream = res.pipe(createGunzip());
      else if (encoding === "deflate") stream = res.pipe(createInflate());
      else if (encoding === "br") stream = res.pipe(createBrotliDecompress());
      if (encoding !== "") {
        headers.delete("content-encoding");
        headers.delete("content-length");
      }
      res.on("error", (err) => stream.destroy(err));
      const noBody = status === 204 || status === 205 || status === 304 || res.headers["content-length"] === "0";
      if (noBody) res.resume();
      const body = noBody ? null : (Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>);
      try {
        resolve(new Response(body, { status, statusText: res.statusMessage ?? "", headers }));
      } catch (err) {
        stream.destroy();
        reject(err);
      }
    });
    req.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    req.end();
  });
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 60_000;
const MAX_BODY_BYTES = 2_000_000;
const DEFAULT_MAX_CHARS = 20_000;
const MAX_MAX_CHARS = 100_000;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  copy: "©",
  reg: "®",
  trade: "™",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  bull: "•",
  middot: "·",
  times: "×",
  divide: "÷",
  laquo: "«",
  raquo: "»",
};

export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g, (match, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    return named ?? match;
  });
}

/** Convert HTML to compact readable text: scripts/styles/comments removed, blocks on their own lines. */
export function htmlToText(html: string): string {
  let text = html.replace(/<!--[\s\S]*?-->/g, " ");
  // Drop elements whose contents are not page text.
  text = text.replace(/<(script|style|noscript|template|svg|canvas|iframe)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
  text = text.replace(/<(script|style|noscript|template|svg|canvas|iframe)\b[^>]*\/>/gi, " ");
  text = text.replace(/<(script|style|noscript|template|svg|canvas|iframe)\b[^>]*>[\s\S]*$/gi, " ");
  text = text.replace(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/gi, (_m, title: string) => `\n${title}\n`);
  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<hr\b[^>]*\/?>/gi, "\n\n");
  text = text.replace(/<li\b[^>]*>/gi, "\n- ");
  text = text.replace(/<\/(li|p|div|h[1-6]|tr|blockquote|pre|section|article|header|footer|main|nav|ul|ol|table|dl|dt|dd|figure|figcaption|form|fieldset|address|aside)\s*>/gi, "\n");
  text = text.replace(/<(p|div|h[1-6]|tr|blockquote|pre|section|article|header|footer|main|nav|ul|ol|table|dl|dt|dd|figure|figcaption|form|fieldset|address|aside)\b[^>]*>/gi, "\n");
  text = text.replace(/<\/t[dh]\s*>/gi, "\t");
  // Any remaining tag: drop it. Generic tags like <span> just disappear.
  text = text.replace(/<[^>]*>/g, "");
  text = decodeHtmlEntities(text);
  text = text.replace(/\r\n?/g, "\n");
  // Collapse whitespace on each line; blank lines and leading/trailing blanks are dropped.
  const lines = text
    .split("\n")
    .map((line) =>
      line
        .replace(/[ \f\v]+/g, " ")
        .replace(/\t+/g, "\t")
        .replace(/^[ \t]+|[ \t]+$/g, ""),
    );
  const out: string[] = [];
  for (const line of lines) {
    if (line.length > 0) out.push(line);
  }
  return out.join("\n");
}

function isTextualContentType(contentType: string): boolean {
  const lower = contentType.toLowerCase();
  if (lower.length === 0) return true;
  if (lower.startsWith("text/")) return true;
  return /(json|xml|javascript|ecmascript|x-www-form-urlencoded|yaml|csv|markdown)/.test(lower);
}

function isHtmlContentType(contentType: string): boolean {
  return /text\/html|application\/xhtml\+xml/i.test(contentType);
}

function looksLikeHtml(body: string): boolean {
  return /^\s*(<!doctype\s+html|<html\b)/i.test(body);
}

function detectCharset(contentType: string): string {
  const match = /charset\s*=\s*"?([a-zA-Z0-9._-]+)"?/i.exec(contentType);
  return match?.[1] ?? "utf-8";
}

function fetchErrorDetail(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as Error & { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message.length > 0) return cause.message;
    if (cause !== null && typeof cause === "object" && "code" in cause) {
      const code = (cause as { code?: unknown }).code;
      if (typeof code === "string" && code.length > 0) return code;
    }
    return err.message;
  }
  return String(err);
}

async function readBodyCapped(res: Response): Promise<{ buf: Uint8Array; truncated: boolean }> {
  const reader = res.body?.getReader();
  if (reader === undefined) {
    const all = new Uint8Array(await res.arrayBuffer());
    if (all.length <= MAX_BODY_BYTES) return { buf: all, truncated: false };
    return { buf: all.subarray(0, MAX_BODY_BYTES), truncated: true };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value === undefined || value.length === 0) continue;
    if (total + value.length > MAX_BODY_BYTES) {
      const remaining = MAX_BODY_BYTES - total;
      if (remaining > 0) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
      }
      truncated = true;
      try {
        await reader.cancel();
      } catch {
        /* body already closed */
      }
      break;
    }
    chunks.push(value);
    total += value.length;
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buf.set(chunk, offset);
    offset += chunk.length;
  }
  return { buf, truncated };
}

async function fetchImpl(
  args: unknown,
  getSignal?: () => AbortSignal | undefined,
  allowPrivateNetwork = false,
) {
  const tool = "web.fetch";
  const o = asObject(args, tool);
  const rawUrl = getString(o, "url", tool);
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ToolError(`${tool}: invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ToolError(`${tool}: only http and https URLs are supported (got "${parsed.protocol}")`);
  }
  const format = o["format"];
  if (format !== undefined && format !== null && format !== "text" && format !== "raw") {
    throw new ToolError(`${tool}: "format" must be "text" or "raw" when provided`);
  }
  const maxChars = Math.min(getOptionalPositiveInt(o, "maxChars", tool) ?? DEFAULT_MAX_CHARS, MAX_MAX_CHARS);
  const timeoutMs = Math.min(getOptionalPositiveInt(o, "timeoutMs", tool) ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);

  const outerSignal = getSignal?.();
  if (outerSignal?.aborted) throw new ToolError(`${tool}: interrupted`);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onOuterAbort = () => controller.abort();
  outerSignal?.addEventListener("abort", onOuterAbort, { once: true });

  try {
    let res: Response;
    let current = parsed;
    try {
      for (let redirects = 0; ; redirects++) {
        const addresses = await validateFetchTarget(current, tool, allowPrivateNetwork);
        let response: Response;
        try {
          response = await requestText(current, addresses, controller.signal);
        } catch (err) {
          if (timedOut) throw new ToolError(`${tool}: timed out after ${timeoutMs} ms fetching ${rawUrl}`);
          if (outerSignal?.aborted) throw new ToolError(`${tool}: interrupted`);
          throw new ToolError(`${tool}: request failed for ${rawUrl}: ${fetchErrorDetail(err)}`);
        }
        const isRedirect = [301, 302, 303, 307, 308].includes(response.status);
        const location = isRedirect ? response.headers.get("location") : null;
        if (!isRedirect || location === null) {
          res = response;
          break;
        }
        try {
          await response.body?.cancel();
        } catch {
          /* ignore */
        }
        if (redirects >= MAX_REDIRECTS) throw new ToolError(`${tool}: too many redirects fetching ${rawUrl}`);
        try {
          current = new URL(location, current);
        } catch {
          throw new ToolError(`${tool}: invalid redirect URL from ${current.toString()}`);
        }
        if (current.protocol !== "http:" && current.protocol !== "https:") {
          throw new ToolError(`${tool}: redirect to unsupported protocol "${current.protocol}"`);
        }
      }
    } catch (err) {
      if (err instanceof ToolError) throw err;
      throw new ToolError(`${tool}: request failed for ${rawUrl}: ${fetchErrorDetail(err)}`);
    }

    const contentType = res.headers.get("content-type") ?? "";
    if (!isTextualContentType(contentType)) {
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
      throw new ToolError(`${tool}: unsupported content type "${contentType}"; only text responses are returned`);
    }

    let raw: { buf: Uint8Array; truncated: boolean };
    try {
      raw = await readBodyCapped(res);
    } catch (err) {
      if (timedOut) throw new ToolError(`${tool}: timed out after ${timeoutMs} ms fetching ${rawUrl}`);
      if (outerSignal?.aborted) throw new ToolError(`${tool}: interrupted`);
      throw new ToolError(`${tool}: response body failed for ${rawUrl}: ${fetchErrorDetail(err)}`);
    }

    if (raw.buf.includes(0)) {
      throw new ToolError(`${tool}: response looks binary (contains NUL bytes); only text responses are returned`);
    }

    let decoded: string;
    try {
      decoded = new TextDecoder(detectCharset(contentType)).decode(raw.buf);
    } catch {
      decoded = new TextDecoder("utf-8").decode(raw.buf);
    }

    let text = decoded;
    const html = isHtmlContentType(contentType) || looksLikeHtml(decoded);
    if (format !== "raw" && html) text = htmlToText(decoded);
    const cutByChars = text.length > maxChars;
    if (cutByChars) text = text.slice(0, maxChars);
    const truncated = raw.truncated || cutByChars;

    return {
      status: res.status,
      url: res.url || current.toString(),
      contentType,
      text,
      truncated,
      bytes: raw.buf.length,
    };
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener("abort", onOuterAbort);
  }
}

export function createWebNamespace(opts: {
  /** Signal for the current turn, so an interrupt cancels an in-flight fetch. */
  getSignal?: () => AbortSignal | undefined;
  /** Test/local-development opt-in; when false, local/private targets are refused. */
  allowPrivateNetwork?: boolean;
} = {}): ToolNamespace {
  const allowPrivateNetwork =
    opts.allowPrivateNetwork === true ||
    (opts.allowPrivateNetwork === undefined && process.env["SHEYNA_ALLOW_LOCAL_FETCH"] === "1");
  const tools: ToolSpec[] = [
    {
      name: "fetch",
      description:
        "Fetch an http(s) URL with GET and return its text. HTML is converted to readable text unless format is \"raw\" (then the body is returned unchanged). Returns status, final url, contentType, text, bytes and truncated. Non-2xx responses are returned as data, not thrown. Bodies are capped at 2 MB and text at maxChars (default 20000, max 100000); default timeout 15000 ms (max 60000). Only textual content types are returned; binary responses throw. Loopback, private and link-local addresses are refused.",
      signature:
        "function fetch(args: { url: string; format?: \"text\" | \"raw\"; maxChars?: number; timeoutMs?: number }): Promise<{ status: number; url: string; contentType: string; text: string; truncated: boolean; bytes: number }>;",
      run: (args) => fetchImpl(args, opts.getSignal, allowPrivateNetwork),
    },
  ];
  return { name: "web", tools };
}
