import { isHermeticTest, isLoopbackUrl } from "./env.js";
import { buildModelCatalog, normalizeBaseUrl, presetFor, type ModelInfo, type ProviderKind } from "./providers.js";

/**
 * OpenAI-compatible Chat Completions client.
 *
 * One client speaks to any endpoint that implements `POST {baseUrl}/chat/completions`
 * and `GET {baseUrl}/models`: Sarvam AI (`https://api.sarvam.ai/v2`), OpenAI,
 * OpenRouter, Ollama, LM Studio and other compatible servers. Conversation
 * state is kept by sheyna and sent as a full `messages` array on every request.
 */

export type ApiErrorKind =
  | "auth"
  | "rate_limit"
  | "model_unavailable"
  | "http"
  | "network"
  | "stream"
  | "protocol"
  | "aborted";

export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly status?: number;
  readonly code?: string;
  readonly detail?: string;
  /** Server-requested wait before retrying (from a `Retry-After` header), in milliseconds. */
  readonly retryAfterMs?: number;

  constructor(
    kind: ApiErrorKind,
    message: string,
    extra: { status?: number; code?: string; detail?: string; retryAfterMs?: number; cause?: unknown } = {},
  ) {
    super(message, extra.cause !== undefined ? { cause: extra.cause } : undefined);
    this.name = "ApiError";
    this.kind = kind;
    if (extra.status !== undefined) this.status = extra.status;
    if (extra.code !== undefined) this.code = extra.code;
    if (extra.detail !== undefined) this.detail = extra.detail;
    if (extra.retryAfterMs !== undefined) this.retryAfterMs = extra.retryAfterMs;
  }
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  reasoningTokens?: number;
  cachedPromptTokens?: number;
}

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface CompletionResult {
  text: string;
  /** Function/tool calls requested by the model, accumulated from stream deltas. */
  toolCalls?: ToolCall[];
  /** Normalised finish reason: "end_turn", "max_tokens", "refusal", or the provider's raw value. */
  stopReason: string | null;
  model: string | null;
  usage: TokenUsage | null;
  /** True when the stream was cancelled early because `shouldStop` asked for it. */
  stoppedEarly: boolean;
}

export type ChatContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ChatContentPart[] | null;
  /** Assistant tool calls, when the model requested native tools. */
  tool_calls?: ToolCall[];
  /** Tool result message: which call this answers. */
  tool_call_id?: string;
  /** Optional tool/function name for tool result messages. */
  name?: string;
}

export interface StreamParams {
  messages: ChatMessage[];
  model: string;
  maxTokens?: number;
  /** Native Chat Completions tool definitions. */
  tools?: ToolDefinition[];
  /** Sent as `reasoning_effort` when set. */
  reasoningEffort?: string;
  /** Stable per-conversation id; sent as `x-session-affinity` to Sarvam. */
  sessionId?: string;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
  /** Polled after each streamed event; returning true cancels the stream and resolves with the text so far. */
  shouldStop?: () => boolean;
  onModel?: (model: string) => void;
  onUsage?: (usage: TokenUsage) => void;
  /** Called once the first stream chunk arrives. */
  onMessageStart?: () => void;
  /** Every raw SSE data payload before it is interpreted. Errors it throws are ignored. */
  onRawEvent?: (eventName: string, data: string) => void;
}

export interface ChatClientOptions {
  baseUrl: string;
  apiKey?: string;
  kind?: ProviderKind;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

function parseRetryAfter(value: string | null): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const at = Date.parse(trimmed);
  if (!Number.isNaN(at)) return Math.max(0, at - Date.now());
  return undefined;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
}

function parseErrorBody(raw: string): { message: string; code?: string; type?: string } {
  const text = raw.trim();
  if (text.length === 0) return { message: "" };
  try {
    const json: unknown = JSON.parse(text);
    if (typeof json === "string") return { message: json };
    if (json !== null && typeof json === "object") {
      const root = json as Record<string, unknown>;
      const err = root["error"] ?? root;
      if (typeof err === "string") return { message: err, code: err };
      if (err !== null && typeof err === "object") {
        const e = err as Record<string, unknown>;
        const message =
          typeof e["message"] === "string"
            ? e["message"]
            : typeof root["detail"] === "string"
              ? root["detail"]
              : typeof root["message"] === "string"
                ? root["message"]
                : text;
        const code =
          typeof e["code"] === "string"
            ? e["code"]
            : typeof root["code"] === "string"
              ? root["code"]
              : typeof root["detail"] === "string"
                ? root["detail"]
                : undefined;
        const type = typeof e["type"] === "string" ? e["type"] : typeof root["type"] === "string" ? root["type"] : undefined;
        return {
          message: message.slice(0, 500),
          ...(code !== undefined ? { code } : {}),
          ...(type !== undefined ? { type } : {}),
        };
      }
      if (typeof root["detail"] === "string") return { message: root["detail"].slice(0, 500) };
    }
  } catch {
    /* not JSON */
  }
  return { message: text.slice(0, 300) };
}

function normalizeStopReason(raw: string): string {
  switch (raw) {
    case "stop":
      return "end_turn";
    case "length":
      return "max_tokens";
    case "content_filter":
      return "refusal";
    default:
      return raw;
  }
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Parse an OpenAI-style `usage` object, accepting the common field variants. */
export function parseUsage(raw: unknown): TokenUsage | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const u = raw as Record<string, unknown>;
  const prompt = num(u["prompt_tokens"]) ?? num(u["input_tokens"]);
  const completion = num(u["completion_tokens"]) ?? num(u["output_tokens"]);
  if (prompt === undefined && completion === undefined) return null;
  const promptTokens = prompt ?? 0;
  const completionTokens = completion ?? 0;
  const totalTokens = num(u["total_tokens"]) ?? promptTokens + completionTokens;
  const completionDetails =
    u["completion_tokens_details"] !== null && typeof u["completion_tokens_details"] === "object"
      ? (u["completion_tokens_details"] as Record<string, unknown>)
      : null;
  const promptDetails =
    u["prompt_tokens_details"] !== null && typeof u["prompt_tokens_details"] === "object"
      ? (u["prompt_tokens_details"] as Record<string, unknown>)
      : null;
  const reasoningTokens = num(completionDetails?.["reasoning_tokens"]) ?? num(u["reasoning_tokens"]);
  const cachedPromptTokens = num(promptDetails?.["cached_tokens"]) ?? num(u["cached_tokens"]);
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(cachedPromptTokens !== undefined ? { cachedPromptTokens } : {}),
  };
}

interface ToolCallSlot {
  id: string;
  name: string;
  arguments: string;
}

function mergeToolCallDelta(slots: Map<number, ToolCallSlot>, raw: unknown, fallbackIndex: number): void {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return;
  const item = raw as Record<string, unknown>;
  const index = typeof item["index"] === "number" && Number.isFinite(item["index"]) ? item["index"] : fallbackIndex;
  const slot = slots.get(index) ?? { id: "", name: "", arguments: "" };
  if (typeof item["id"] === "string" && item["id"].length > 0) slot.id = item["id"];
  const fn = item["function"] !== null && typeof item["function"] === "object" ? (item["function"] as Record<string, unknown>) : null;
  if (fn !== null) {
    if (typeof fn["name"] === "string" && fn["name"].length > 0) slot.name += fn["name"];
    if (typeof fn["arguments"] === "string" && fn["arguments"].length > 0) slot.arguments += fn["arguments"];
  }
  slots.set(index, slot);
}

function finishToolCalls(slots: Map<number, ToolCallSlot>): ToolCall[] {
  return [...slots.entries()]
    .sort((a, b) => a[0] - b[0])
    .filter(([, slot]) => slot.name.length > 0)
    .map(([index, slot]) => ({
      id: slot.id.length > 0 ? slot.id : "call_" + index,
      type: "function" as const,
      function: { name: slot.name, arguments: slot.arguments },
    }));
}

/** Convert a raw chat-completion response (non-streaming) into a CompletionResult. */
function parseCompletionJson(json: unknown): {
  text: string;
  toolCalls: ToolCall[];
  stopReason: string | null;
  model: string | null;
  usage: TokenUsage | null;
} {
  if (json === null || typeof json !== "object" || Array.isArray(json)) {
    throw new ApiError("protocol", "The provider returned an unexpected response body.");
  }
  const root = json as Record<string, unknown>;
  const choices = Array.isArray(root["choices"]) ? root["choices"] : [];
  const first = choices[0] !== null && typeof choices[0] === "object" ? (choices[0] as Record<string, unknown>) : null;
  const message = first !== null && first["message"] !== null && typeof first["message"] === "object" ? (first["message"] as Record<string, unknown>) : null;
  const text = contentText(message?.["content"]);
  const slots = new Map<number, ToolCallSlot>();
  if (message !== null && Array.isArray(message["tool_calls"])) {
    for (let i = 0; i < message["tool_calls"].length; i++) mergeToolCallDelta(slots, message["tool_calls"][i], i);
  }
  const finish = typeof first?.["finish_reason"] === "string" ? normalizeStopReason(first["finish_reason"]) : null;
  const model = typeof root["model"] === "string" ? root["model"] : null;
  return { text, toolCalls: finishToolCalls(slots), stopReason: finish, model, usage: parseUsage(root["usage"]) };
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    let out = "";
    for (const part of content) {
      if (typeof part === "string") out += part;
      else if (part !== null && typeof part === "object") {
        const text = (part as Record<string, unknown>)["text"];
        if (typeof text === "string") out += text;
      }
    }
    return out;
  }
  return "";
}

export class ChatClient {
  readonly baseUrl: string;
  readonly kind: ProviderKind;
  readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: ChatClientOptions) {
    this.baseUrl = normalizeBaseUrl(opts.baseUrl);
    this.kind = opts.kind ?? "openai-compatible";
    this.apiKey = opts.apiKey?.trim() ?? "";
    if (isHermeticTest(opts.env) && !isLoopbackUrl(this.baseUrl)) {
      throw new ApiError(
        "network",
        `Refusing to contact ${this.baseUrl} while SHEYNA_TEST/NODE_ENV=test is set. Set SHEYNA_ALLOW_LIVE=1 to override.`,
      );
    }
    this.fetchImpl = opts.fetch ?? fetch;
  }

  private headers(json: boolean, extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = { accept: json ? "application/json" : "*/*" };
    if (this.apiKey.length > 0) {
      headers["authorization"] = "Bearer " + this.apiKey;
      if (this.kind === "sarvam") headers["api-subscription-key"] = this.apiKey;
    }
    if (json) headers["content-type"] = "application/json";
    return { ...headers, ...extra };
  }

  private async doFetch(path: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    try {
      return await this.fetchImpl(`${this.baseUrl}${path}`, init);
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) {
        throw new ApiError("aborted", "Interrupted.", { cause: err });
      }
      throw new ApiError("network", `Could not reach ${this.baseUrl}: ${errorMessage(err)}`, { cause: err });
    }
  }

  private async throwForResponse(res: Response, what: string): Promise<never> {
    const raw = await res.text().catch(() => "");
    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    const looksHtml = contentType.includes("text/html") || /^\s*<(!doctype|html)/i.test(raw);
    const parsed = looksHtml ? { message: "HTML response" } : parseErrorBody(raw);
    const suffix = parsed.message.length > 0 ? `: ${parsed.message}` : "";
    const detail = raw.slice(0, 500);
    const codeLower = `${parsed.code ?? ""} ${parsed.type ?? ""} ${parsed.message}`.toLowerCase();

    if (
      res.status === 404 &&
      (codeLower.includes("model") || codeLower.includes("not_found") || codeLower.includes("not found"))
    ) {
      throw new ApiError("model_unavailable", parsed.message.length > 0 ? parsed.message : `${what} failed: model not found (HTTP 404).`, {
        status: 404,
        ...(parsed.code !== undefined ? { code: parsed.code } : {}),
        detail,
      });
    }
    if (res.status === 401 || res.status === 403) {
      throw new ApiError("auth", `${what} was rejected by ${this.baseUrl} (HTTP ${res.status}${suffix}).`, {
        status: res.status,
        ...(parsed.code !== undefined ? { code: parsed.code } : {}),
        detail,
      });
    }
    const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));
    if (res.status === 429) {
      throw new ApiError("rate_limit", `Rate limit reached at ${this.baseUrl} (HTTP 429${suffix}).`, {
        status: 429,
        detail,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      });
    }
    throw new ApiError("http", `${what} failed (HTTP ${res.status}${suffix}).`, {
      status: res.status,
      ...(parsed.code !== undefined ? { code: parsed.code } : {}),
      detail,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    });
  }

  /** List models from `GET {baseUrl}/models`, enriched with built-in metadata. */
  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const res = await this.doFetch(
      "/models",
      {
        method: "GET",
        headers: this.headers(true),
        ...(signal ? { signal } : {}),
      },
      signal,
    );
    if (!res.ok) await this.throwForResponse(res, "Listing models");
    const json: unknown = await res.json().catch(() => null);
    const raw = json !== null && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, unknown>)["data"] : json;
    const items = Array.isArray(raw) ? raw : [];
    const fetched: Array<{ id: string; name?: string; contextWindow?: number }> = [];
    for (const item of items) {
      if (item === null || typeof item !== "object") continue;
      const o = item as Record<string, unknown>;
      const id = typeof o["id"] === "string" ? o["id"] : "";
      if (id.length === 0) continue;
      // Sarvam returns decision/embedding models in the same list; only chat models can run completions.
      if (typeof o["type"] === "string" && o["type"] !== "chat") continue;
      const name =
        typeof o["display_name"] === "string"
          ? o["display_name"]
          : typeof o["name"] === "string"
            ? o["name"]
            : undefined;
      const contextWindow = num(o["context_length"]) ?? num(o["context_window"]);
      fetched.push({ id, ...(name !== undefined ? { name } : {}), ...(contextWindow !== undefined ? { contextWindow } : {}) });
    }
    return buildModelCatalog(this.kind, fetched);
  }

  /** Send one chat completion request over the full local message history and stream the reply. */
  async streamCompletion(params: StreamParams): Promise<CompletionResult> {
    const body: Record<string, unknown> = {
      model: params.model,
      messages: params.messages,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (params.maxTokens !== undefined) body["max_tokens"] = params.maxTokens;
    if (params.reasoningEffort !== undefined && params.reasoningEffort.length > 0) {
      body["reasoning_effort"] = params.reasoningEffort;
    }
    if (params.tools !== undefined && params.tools.length > 0) {
      body["tools"] = params.tools;
      body["tool_choice"] = "auto";
    }

    const { signal } = params;
    const extra: Record<string, string> = { accept: "text/event-stream", "cache-control": "no-cache" };
    if (this.kind === "sarvam" && params.sessionId !== undefined && params.sessionId.length > 0) {
      extra["x-session-affinity"] = params.sessionId;
    }
    const res = await this.doFetch(
      "/chat/completions",
      {
        method: "POST",
        headers: this.headers(true, extra),
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      },
      signal,
    );
    if (!res.ok) await this.throwForResponse(res, "Sending the message");

    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.includes("application/json")) {
      // Some compatible servers answer with one JSON object even when stream was requested.
      const json: unknown = await res.json().catch(() => null);
      const parsed = parseCompletionJson(json);
      if (parsed.text.length > 0) params.onTextDelta?.(parsed.text);
      if (parsed.model !== null) params.onModel?.(parsed.model);
      if (parsed.usage !== null) params.onUsage?.(parsed.usage);
      return { ...parsed, stoppedEarly: false };
    }
    if (contentType.includes("text/html")) {
      const raw = await res.text().catch(() => "");
      throw new ApiError("protocol", `The provider returned HTML instead of a chat completion stream.`, { detail: raw.slice(0, 500) });
    }

    const reader = res.body?.getReader();
    if (reader === undefined) throw new ApiError("protocol", "The provider returned an empty response body.");

    let text = "";
    let stopReason: string | null = null;
    let modelName: string | null = null;
    let usage: TokenUsage | null = null;
    let streamError: ApiError | null = null;
    let stoppedEarly = false;
    let sawFirstChunk = false;
    const toolCallSlots = new Map<number, ToolCallSlot>();

    const markStarted = (): void => {
      if (sawFirstChunk) return;
      sawFirstChunk = true;
      params.onMessageStart?.();
    };

    const handleEvent = (data: string): void => {
      if (data === "[DONE]") return;
      let payload: unknown;
      try {
        payload = JSON.parse(data);
      } catch {
        return;
      }
      if (payload === null || typeof payload !== "object") return;
      const obj = payload as Record<string, unknown>;
      const errObj = obj["error"];
      if (errObj !== undefined && errObj !== null && !Array.isArray(obj["choices"])) {
        const message =
          typeof errObj === "string"
            ? errObj
            : typeof (errObj as Record<string, unknown>)["message"] === "string"
              ? String((errObj as Record<string, unknown>)["message"])
              : "The provider reported an error while generating the reply.";
        const type =
          typeof (errObj as Record<string, unknown>)["type"] === "string" ? String((errObj as Record<string, unknown>)["type"]) : "";
        const code =
          typeof (errObj as Record<string, unknown>)["code"] === "string" ? String((errObj as Record<string, unknown>)["code"]) : type;
        streamError = new ApiError(
          /rate.?limit|too many requests|quota/i.test(message) || /rate.?limit/i.test(type) ? "rate_limit" : "stream",
          message,
          code.length > 0 ? { code } : {},
        );
        return;
      }
      markStarted();
      if (typeof obj["model"] === "string" && obj["model"].length > 0) {
        modelName = obj["model"];
        params.onModel?.(obj["model"]);
      }
      const u = parseUsage(obj["usage"]);
      if (u !== null) {
        usage = u;
        params.onUsage?.(u);
      }
      const choices = Array.isArray(obj["choices"]) ? obj["choices"] : [];
      const choice = choices[0] !== null && typeof choices[0] === "object" ? (choices[0] as Record<string, unknown>) : null;
      if (choice === null) return;
      const delta = choice["delta"] !== null && typeof choice["delta"] === "object" ? (choice["delta"] as Record<string, unknown>) : null;
      const message = choice["message"] !== null && typeof choice["message"] === "object" ? (choice["message"] as Record<string, unknown>) : null;
      const piece = contentText(delta !== null ? delta["content"] : message?.["content"]);
      if (piece.length > 0) {
        text += piece;
        params.onTextDelta?.(piece);
      }
      const rawToolCalls = delta !== null ? delta["tool_calls"] : message?.["tool_calls"];
      if (Array.isArray(rawToolCalls)) {
        for (let i = 0; i < rawToolCalls.length; i++) mergeToolCallDelta(toolCallSlots, rawToolCalls[i], i);
      }
      const finish = choice["finish_reason"];
      if (typeof finish === "string" && finish.length > 0) stopReason = normalizeStopReason(finish);
    };

    const decoder = new TextDecoder();
    let buffer = "";
    let eventName = "";
    let dataLines: string[] = [];

    const dispatch = (): void => {
      const name = eventName;
      const data = dataLines.join("\n");
      eventName = "";
      dataLines = [];
      if (data.length === 0) return;
      try {
        params.onRawEvent?.(name, data);
      } catch {
        /* observers must never break the stream */
      }
      handleEvent(data);
      if (!stoppedEarly) {
        let stop = false;
        try {
          stop = params.shouldStop?.() === true;
        } catch {
          stop = false;
        }
        if (stop) stoppedEarly = true;
      }
    };

    const processLine = (rawLine: string): void => {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line.length === 0) {
        dispatch();
        return;
      }
      if (line.startsWith(":")) return;
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
        return;
      }
      if (line.startsWith("data:")) {
        const data = line.slice(5);
        dataLines.push(data.startsWith(" ") ? data.slice(1) : data);
      }
    };

    try {
      while (streamError === null && !stoppedEarly) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value !== undefined) buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while (streamError === null && !stoppedEarly && (nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          processLine(line);
        }
      }
      if (stoppedEarly || streamError !== null) {
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
      } else {
        buffer += decoder.decode();
        if (buffer.length > 0) processLine(buffer);
        if (!stoppedEarly) dispatch();
      }
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) throw new ApiError("aborted", "Interrupted.", { cause: err });
      if (err instanceof ApiError) throw err;
      throw new ApiError("network", `Lost the connection to ${this.baseUrl} while streaming: ${errorMessage(err)}`, { cause: err });
    } finally {
      try {
        reader.releaseLock();
      } catch {
        /* already released */
      }
    }

    if (signal?.aborted) throw new ApiError("aborted", "Interrupted.");
    if (streamError !== null) throw streamError;
    return { text, toolCalls: finishToolCalls(toolCallSlots), stopReason, model: modelName, usage, stoppedEarly };
  }
}

export function noProviderMessage(configFile: string): string {
  const sarvam = presetFor("sarvam");
  return `No model provider is configured.

sheyna talks to any OpenAI-compatible chat completions API. Sarvam AI is built in.

  Sarvam:   set SARVAM_API_KEY (get one at ${sarvam.keyUrl}) and run sheyna again
  Other:    set SHEYNA_BASE_URL and SHEYNA_API_KEY (optional for local servers)

Or run sheyna in an interactive terminal and follow the setup prompt, which
saves the key to ${configFile}. You can also add one later with /provider add.`;
}

export function describeApiError(err: unknown, opts: { models?: readonly ModelInfo[] } = {}): string {
  if (err instanceof ApiError) {
    switch (err.kind) {
      case "aborted":
        return "Interrupted.";
      case "auth":
        return `${err.message}\nThe API key was rejected or is missing. Update it with /provider set-key <name>, add a provider with /provider add, or set SARVAM_API_KEY / SHEYNA_API_KEY.`;
      case "rate_limit": {
        const reset = err.retryAfterMs !== undefined ? formatReset(new Date(Date.now() + err.retryAfterMs).toISOString()) : "";
        return reset.length > 0 ? `Rate limit reached. Try again around ${reset}.` : "Rate limit reached.";
      }
      case "model_unavailable": {
        const list = opts.models && opts.models.length > 0 ? `\nAvailable models: ${opts.models.map((m) => m.id).join(", ")}` : "";
        return `That model is not available from this provider.${list}${err.message ? `\n(${err.message})` : ""}`;
      }
      default:
        return err.message;
    }
  }
  if (err instanceof Error) return err.message;
  return String(err);
}

function formatReset(iso: string | null): string {
  if (iso === null) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return date.toDateString() === new Date().toDateString()
    ? time
    : `${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${time}`;
}
