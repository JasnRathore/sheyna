import http from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeTurn {
  /** Raw assistant reply text (may contain ```exec blocks). */
  text?: string;
  /** Native tool calls the assistant requests instead of (or alongside) text. */
  toolCalls?: Array<{ id?: string; name: string; arguments: string | Record<string, unknown>; chunkSize?: number }>;
  /** Split text into deltas of this many characters (default: one delta). */
  textChunkSize?: number;
  /** Reasoning text streamed before the answer as reasoning_content; clients must ignore it. */
  thinking?: string;
  /** "end_turn" / "stop", "max_tokens" / "length", "refusal" / "content_filter", or a raw finish_reason. */
  stopReason?: string;
  model?: string;
  /** Token usage for this reply. Defaults to a small synthetic usage object. */
  usage?: Record<string, unknown>;
  /** Leave the usage chunk out of the stream. */
  omitUsage?: boolean;
  /** Return an HTTP error instead of streaming. */
  httpError?: { status: number; body?: unknown; headers?: Record<string, string> };
  /** Emit an error SSE payload before closing the stream. */
  streamError?: { type?: string; message: string };
  /** Delay between SSE events, in milliseconds. */
  delayMs?: number;
  /** Raw SSE body to send instead of the generated stream. */
  rawSse?: string;
}

export interface FakeChatOptions {
  /** API keys the fake accepts (default: any key, or keyless local access). */
  apiKeys?: string[];
  models?: Array<Record<string, unknown>>;
  /** Require an API key even when apiKeys is empty. */
  requireKey?: boolean;
}

export interface FakeRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  // Request JSON is deliberately untyped test data.
  body: any;
}

export interface FakeChat {
  /** Base URL to pass as SHEYNA_BASE_URL (no /v1 suffix needed). */
  url: string;
  requests: FakeRequest[];
  /** Requests to the chat completions endpoint, in order. */
  completions(): FakeRequest[];
  close(): Promise<void>;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const DEFAULT_MODELS: Array<Record<string, unknown>> = [
  { id: "fake-large", name: "Large Model", context_length: 200_000 },
  { id: "fake-small", name: "Small Model", context_length: 200_000 },
  { id: "fake-medium", name: "Medium Model", context_length: 200_000 },
];

function normalizeModels(models: Array<Record<string, unknown>> | undefined): Array<Record<string, unknown>> {
  const source = models ?? DEFAULT_MODELS;
  return source.map((raw) => {
    const id = typeof raw["id"] === "string" ? raw["id"] : "";
    const name = typeof raw["name"] === "string" ? raw["name"] : typeof raw["display_name"] === "string" ? raw["display_name"] : id;
    const ctx = typeof raw["context_length"] === "number" ? raw["context_length"] : undefined;
    return { id, name, object: "model", owned_by: "fake", ...(ctx !== undefined ? { context_length: ctx } : {}) };
  });
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part !== null && typeof part === "object") {
          const p = part as Record<string, unknown>;
          return p["type"] === "text" && typeof p["text"] === "string" ? p["text"] : "";
        }
        return "";
      })
      .join("");
  }
  return "";
}

function lastUserText(body: unknown): string {
  if (body === null || typeof body !== "object") return "";
  const messages = (body as Record<string, unknown>)["messages"];
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m !== null && typeof m === "object" && (m as Record<string, unknown>)["role"] === "user") {
      return contentToText((m as Record<string, unknown>)["content"]);
    }
  }
  return "";
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function bearerToken(headers: http.IncomingHttpHeaders): string {
  const raw = headers["authorization"];
  const value = Array.isArray(raw) ? raw.join(" ") : (raw ?? "");
  const match = /^Bearer\s+(.+)$/i.exec(value);
  if (match?.[1] !== undefined) return match[1].trim();
  const alt = headers["api-subscription-key"];
  return Array.isArray(alt) ? (alt[0] ?? "") : (alt ?? "");
}

/**
 * A tiny local stand-in for an OpenAI-compatible chat completions API: model
 * listing plus streamed chat completions scripted turn by turn. It speaks the
 * same shapes the client relies on, so the CLI can be tested end-to-end
 * without a real API key or network access.
 */
export async function startFakeChat(script: FakeTurn[], options: FakeChatOptions = {}): Promise<FakeChat> {
  const acceptedKeys = new Set(options.apiKeys ?? []);
  const requireKey = options.requireKey === true;
  const models = normalizeModels(options.models);
  const requests: FakeRequest[] = [];
  let turn = 0;

  const unauthorized = (res: http.ServerResponse): void => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        error: { message: "Invalid API key", type: "authentication_error", code: "invalid_api_key_error" },
      }),
    );
  };

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: unknown = raw;
    try {
      body = raw.length > 0 ? JSON.parse(raw) : null;
    } catch {
      /* keep raw text */
    }
    const method = req.method ?? "";
    const url = req.url ?? "";
    const recorded = body !== null && typeof body === "object" && !Array.isArray(body)
      ? { ...(body as Record<string, unknown>), prompt: lastUserText(body) }
      : body;
    requests.push({ method, url, headers: req.headers, body: recorded });

    if (method === "GET" && /(^|\/)models$/.test(url)) {
      if (acceptedKeys.size > 0 && !acceptedKeys.has(bearerToken(req.headers))) {
        unauthorized(res);
        return;
      }
      if (requireKey && acceptedKeys.size === 0 && bearerToken(req.headers).length === 0) {
        unauthorized(res);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: models }));
      return;
    }

    if (method === "POST" && /(^|\/)chat\/completions$/.test(url)) {
      if (acceptedKeys.size > 0 && !acceptedKeys.has(bearerToken(req.headers))) {
        unauthorized(res);
        return;
      }
      if (requireKey && acceptedKeys.size === 0 && bearerToken(req.headers).length === 0) {
        unauthorized(res);
        return;
      }
      const step = script[turn++];
      if (!step) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "fake script exhausted", type: "api_error" } }));
        return;
      }
      if (step.httpError) {
        res.writeHead(step.httpError.status, {
          "content-type": "application/json",
          ...(step.httpError.headers ?? {}),
        });
        res.end(
          typeof step.httpError.body === "string"
            ? step.httpError.body
            : JSON.stringify(step.httpError.body ?? { error: { message: `HTTP ${step.httpError.status}`, type: "api_error" } }),
        );
        return;
      }
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.on("error", () => {});

      if (step.rawSse !== undefined) {
        res.end(step.rawSse);
        return;
      }

      const delay = step.delayMs ?? 0;
      const send = async (payload: Record<string, unknown>): Promise<void> => {
        if (res.destroyed || res.writableEnded) return;
        try {
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        } catch {
          return;
        }
        if (delay > 0) await sleep(delay);
      };

      const requestedModel =
        body !== null && typeof body === "object" ? (body as Record<string, unknown>)["model"] : undefined;
      const model = step.model ?? (typeof requestedModel === "string" ? requestedModel : "fake-large");
      const base = { id: `chatcmpl-fake-${turn}`, object: "chat.completion.chunk", created: 1, model };

      if (step.streamError) {
        await send({ error: { type: step.streamError.type ?? "api_error", message: step.streamError.message } });
        res.end();
        return;
      }

      await send({ ...base, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });

      if (step.thinking !== undefined && step.thinking.length > 0) {
        await send({ ...base, choices: [{ index: 0, delta: { reasoning_content: step.thinking }, finish_reason: null }] });
      }

      if (step.text !== undefined && step.text.length > 0) {
        const size = step.textChunkSize ?? step.text.length;
        for (let offset = 0; offset < step.text.length; offset += size) {
          await send({
            ...base,
            choices: [{ index: 0, delta: { content: step.text.slice(offset, offset + size) }, finish_reason: null }],
          });
        }
      }

      if (step.toolCalls !== undefined && step.toolCalls.length > 0) {
        for (let i = 0; i < step.toolCalls.length; i++) {
          const call = step.toolCalls[i]!;
          const args = typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments);
          const id = call.id ?? "call_fake_" + turn + "_" + i;
          await send({
            ...base,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [{ index: i, id, type: "function", function: { name: call.name, arguments: "" } }],
                },
                finish_reason: null,
              },
            ],
          });
          const size = call.chunkSize ?? Math.max(1, Math.ceil(args.length / 4));
          for (let offset = 0; offset < args.length; offset += size) {
            await send({
              ...base,
              choices: [
                {
                  index: 0,
                  delta: { tool_calls: [{ index: i, function: { arguments: args.slice(offset, offset + size) } }] },
                  finish_reason: null,
                },
              ],
            });
          }
        }
      }

      const rawFinish = step.stopReason ?? (step.toolCalls !== undefined && step.toolCalls.length > 0 ? "tool_calls" : "end_turn");
      const finish =
        rawFinish === "end_turn"
          ? "stop"
          : rawFinish === "max_tokens"
            ? "length"
            : rawFinish === "refusal"
              ? "content_filter"
              : rawFinish;
      await send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] });

      if (step.omitUsage !== true) {
        const promptTokens =
          step.usage !== undefined && typeof step.usage["prompt_tokens"] === "number"
            ? step.usage["prompt_tokens"]
            : estimateTokens(JSON.stringify(body ?? {}));
        const completionTokens =
          step.usage !== undefined && typeof step.usage["completion_tokens"] === "number"
            ? step.usage["completion_tokens"]
            : estimateTokens(step.text ?? "");
        const usage: Record<string, unknown> = {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens:
            typeof step.usage?.["total_tokens"] === "number" ? step.usage["total_tokens"] : promptTokens + completionTokens,
        };
        if (step.usage !== undefined) {
          if (step.usage["prompt_tokens_details"] !== undefined) usage["prompt_tokens_details"] = step.usage["prompt_tokens_details"];
          if (step.usage["completion_tokens_details"] !== undefined) {
            usage["completion_tokens_details"] = step.usage["completion_tokens_details"];
          }
        }
        await send({ ...base, choices: [], usage });
      }
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found", type: "not_found_error" } }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    completions() {
      return requests.filter((r) => r.method === "POST" && /(^|\/)chat\/completions$/.test(r.url));
    },
    close() {
      return new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    },
  };
}

/** Concatenated system-message text of a recorded chat completion request. */
export function systemText(req: FakeRequest): string {
  const messages = req.body?.messages;
  if (!Array.isArray(messages)) return "";
  return messages
    .filter((m) => m !== null && typeof m === "object" && (m as Record<string, unknown>)["role"] === "system")
    .map((m) => {
      const content = (m as Record<string, unknown>)["content"];
      return typeof content === "string" ? content : "";
    })
    .join("\n");
}
