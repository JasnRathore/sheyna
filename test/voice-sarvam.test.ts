import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { StoredConfig } from "../src/config.js";
import { SARVAM_BASE_URL, type ProviderProfile } from "../src/providers.js";
import {
  createSarvamSpeech,
  normalizeKeyterms,
  resolveSarvamKey,
  SarvamSpeechError,
  SARVAM_STT_MAX_SECONDS,
  SARVAM_TRANSLATE_MAX_CHARS,
  SARVAM_TTS_MAX_CHARS,
  type SarvamSpeechErrorKind,
} from "../src/voice/sarvam-speech.js";

function sarvamProfile(overrides: Partial<ProviderProfile> = {}): ProviderProfile {
  return { name: "sarvam", kind: "sarvam", baseUrl: SARVAM_BASE_URL, ...overrides };
}

function storedWith(profiles: Record<string, ProviderProfile>, defaultModel?: { provider: string; model: string }): StoredConfig {
  return { providers: profiles, ...(defaultModel !== undefined ? { defaultModel } : {}) };
}

type Captured = { url: string; init: RequestInit; headers: Headers };
function fakeFetch(respond: (c: Captured) => Response | Promise<Response>): { fetch: typeof fetch; calls: Captured[] } {
  const calls: Captured[] = [];
  const fn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init.headers);
    const captured = { url, init, headers };
    calls.push(captured);
    return respond(captured);
  }) as typeof fetch;
  return { fetch: fn, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

async function rejectsWithKind(promise: Promise<unknown>, kind: SarvamSpeechErrorKind): Promise<SarvamSpeechError> {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof SarvamSpeechError, `expected SarvamSpeechError, got ${String(err)}`);
    assert.equal(err.kind, kind, `expected kind ${kind}, got ${err.kind} (${err.message})`);
    return err;
  }
  assert.fail(`expected rejection with kind ${kind}`);
}

describe("resolveSarvamKey", () => {
  it("prefers SARVAM_API_KEY outside hermetic tests", () => {
    const stored = storedWith({ sarvam: sarvamProfile({ apiKey: "sk_profile" }) });
    assert.equal(resolveSarvamKey({ SARVAM_API_KEY: "sk_env" }, stored), "sk_env");
    // Hermetic runs ignore environment keys.
    assert.equal(resolveSarvamKey({ SHEYNA_TEST: "1", SARVAM_API_KEY: "sk_env" }, stored), "sk_profile");
  });

  it("uses the active key of the Sarvam profile, following defaultModel first", () => {
    const sarvam = sarvamProfile({
      keys: [
        { id: "one", apiKey: "sk_one" },
        { id: "two", apiKey: "sk_two" },
      ],
      activeKeyId: "two",
    });
    const other = sarvamProfile({ name: "sarvam-work", keys: [{ id: "w", apiKey: "sk_work" }], activeKeyId: "w" });
    assert.equal(resolveSarvamKey({}, storedWith({ sarvam, "sarvam-work": other })), "sk_two");
    assert.equal(
      resolveSarvamKey({}, storedWith({ sarvam, "sarvam-work": other }, { provider: "sarvam-work", model: "sarvam-105b" })),
      "sk_work",
    );
  });

  it("returns empty when no Sarvam key exists", () => {
    assert.equal(resolveSarvamKey({}, null), "");
    const openai: ProviderProfile = { name: "openai", kind: "openai-compatible", baseUrl: "https://api.openai.com/v1", apiKey: "sk_x" };
    assert.equal(resolveSarvamKey({}, storedWith({ openai })), "");
  });
});

describe("normalizeKeyterms", () => {
  it("trims, de-duplicates, truncates and caps at 50 terms", () => {
    const terms = ["  userService.ts  ", "userService.ts", "", "x".repeat(80), ...Array.from({ length: 60 }, (_, i) => `term${i}`)];
    const out = normalizeKeyterms(terms);
    assert.equal(out.length, 50);
    assert.equal(out[0], "userService.ts");
    assert.equal(out[1]!.length, 64);
    assert.ok(!out.includes(""));
  });
});

describe("SarvamSpeechClient.transcribe", () => {
  it("sends saaras:v4 codemix multipart with the key header and keyterms", async () => {
    const { fetch, calls } = fakeFetch(() => jsonResponse({ request_id: "r1", transcript: "user service chi file बदल", language_code: "mr-IN" }));
    const client = createSarvamSpeech({ apiKey: "sk_test", fetch });
    const audio = new Uint8Array([1, 2, 3, 4]);
    const result = await client.transcribe(audio, {
      lang: "mr-IN",
      durationSeconds: 12,
      mime: "audio/webm;codecs=opus",
      keyterms: ["userService.ts", "login"],
    });
    assert.deepEqual(result, { transcript: "user service chi file बदल", languageCode: "mr-IN" });
    assert.equal(calls.length, 1);
    const call = calls[0]!;
    assert.equal(call.url, "https://api.sarvam.ai/speech-to-text");
    assert.equal(call.init.method, "POST");
    assert.equal(call.headers.get("api-subscription-key"), "sk_test");
    assert.equal(call.headers.get("authorization"), null);
    assert.ok(call.init.body instanceof FormData);
    const form = call.init.body;
    assert.equal(form.get("model"), "saaras:v4");
    assert.equal(form.get("mode"), "codemix");
    assert.equal(form.get("language_code"), "mr-IN");
    assert.equal(form.get("keyterms"), JSON.stringify(["userService.ts", "login"]));
    const file = form.get("file");
    assert.ok(file instanceof Blob, "file is a Blob");
    assert.equal((file as File).name, "audio.webm");
    assert.equal(file.type, "audio/webm"); // codec parameter is stripped
    assert.equal(file.size, 4);
  });

  it("defaults to auto language detection and omits keyterms when empty", async () => {
    const { fetch, calls } = fakeFetch(() => jsonResponse({ transcript: "hello", language_code: "en-IN", language_probability: 0.9 }));
    const client = createSarvamSpeech({ apiKey: "sk_test", fetch });
    const result = await client.transcribe(new Uint8Array([9]), { keyterms: ["  "] });
    assert.equal(result.languageCode, "en-IN");
    assert.equal(result.languageProbability, 0.9);
    const form = calls[0]!.init.body as FormData;
    assert.equal(form.get("language_code"), "unknown");
    assert.equal(form.get("keyterms"), null);
    assert.equal((form.get("file") as File).name, "audio.wav");
  });

  it("rejects clips longer than the 30 second REST limit without calling Sarvam", async () => {
    const { fetch, calls } = fakeFetch(() => jsonResponse({ transcript: "never" }));
    const client = createSarvamSpeech({ apiKey: "sk_test", fetch });
    const err = await rejectsWithKind(client.transcribe(new Uint8Array([1]), { durationSeconds: 31 }), "too_long");
    assert.match(err.message, /30 seconds/);
    assert.equal(calls.length, 0);
    // Exactly 30 s is allowed.
    const ok = fakeFetch(() => jsonResponse({ transcript: "ok", language_code: "hi-IN" }));
    const okClient = createSarvamSpeech({ apiKey: "sk_test", fetch: ok.fetch });
    assert.equal((await okClient.transcribe(new Uint8Array([1]), { durationSeconds: SARVAM_STT_MAX_SECONDS })).transcript, "ok");
  });

  it("rejects empty audio and bad options", async () => {
    const { fetch, calls } = fakeFetch(() => jsonResponse({}));
    const client = createSarvamSpeech({ apiKey: "sk_test", fetch });
    await rejectsWithKind(client.transcribe(new Uint8Array()), "invalid");
    await rejectsWithKind(client.transcribe(new Uint8Array([1]), { durationSeconds: 0 }), "invalid");
    await rejectsWithKind(client.transcribe(new Uint8Array([1]), { lang: "fr-FR" as never }), "invalid");
    assert.equal(calls.length, 0);
  });

  it("maps HTTP errors with Sarvam's message and code", async () => {
    const { fetch } = fakeFetch(() =>
      jsonResponse({ error: { request_id: "r", message: "Invalid audio file", code: "invalid_request_error" } }, 400),
    );
    const client = createSarvamSpeech({ apiKey: "sk_test", fetch });
    const err = await rejectsWithKind(client.transcribe(new Uint8Array([1])), "http");
    assert.equal(err.status, 400);
    assert.equal(err.code, "invalid_request_error");
    assert.match(err.message, /Sarvam \(400\): Invalid audio file/);
  });

  it("reports a missing key without calling the network and maps network failures", async () => {
    const { fetch, calls } = fakeFetch(() => jsonResponse({}));
    const noKey = createSarvamSpeech({ apiKey: "", fetch });
    const configErr = await rejectsWithKind(noKey.transcribe(new Uint8Array([1])), "config");
    assert.match(configErr.message, /No Sarvam API key/);
    assert.equal(calls.length, 0);

    const offline = createSarvamSpeech({
      apiKey: "sk_test",
      fetch: (async () => {
        throw new TypeError("fetch failed");
      }) as typeof fetch,
    });
    const netErr = await rejectsWithKind(offline.transcribe(new Uint8Array([1])), "network");
    assert.match(netErr.message, /Could not reach Sarvam: fetch failed/);
  });

  it("rejects a response without a transcript", async () => {
    const { fetch } = fakeFetch(() => jsonResponse({ request_id: "r1" }));
    const client = createSarvamSpeech({ apiKey: "sk_test", fetch });
    await rejectsWithKind(client.transcribe(new Uint8Array([1])), "protocol");
  });
});

describe("SarvamSpeechClient.translate", () => {
  it("posts a short text to /translate with mayura:v1", async () => {
    const { fetch, calls } = fakeFetch(() => jsonResponse({ translated_text: "Change the login check", source_language_code: "mr-IN" }));
    const client = createSarvamSpeech({ apiKey: "sk_test", fetch });
    const out = await client.translate("login check बदल", { from: "mr-IN", to: "en-IN" });
    assert.deepEqual(out, { text: "Change the login check", sourceLanguageCode: "mr-IN" });
    const call = calls[0]!;
    assert.equal(call.url, "https://api.sarvam.ai/translate");
    assert.equal(call.headers.get("api-subscription-key"), "sk_test");
    assert.equal(call.headers.get("content-type"), "application/json");
    assert.deepEqual(JSON.parse(String(call.init.body)), {
      input: "login check बदल",
      source_language_code: "mr-IN",
      target_language_code: "en-IN",
      model: "mayura:v1",
      mode: "formal",
      numerals_format: "international",
    });
  });

  it("rejects text over the mayura:v1 limit before calling Sarvam", async () => {
    const { fetch, calls } = fakeFetch(() => jsonResponse({ translated_text: "x" }));
    const client = createSarvamSpeech({ apiKey: "sk_test", fetch });
    await rejectsWithKind(client.translate("a".repeat(SARVAM_TRANSLATE_MAX_CHARS + 1), { from: "hi-IN", to: "en-IN" }), "too_long");
    await rejectsWithKind(client.translate("   ", { from: "hi-IN", to: "en-IN" }), "invalid");
    assert.equal(calls.length, 0);
  });
});

describe("SarvamSpeechClient.speak", () => {
  it("posts bulbul:v3 text to /text-to-speech and decodes the base64 WAV", async () => {
    const wav = Buffer.from([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4]);
    const { fetch, calls } = fakeFetch(() => jsonResponse({ request_id: "r", audios: [wav.toString("base64")] }));
    const client = createSarvamSpeech({ apiKey: "sk_test", fetch });
    const speech = await client.speak("  फाइल बदल गई।  ", { lang: "hi-IN" });
    assert.deepEqual([...speech.audio], [...wav]);
    assert.equal(speech.mime, "audio/wav");
    const call = calls[0]!;
    assert.equal(call.url, "https://api.sarvam.ai/text-to-speech");
    assert.equal(call.headers.get("api-subscription-key"), "sk_test");
    assert.deepEqual(JSON.parse(String(call.init.body)), {
      text: "फाइल बदल गई।",
      language_code: "hi-IN",
      model: "bulbul:v3",
      speaker: "shubh",
      output_audio_codec: "wav",
    });
  });

  it("supports Marathi and a named speaker", async () => {
    const { fetch, calls } = fakeFetch(() => jsonResponse({ audios: [Buffer.from([1]).toString("base64")] }));
    const client = createSarvamSpeech({ apiKey: "sk_test", fetch });
    await client.speak("फाइल बदलली.", { lang: "mr-IN", speaker: "priya" });
    const body = JSON.parse(String(calls[0]!.init.body));
    assert.equal(body.language_code, "mr-IN");
    assert.equal(body.speaker, "priya");
  });

  it("validates length, emptiness, language and speaker", async () => {
    const { fetch, calls } = fakeFetch(() => jsonResponse({ audios: [] }));
    const client = createSarvamSpeech({ apiKey: "sk_test", fetch });
    await rejectsWithKind(client.speak("", { lang: "hi-IN" }), "invalid");
    await rejectsWithKind(client.speak("a".repeat(SARVAM_TTS_MAX_CHARS + 1), { lang: "hi-IN" }), "too_long");
    await rejectsWithKind(client.speak("x", { lang: "fr-FR" as never }), "invalid");
    await rejectsWithKind(client.speak("x", { lang: "hi-IN", speaker: "nobody" as never }), "invalid");
    assert.equal(calls.length, 0);
  });

  it("rejects a response without audio", async () => {
    const { fetch } = fakeFetch(() => jsonResponse({ audios: [] }));
    const client = createSarvamSpeech({ apiKey: "sk_test", fetch });
    await rejectsWithKind(client.speak("नमस्ते", { lang: "hi-IN" }), "protocol");
  });
});
