# Sarvam API notes

Checked 25 December 2026 against the official docs (`https://docs.sarvam.ai/llms.txt` and the API reference pages). Do not change these shapes without re-checking the docs.

All endpoints below authenticate with the header `api-subscription-key: <key>` on host `https://api.sarvam.ai`. Chat stays on the existing `https://api.sarvam.ai/v2` base with the existing headers.

## Speech to text — `POST /speech-to-text`

Source: <https://docs.sarvam.ai/api-reference/speech-to-text/transcribe.md>

- `Content-Type: multipart/form-data`
- `file` (required): audio file. Supported formats: WAV, MP3, AAC, AIFF, OGG, OPUS, FLAC, MP4/M4A, AMR, WMA, WebM, PCM. Best at 16 kHz.
- `model`: `saaras:v4` (default, recommended). Supports modes `transcribe`, `translate`, `verbatim`, `translit`, `codemix`.
- `mode`: we use `codemix` — English words stay in English, Indic words in native script.
- `language_code`: BCP-47 (`hi-IN`, `mr-IN`, `en-IN`, ...) or `unknown` for auto-detect.
- `keyterms`: optional list of up to 50 domain terms, each up to 64 chars, sent as a JSON-encoded array in one multipart field. Only with `saaras:v4`. Good place for repo glossary terms.
- **Length limit: up to 30 seconds per request on the REST endpoint.** Longer audio needs the Batch API. The recorder caps at 30 s and the backend rejects anything longer.
- Response 200: `{ request_id, transcript, language_code, language_probability?, words?/segments?/timestamps? }`.
- Errors: 400, 402, 403, 429, 500, 503 with `{ error: { request_id, message, code } }`.

## Translate — `POST /translate`

Source: <https://docs.sarvam.ai/api-reference/text/translate-text.md>

- `Content-Type: application/json`
- `input` (required): text. Max **1000 chars for `mayura:v1`**, 2000 for `sarvam-translate:v1`.
- `source_language_code`, `target_language_code`: `hi-IN`, `mr-IN`, `en-IN`, ... (`auto` allowed with `mayura:v1`).
- `model`: `mayura:v1` (12 languages, supports modes, output scripts) or `sarvam-translate:v1` (22 languages, `formal` only, no transliteration).
- `mode`: `formal` (default), `modern-colloquial`, `classic-colloquial`, `code-mixed` — only `mayura:v1` supports anything other than `formal`.
- `numerals_format`: `international` (default) or `native`.
- Response 200: `{ request_id, translated_text, source_language_code }`.
- Errors 400, 402, 403, 422, 429, 500 with `{ error: { request_id, message, code } }`.

Our choice: `mayura:v1`, mode `formal`, `numerals_format: "international"`, only for short texts (<= 1000 chars). Speech translation (`saaras:v4` with `mode=translate`) is an alternative for going straight from audio to English; we keep the transcript in the student's language for the editable step and translate text afterwards.

## Text to speech — `POST /text-to-speech`

Source: <https://docs.sarvam.ai/api-reference/text-to-speech/convert.md>

- `Content-Type: application/json`
- `text` (required): 1–2500 characters. Code-mixed text supported; Indic words in native script give best quality.
- `language_code` (required): 11 codes — `bn-IN`, `en-IN`, `gu-IN`, `hi-IN`, `kn-IN`, `ml-IN`, **`mr-IN`**, `od-IN`, `pa-IN`, `ta-IN`, `te-IN`. **Hindi and Marathi are both supported.**
- `model`: `bulbul:v3` (API default; 37 named speakers, default `shubh`) or `bulbul:v4-flash` (200+ persona IDs). We use `bulbul:v3` with speaker `shubh` (or a verified v3 speaker).
- Other optional params: `pace` 0.5–2.0, `pitch` -0.5–0.5, `loudness` 0.1–2.5, `speech_sample_rate` (default 22050), `temperature` 0.01–1.0, `output_audio_codec` (default `wav`), `enable_preprocessing` (default false).
- Response 200: `{ request_id, audios: string[] }` — each entry is base64 audio in the requested codec (WAV by default).
- Errors: 400 (e.g. speaker mismatch), 402, 403, 422, 429, 500.

## Chat — `https://api.sarvam.ai/v2` (already integrated)

- `sarvam-105b` is the default Sarvam model in `src/providers.ts`, with reasoning efforts `low/medium/high`; reasoning arrives in `reasoning_content` and is already handled by `src/openai-compat.ts`.
- Existing requests send the key as both `Authorization: Bearer` and `api-subscription-key`, plus `x-session-affinity`.
- Structured output / JSON-schema parameters were not verified here; the Intent module uses a forced-tool / strict-JSON path unless the docs confirm native JSON schema support.

## Provider smoke

Run 25 December 2026 with the local saved Sarvam key (never committed). The speech round-trip was verified through `src/voice/sarvam-speech.ts`:

| Check | Result |
| -- | -- |
| Hindi TTS `bulbul:v3` (`shubh`) → WAV (82,834 bytes) → STT `saaras:v4` codemix `hi-IN` | `"नमस्ते, यह एक छोटा परीक्षण है।"` (exact round-trip) |
| Marathi TTS `bulbul:v3` → WAV (101,650 bytes) → STT `saaras:v4` codemix `mr-IN` | `"नमस्कार, ही एक छोटी चाचणी आहे."` (exact round-trip) |
| Translation `mayura:v1` `mr-IN` → `en-IN`: `"login ची फाइल बदल"` | `"Change the login file"` |

This confirms `bulbul:v3` supports both Hindi and Marathi, and the REST STT limit was respected with the clip duration passed from the WAV size.

Five real tasks on `sarvam-105b` through the existing `exec` code tool passed 5/5 in 15.0 s total; the per-task table is in `docs/BENCHMARK.md` under "Provider smoke". No keys or recordings are stored in the repository.
