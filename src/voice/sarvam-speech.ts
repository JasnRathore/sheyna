/**
 * Sarvam speech, translation and text-to-speech client (backend only).
 *
 * Chat already lives in src/openai-compat.ts on https://api.sarvam.ai/v2.
 * These endpoints live on https://api.sarvam.ai and authenticate with the
 * `api-subscription-key` header, reusing the active key of the Sarvam provider
 * profile. Shapes verified 25 Dec 2026; see docs/SARVAM.md.
 */
import type { StoredConfig } from "../config.js";
import { isHermeticTest } from "../env.js";
import { defaultWebFetch } from "../node-fetch.js";
import { activeKeyValue, type ProviderProfile } from "../providers.js";
import type { Lang } from "./types.js";
import { isLang } from "./types.js";

export const SARVAM_API_ORIGIN = "https://api.sarvam.ai";
export const SARVAM_STT_MODEL = "saaras:v4";
export const SARVAM_TRANSLATE_MODEL = "mayura:v1";
export const SARVAM_TTS_MODEL = "bulbul:v3";
export const SARVAM_STT_MAX_SECONDS = 30;
export const SARVAM_TRANSLATE_MAX_CHARS = 1000;
export const SARVAM_TTS_MAX_CHARS = 2500;
export const SARVAM_STT_MAX_KEYTERMS = 50;
export const SARVAM_KEYTERM_MAX_CHARS = 64;

/** Languages accepted by bulbul:v3 text to speech (the 11 documented codes). */
export const SARVAM_TTS_LANGS = [
  "bn-IN",
  "en-IN",
  "gu-IN",
  "hi-IN",
  "kn-IN",
  "ml-IN",
  "mr-IN",
  "od-IN",
  "pa-IN",
  "ta-IN",
  "te-IN",
] as const;

/** Speakers accepted by bulbul:v3 (case-sensitive). */
export const SARVAM_TTS_SPEAKERS = [
  "shubh",
  "aditya",
  "ritu",
  "priya",
  "neha",
  "rahul",
  "pooja",
  "rohan",
  "simran",
  "kavya",
  "amit",
  "dev",
  "ishita",
  "shreya",
  "ratan",
  "varun",
  "manan",
  "sumit",
  "roopa",
  "kabir",
  "aayan",
  "ashutosh",
  "advait",
  "anand",
  "tanya",
  "tarun",
  "sunny",
  "mani",
  "gokul",
  "vijay",
  "shruti",
  "suhani",
  "mohit",
  "kavitha",
  "rehan",
  "soham",
  "rupali",
] as const;

export type SarvamTtsSpeaker = (typeof SARVAM_TTS_SPEAKERS)[number];

export type SarvamSpeechErrorKind = "config" | "invalid" | "too_long" | "http" | "network" | "protocol" | "aborted";

export class SarvamSpeechError extends Error {
  readonly kind: SarvamSpeechErrorKind;
  readonly status?: number;
  readonly code?: string;

  constructor(kind: SarvamSpeechErrorKind, message: string, extra: { status?: number; code?: string; cause?: unknown } = {}) {
    super(message, extra.cause !== undefined ? { cause: extra.cause } : undefined);
    this.name = "SarvamSpeechError";
    this.kind = kind;
    if (extra.status !== undefined) this.status = extra.status;
    if (extra.code !== undefined) this.code = extra.code;
  }
}

/**
 * The Sarvam API key for speech calls: SARVAM_API_KEY when outside hermetic
 * tests, else the active key of the Sarvam provider profile (preferring the
 * saved default model's provider, then a profile named `sarvam`, then the
 * first Sarvam profile). Empty when none is configured.
 */
export function resolveSarvamKey(env: NodeJS.ProcessEnv = process.env, stored: StoredConfig | null = null): string {
  if (!isHermeticTest(env)) {
    const envKey = env.SARVAM_API_KEY?.trim() ?? "";
    if (envKey.length > 0) return envKey;
  }
  const profiles = stored?.providers ?? {};
  const preferredName = stored?.defaultModel?.provider;
  const preferred: ProviderProfile | undefined = preferredName !== undefined ? profiles[preferredName] : undefined;
  const candidates: ProviderProfile[] = Object.values(profiles);
  const profile =
    preferred?.kind === "sarvam"
      ? preferred
      : candidates.find((p) => p.kind === "sarvam" && p.name.toLowerCase() === "sarvam") ?? candidates.find((p) => p.kind === "sarvam");
  return profile !== undefined ? activeKeyValue(profile) : "";
}

export interface SarvamSpeechOptions {
  /** Sarvam API key. Empty string is allowed; calls then fail with kind "config". */
  apiKey: string;
  /** Override https://api.sarvam.ai (tests). */
  origin?: string;
  /** Injectable fetch. Defaults to the runtime fetch / node fetch. */
  fetch?: typeof fetch;
  /** Per-request timeout. Default 30 s. */
  timeoutMs?: number;
}

export interface TranscribeOptions {
  /** Spoken language, or "unknown" to let Sarvam detect it. Default "unknown". */
  lang?: Lang | "unknown";
  /** Clip length in seconds. Clips longer than the REST limit (30 s) are rejected. */
  durationSeconds?: number;
  /** Audio MIME type, e.g. "audio/webm". Default "audio/wav". */
  mime?: string;
  filename?: string;
  /** Domain terms to bias recognition (repo glossary). Up to 50, 64 chars each. */
  keyterms?: readonly string[];
  signal?: AbortSignal;
}

export interface Transcription {
  transcript: string;
  languageCode: string | null;
  languageProbability?: number | null;
}

export interface TranslateOptions {
  from: Lang;
  to: Lang;
  mode?: "formal" | "modern-colloquial" | "classic-colloquial" | "code-mixed";
  signal?: AbortSignal;
}

export interface Translation {
  text: string;
  sourceLanguageCode: string;
}

export interface SpeakOptions {
  lang: Lang;
  /** bulbul:v3 speaker name. Default "shubh". */
  speaker?: SarvamTtsSpeaker;
  signal?: AbortSignal;
}

export interface Speech {
  audio: Uint8Array;
  mime: "audio/wav";
}

const MIME_EXTENSIONS: Record<string, string> = {
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/opus": "opus",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/m4a": "m4a",
  "audio/x-m4a": "m4a",
  "audio/flac": "flac",
  "audio/aac": "aac",
};

function filenameFor(mime: string): string {
  const base = mime.split(";")[0]!.trim().toLowerCase();
  return `audio.${MIME_EXTENSIONS[base] ?? "wav"}`;
}

/** Trim and de-duplicate glossary terms for the keyterms multipart field. */
export function normalizeKeyterms(terms: readonly string[] | undefined): string[] {
  if (terms === undefined) return [];
  const out: string[] = [];
  for (const raw of terms) {
    const term = raw.trim().slice(0, SARVAM_KEYTERM_MAX_CHARS);
    if (term.length === 0 || out.includes(term)) continue;
    out.push(term);
    if (out.length >= SARVAM_STT_MAX_KEYTERMS) break;
  }
  return out;
}

function errorDetail(value: unknown): { message?: string; code?: string } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const err = (value as Record<string, unknown>)["error"];
  if (err === null || typeof err !== "object" || Array.isArray(err)) return {};
  const o = err as Record<string, unknown>;
  const message = typeof o["message"] === "string" && o["message"].trim().length > 0 ? o["message"].trim() : undefined;
  const code = typeof o["code"] === "string" && o["code"].trim().length > 0 ? o["code"].trim() : undefined;
  return { ...(message !== undefined ? { message } : {}), ...(code !== undefined ? { code } : {}) };
}

export class SarvamSpeechClient {
  private readonly apiKey: string;
  private readonly origin: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: SarvamSpeechOptions) {
    this.apiKey = opts.apiKey.trim();
    this.origin = (opts.origin ?? SARVAM_API_ORIGIN).replace(/\/+$/, "");
    this.fetchFn = opts.fetch ?? defaultWebFetch();
    this.timeoutMs = opts.timeoutMs !== undefined && opts.timeoutMs > 0 ? opts.timeoutMs : 30_000;
  }

  /** Whether a key is configured (calls still validate it against the server). */
  get configured(): boolean {
    return this.apiKey.length > 0;
  }

  /**
   * POST /speech-to-text with saaras:v4 in codemix mode.
   * Enforces the documented 30-second REST limit; longer clips are rejected, never truncated.
   */
  async transcribe(audio: Uint8Array, opts: TranscribeOptions = {}): Promise<Transcription> {
    if (audio.byteLength === 0) throw new SarvamSpeechError("invalid", "No audio was received. Hold the button and speak, then try again.");
    if (opts.durationSeconds !== undefined) {
      if (!Number.isFinite(opts.durationSeconds) || opts.durationSeconds <= 0) {
        throw new SarvamSpeechError("invalid", "The recording length is not valid.");
      }
      if (opts.durationSeconds > SARVAM_STT_MAX_SECONDS) {
        throw new SarvamSpeechError(
          "too_long",
          `The recording is ${Math.round(opts.durationSeconds)} seconds long. Sarvam transcribes up to ${SARVAM_STT_MAX_SECONDS} seconds at a time; keep the clip under ${SARVAM_STT_MAX_SECONDS} seconds.`,
        );
      }
    }
    const lang = opts.lang ?? "unknown";
    if (lang !== "unknown" && !isLang(lang)) throw new SarvamSpeechError("invalid", `Unsupported speech language: ${String(lang)}`);
    const mime = (opts.mime ?? "audio/wav").split(";")[0]!.trim().toLowerCase() || "audio/wav";
    const filename = opts.filename?.trim() || filenameFor(mime);
    const keyterms = normalizeKeyterms(opts.keyterms);
    const bytes = new Uint8Array(audio.byteLength);
    bytes.set(audio);

    const form = new FormData();
    form.append("file", new Blob([bytes], { type: mime }), filename);
    form.append("model", SARVAM_STT_MODEL);
    form.append("mode", "codemix");
    form.append("language_code", lang);
    if (keyterms.length > 0) form.append("keyterms", JSON.stringify(keyterms));

    const json = await this.requestJson("/speech-to-text", {
      method: "POST",
      body: form,
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    });
    const transcript = json["transcript"];
    if (typeof transcript !== "string") throw new SarvamSpeechError("protocol", "Sarvam returned no transcript.");
    const languageCode = typeof json["language_code"] === "string" ? json["language_code"] : null;
    const probability = json["language_probability"];
    return {
      transcript,
      languageCode,
      ...(typeof probability === "number" ? { languageProbability: probability } : {}),
    };
  }

  /** POST /translate with mayura:v1 (short text, up to 1000 characters). */
  async translate(text: string, opts: TranslateOptions): Promise<Translation> {
    const input = text.trim();
    if (input.length === 0) throw new SarvamSpeechError("invalid", "There is no text to translate.");
    if (input.length > SARVAM_TRANSLATE_MAX_CHARS) {
      throw new SarvamSpeechError(
        "too_long",
        `Text is ${input.length} characters; Sarvam translation takes up to ${SARVAM_TRANSLATE_MAX_CHARS} characters per request.`,
      );
    }
    if (!isLang(opts.from)) throw new SarvamSpeechError("invalid", `Unsupported source language: ${String(opts.from)}`);
    if (!isLang(opts.to)) throw new SarvamSpeechError("invalid", `Unsupported target language: ${String(opts.to)}`);
    const json = await this.requestJson("/translate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        input,
        source_language_code: opts.from,
        target_language_code: opts.to,
        model: SARVAM_TRANSLATE_MODEL,
        mode: opts.mode ?? "formal",
        numerals_format: "international",
      }),
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    });
    const translated = json["translated_text"];
    if (typeof translated !== "string") throw new SarvamSpeechError("protocol", "Sarvam returned no translation.");
    const source = typeof json["source_language_code"] === "string" ? json["source_language_code"] : opts.from;
    return { text: translated, sourceLanguageCode: source };
  }

  /** POST /text-to-speech with bulbul:v3, returning decoded WAV audio. */
  async speak(text: string, opts: SpeakOptions): Promise<Speech> {
    const input = text.trim();
    if (input.length === 0) throw new SarvamSpeechError("invalid", "There is no text to speak.");
    if (input.length > SARVAM_TTS_MAX_CHARS) {
      throw new SarvamSpeechError(
        "too_long",
        `Text is ${input.length} characters; Sarvam speech takes up to ${SARVAM_TTS_MAX_CHARS} characters per request.`,
      );
    }
    if (!isLang(opts.lang)) throw new SarvamSpeechError("invalid", `Unsupported speech language: ${String(opts.lang)}`);
    if (!(SARVAM_TTS_LANGS as readonly string[]).includes(opts.lang)) {
      throw new SarvamSpeechError("invalid", `Sarvam text to speech does not support ${opts.lang}.`);
    }
    const speaker = opts.speaker ?? "shubh";
    if (!(SARVAM_TTS_SPEAKERS as readonly string[]).includes(speaker)) {
      throw new SarvamSpeechError("invalid", `Sarvam bulbul:v3 has no speaker named ${String(speaker)}.`);
    }
    const json = await this.requestJson("/text-to-speech", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text: input,
        language_code: opts.lang,
        model: SARVAM_TTS_MODEL,
        speaker,
        output_audio_codec: "wav",
      }),
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    });
    const audios = json["audios"];
    if (!Array.isArray(audios) || typeof audios[0] !== "string" || audios[0].length === 0) {
      throw new SarvamSpeechError("protocol", "Sarvam returned no audio.");
    }
    const audio = new Uint8Array(Buffer.from(audios[0], "base64"));
    if (audio.byteLength === 0) throw new SarvamSpeechError("protocol", "Sarvam returned empty audio.");
    return { audio, mime: "audio/wav" };
  }

  private async requestJson(path: string, init: RequestInit): Promise<Record<string, unknown>> {
    if (this.apiKey.length === 0) {
      throw new SarvamSpeechError("config", "No Sarvam API key. Add one in Settings (Providers) or set SARVAM_API_KEY.");
    }
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal: AbortSignal = init.signal != null ? AbortSignal.any([init.signal, timeout]) : timeout;
    const headers = new Headers(init.headers);
    headers.set("api-subscription-key", this.apiKey);
    let res: Response;
    try {
      res = await this.fetchFn(`${this.origin}${path}`, { ...init, headers, signal });
    } catch (err) {
      if (timeout.aborted || init.signal?.aborted === true) {
        throw new SarvamSpeechError(
          "aborted",
          init.signal?.aborted === true ? "Sarvam request was cancelled." : "Sarvam request timed out.",
          { cause: err },
        );
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new SarvamSpeechError("network", `Could not reach Sarvam: ${message}`, { cause: err });
    }
    let raw = "";
    try {
      raw = await res.text();
    } catch (err) {
      if (timeout.aborted || init.signal?.aborted === true) {
        throw new SarvamSpeechError("aborted", "Sarvam request was cancelled.", { cause: err });
      }
    }
    let parsed: unknown;
    try {
      parsed = raw.length > 0 ? JSON.parse(raw) : undefined;
    } catch {
      parsed = undefined;
    }
    if (!res.ok) {
      const detail = errorDetail(parsed);
      const reason = detail.message ?? (raw.trim().slice(0, 200) || res.statusText || "request failed");
      throw new SarvamSpeechError("http", `Sarvam (${res.status}): ${reason}`, {
        status: res.status,
        ...(detail.code !== undefined ? { code: detail.code } : {}),
      });
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new SarvamSpeechError("protocol", "Sarvam returned an unexpected response.");
    }
    return parsed as Record<string, unknown>;
  }
}

export function createSarvamSpeech(opts: SarvamSpeechOptions): SarvamSpeechClient {
  return new SarvamSpeechClient(opts);
}
