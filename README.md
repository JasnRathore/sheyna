# sheyna

A small TypeScript coding agent for OpenAI-compatible chat completions APIs, with first-class support for Sarvam AI. Instead of handing the model a dozen native tools, it gets one native tool, `exec`, through Chat Completions function calling, and writes short JavaScript programs that call typed host tools (`tools.fs.*`, `tools.shell.run`, `tools.git.*`, `tools.diagnostics.run`, `tools.web.fetch`, `tools.ask.user`, `tools.agent.run`) in a sandbox. Only what a script passes to `text()` comes back into the model's context.

Inspired by [Why Agents Are Soon Only Going to Have 1 Tool](https://www.philschmid.de/code-mode) (Phil Schmid, Nov 2026).

sheyna keeps the conversation history locally and sends the full message list to `POST {baseUrl}/chat/completions` on every request. It works with Sarvam AI (`https://api.sarvam.ai/v2`), OpenAI, OpenRouter, Ollama, LM Studio and any other endpoint that speaks the OpenAI Chat Completions protocol.

## Features

- One `exec` tool with typed TypeScript declarations for the file system, shell, git, diagnostics, web fetch, user questions and sub-agents.
- Streaming replies with live prose, exec previews and tool traces.
- Local message history, resumable sessions, context estimates, `/compact` summaries, `/rewind`, `/undo` and `/redo`.
- Permission modes (`plan`, `ask`, `edit`, `auto`) and allow/ask/deny rules.
- Text and image attachments. Text files are inlined as `<attached_file>` blocks. Images are sent as `image_url` data URLs to vision-capable models.
- Named provider profiles with one or more API keys each, stored in `~/.sheyna/config.json`; no active provider, just a selected model.
- Sarvam AI model catalogue built in: context windows, vision support, reasoning levels and default token budgets.
- Desktop app (Tauri + React) with sessions, approvals, changes review, settings and provider management.
- Self-updater, `sheyna doctor` diagnostics and a background session daemon for `--tui`.

## Voice input and spoken replies

Voice input lives in the composer. Pick **Auto** / हिन्दी / मराठी / English, hold the mic button to talk (up to 30 s), and edit the transcript before sending. **Auto** detects the language per message with Sarvam's `language_code` detection. Speech is transcribed with `saaras:v4` in codemix mode, repo terms are resolved to their canonical names (ambiguous terms show chips), and the request goes through the normal agent loop, permission mode and approval cards.

Assistant replies can be read aloud with Sarvam `bulbul:v3`. Spoken replies are **off by default**: turn on the speaker button in the composer to save `voice.tts: true` in `~/.sheyna/config.json`. Only completed replies from the active live session are read; replayed history is never spoken, code blocks and Markdown syntax are stripped, text is capped at 2500 characters, and playback can be stopped or replayed per reply. Hinglish replies use the Hindi voice.

Reply language requests such as `reply in English`, `explain in English`, `Hinglish में बताओ` or `marathi madhe sanga` are remembered for the conversation for both typed and spoken messages.

Sarvam speech and TTS reuse the active key of your Sarvam provider profile (or `SARVAM_API_KEY`), sent as `api-subscription-key`.

Docs: [`docs/SURVEY.md`](docs/SURVEY.md) (codebase map), [`docs/SARVAM.md`](docs/SARVAM.md) (verified API shapes, limits and smoke results), [`docs/DEMO.md`](docs/DEMO.md).

Try it with a beta build: install as below, add your Sarvam key in Settings → Providers (or set `SARVAM_API_KEY`), open `benchmarks/sample-repo` (a small app with a failing login check) and ask in your language. Report issues with the **Beta feedback** issue template; never paste API keys.

## Requirements

- Node.js 20 or newer.
- Optional: Bun >= 1.3.14 for the full-screen `--tui` interface. Node >= 26.4.0 also works.

## Install

```bash
npm install
npm run build
npm link            # optional: puts `sheyna` on your PATH
```

The Windows installer and standalone `sheyna-cli.exe` need no Node.js installation. Build them with `npm run bundle:cli`, `npm run bundle:standalone` and `npm run build` in `desktop/`.

## Quick start

### Sarvam AI

Get an API key from <https://dashboard.sarvam.ai/> and export it:

```powershell
$env:SARVAM_API_KEY = "sk_..."
sheyna "Add input validation to src/parse.ts and run the tests"
```

```bash
export SARVAM_API_KEY=sk_...
sheyna "Add input validation to src/parse.ts and run the tests"
```

Sarvam defaults to `https://api.sarvam.ai/v2` and the model `sarvam-105b`. The API key is sent as both `Authorization: Bearer` and `api-subscription-key`. Requests include the `x-session-affinity` header so multi-turn conversations reuse cached prompt context.

Sarvam models available in the built-in catalogue:

| Model ID | Context | Images | Reasoning | Notes |
| --- | --- | --- | --- | --- |
| `sarvam-105b` | 128K | no | low / medium / high | Default. Flagship Sarvam model for reasoning, coding and agents |
| `sarvam-105b-conversations` | 32K | no | none | Conversational variant for dialogue and voice agents |
| `glm5.3` | 1M | no | low / high / max | Text reasoning and coding |
| `glm5.3-flash` | 1M | yes | low / high / max | Faster GLM with image input |
| `gemma4` | 256K | yes | low / high / max (off by default) | Gemma 4 31B |
| `deepseekv4.1-flash-1017` | 1M | yes | low / high / max (can disable) | DeepSeek V4.1 Flash |
| `deepseekv4.1-flash-1017-interactive` | 1M | yes | low / high / max (can disable) | Higher-throughput deployment |
| `deepseekv4.1-flash-1214` | 1M | yes | low / high / max (can disable) | Newest DeepSeek V4.1 Flash checkpoint |
| `deepseekv4-pro` | 1M | no | low / high / max (can disable) | Provisioned Throughput model |
| `kimi-k3.1-pro` | 1M | yes | low / medium / high / max (always on) | Provisioned Throughput model |
| `qwen38-27b` | 256K | yes | low / high / max (can disable) | Qwen 3.8 27B |

The live list comes from `GET https://api.sarvam.ai/v2/models`. Switch models with `-m <id>`, `/model <id>` or `/models` (see [Picking a model](#picking-a-model)).

### Any OpenAI-compatible API

Set a base URL, an API key and optionally a model:

```bash
export SHEYNA_BASE_URL="https://api.openai.com/v1"
export SHEYNA_API_KEY="sk-..."
export SHEYNA_MODEL="gpt-4.1"
sheyna "Explain this repository"
```

Local servers usually need no key:

```bash
export SHEYNA_BASE_URL="http://localhost:11434/v1"
export SHEYNA_MODEL="qwen3"
sheyna "Explain this repository"
```

`OPENAI_API_KEY` alone also configures `https://api.openai.com/v1`.

### Interactive setup

Run `sheyna` in a terminal with no provider configured. It asks for a provider type, base URL and API key, verifies the connection by listing models, and saves a named profile to `~/.sheyna/config.json`.

```text
Choose a model provider
  1. Sarvam AI (built in; API key from dashboard.sarvam.ai)
  2. OpenAI-compatible API (OpenAI, OpenRouter, Ollama, LM Studio, ...)
```

## Providers

Provider profiles live in `~/.sheyna/config.json`. A provider is an endpoint plus one or more API keys; there is no "active provider". What is selected is a **model**, and the provider that serves it. The last used model is saved as `defaultModel` and is the default for new conversations; each session remembers the model it used.

```json
{
  "providers": {
    "sarvam": {
      "name": "sarvam",
      "kind": "sarvam",
      "baseUrl": "https://api.sarvam.ai/v2",
      "keys": [
        { "id": "work", "label": "Work", "apiKey": "sk_..." },
        { "id": "personal", "apiKey": "sk_..." }
      ],
      "activeKeyId": "work",
      "model": "sarvam-105b"
    },
    "local": {
      "name": "local",
      "kind": "openai-compatible",
      "baseUrl": "http://localhost:11434/v1",
      "model": "qwen3"
    }
  },
  "defaultModel": { "provider": "sarvam", "model": "sarvam-105b" }
}
```

- `keys` holds every saved key for the provider. `activeKeyId` picks the one requests use (the first key when omitted). A legacy single `apiKey` is read as one key with id `default`, and is kept in sync with the active key on write.
- When a request fails with 401 or 429 and the provider has more keys, sheyna tries the next saved key and makes it the provider's active key.
- `defaultModel` is the last used model. `--model`, `--provider` and the environment variables below override it for a run.

Run-level overrides take priority over the saved selection for that run. A saved profile resolved through `defaultModel` keeps its own saved keys, so an ambient `OPENAI_API_KEY` or `SARVAM_API_KEY` from another tool does not replace them; the key variables supply the built-in presets, keyless profiles, or an explicit `SHEYNA_PROVIDER` override.

| Variable | Meaning |
| --- | --- |
| `SHEYNA_BASE_URL` | Endpoint root. `sheyna` calls `{baseUrl}/chat/completions` and `{baseUrl}/models` |
| `SHEYNA_API_KEY` | Key for the endpoint in `SHEYNA_BASE_URL` |
| `SHEYNA_MODEL` | Model id for this run |
| `SHEYNA_PROVIDER` | Saved profile name or preset (`sarvam`, `openai`) to start on |
| `SHEYNA_MAX_TOKENS` | Override the output token budget |
| `SARVAM_API_KEY` | Built-in Sarvam preset without a config file |
| `OPENAI_API_KEY` | Built-in OpenAI preset without a config file |
| `OPENAI_BASE_URL` / `OPENAI_API_BASE` | Base URL for the `OPENAI_API_KEY` preset (default `https://api.openai.com/v1`) |

### Picking a model

The model picker lists every configured provider's models, grouped by provider. Picking a model selects its provider and key with it. In the REPL, `/models` prints the same groups and `/model <provider>/<id>` (or a bare `<id>` when it is unambiguous) switches.

```text
/models                                list every provider's models, grouped
/model work/glm5.3                     switch to glm5.3 on the provider named work
/model glm5.3                          switch when the id is unique (or on the selected provider)
```

### Managing providers and keys

```text
/provider                              list profiles (no "current" provider)
/provider add work sarvam              add a Sarvam profile named work
/provider add local http://localhost:11434/v1
/provider keys work                    list the keys on work
/provider key add work personal        add a key (prompts for a label and the secret)
/provider key use work personal        make that key the one work uses
/provider key remove work personal     remove a key (the last key cannot be removed)
/provider set-key work                 replace the active key
/provider remove work                  delete a profile
```

`/provider add <name> [sarvam|openai|<base-url>]` asks for the remaining values. Keys are hidden while typing. A key is saved only after `GET /models` accepts the connection. Adding a provider never switches the model you are using; pick one of its models with `/model <name>/<id>`.

### Reasoning and effort

`/thinking on` (or `--thinking`) sends `reasoning_effort` with requests. The value comes from `/effort low|medium|high` and is mapped to the closest level the active model accepts. Models that reason by default still reason when the field is omitted. `/thinking off` omits the field.

### Attachments

Use `/attach <path>`, `--attach <path>`, or paste and drop files in the desktop app.

- Text files up to 5 MB are inlined as `<attached_file path="...">` blocks.
- PNG, JPEG, GIF and WebP images up to 20 MB are sent as inline base64 `image_url` parts to models that accept image input. Text-only models skip images with a warning.
- Other binary files are skipped with a warning.

## CLI usage

```text
sheyna                                   interactive session in the current directory
sheyna "Fix the failing test"            one-shot prompt
git diff | sheyna                        piped stdin becomes the prompt
sheyna --tui                             full-screen OpenTUI session
sheyna -m glm5.3 "Refactor src/parse.ts"
sheyna -y "Run the tests and fix failures"
```

Common flags:

| Flag | Description |
| --- | --- |
| `-m, --model <id>` | Model id for this run |
| `--provider <name>` | Provider profile or preset (`sarvam`, `openai`) |
| `--max-turns <n>` | Optional cap on model requests per user message (default 0: no cap). When it runs out, the model gets one final tool-less request to summarise |
| `--timeout <ms>` | Wall-clock limit for one exec script (default 180000) |
| `--mode <mode>` | `plan`, `ask`, `edit` (default) or `auto` |
| `-y, --yes` | Start in `auto` mode and skip approvals |
| `--thinking`, `--effort <level>` | Send `reasoning_effort` mapped from low, medium or high |
| `--compact-at <percent>` | Auto-compact threshold (default 70, 0 turns it off) |
| `--lazy-tools` | Send a compact tool index and fetch declarations with `tools.describe(...)` |
| `--attach <path>` | Attach a file to the message (repeatable) |
| `--stop-at-exec` | Stop reading a reply at its first closed `exec` block and run it immediately |
| `--record <dir>` | Save raw SSE streams with keys and ids redacted |
| `-c, --continue`, `-r, --resume <id>` | Resume saved sessions |
| `--no-session` | Do not write a transcript |
| `--quiet`, `--verbose`, `--no-color` | Output controls |
| `--tui`, `--no-daemon` | Full-screen interface and daemon controls |

## Interactive commands

| Command | Purpose |
| --- | --- |
| `/help` | Show all commands and keys |
| `/new`, `/clear` | Start a new conversation with a short carry-over summary |
| `/continue` | Send unsent exec results or ask the model to keep going |
| `/sessions`, `/resume <n\|id>` | List and resume saved sessions |
| `/model [provider/id]`, `/models [n\|id]` | List every provider's models grouped, and switch |
| `/provider ...` | Manage API providers and their keys |
| `/mode [name]` | Change permission mode |
| `/thinking [on\|off]`, `/effort [low\|medium\|high]` | Control `reasoning_effort` |
| `/compact`, `/context` | Summarise now or show the context estimate |
| `/rewind`, `/undo`, `/redo` | Rewind the conversation or restore files |
| `/rules [reload]` | Show permission rules |
| `/attach <path>`, `/attachments [clear]` | Queue or clear attachments |
| `/usage` | Token usage from the last request |
| `/diff` | Workspace changes |
| `/skills`, `/commands`, `/reload` | Skills, custom commands and project instructions |
| `/exit` | Quit |

`!cmd` runs a shell command yourself and sends its output to the model with your next message. `!!cmd` keeps it private.

## Sessions and context

Every run (unless `--no-session`) writes a JSONL transcript and a `.messages.json` sidecar to `~/.sheyna/sessions/`. The transcript stores visible history. The sidecar stores the exact model-visible messages so `--continue` and `/resume` send the same conversation back to the API.

- `/new` starts a fresh conversation and prepends a summary of the last exchanges.
- `/compact` asks the model for a handoff summary, then resets the conversation. Auto-compaction runs when the estimated context passes `--compact-at` — before a message, and mid-turn between tool calls (the summary is carried into the turn's own next request, so the work continues without a `/continue`).
- A turn is not capped by default: the context window (and auto-compaction) bound it. A reply cut off at the output token limit, or one with no visible output, is continued automatically (twice at most) before the turn ends.
- `/rewind` restores the message history and conversation state to before an earlier message, optionally restoring workspace files too.
- `/undo` and `/redo` restore workspace snapshots taken before and after each message.

Context usage is estimated from message sizes at about 3.5 characters per token. `/usage` shows the exact token counts reported by the provider for the last request.

## Permissions and safety

- `plan` is read-only. `ask` requires approval for every edit and shell command. `edit` applies file edits and asks before shell commands. `auto` skips prompts.
- Rules live in `~/.sheyna/permissions.json` and `.sheyna/permissions.json`. Project files can add `deny` and `ask` rules but cannot add `allow` rules.
- `exec` scripts run in a sandbox with typed host tools and no direct file system or network access. Private, loopback and link-local `web.fetch` targets are refused by default (set `SHEYNA_ALLOW_LOCAL_FETCH=1` only for local development).
- Shell children do not inherit provider API keys.
- `AGENTS.md` or `CLAUDE.md` in the workspace root and `~/.sheyna/AGENTS.md` provide project instructions.
- API keys are stored in plain text in `~/.sheyna/config.json` (mode 0600 where supported). Treat that file like a password. Use `SHEYNA_HOME` to move the data folder.

## Remote access over Tailscale (Android)

Use sheyna on your PC from an Android phone with Tailscale. The daemon serves a small mobile web app on a loopback port; `tailscale serve` publishes it over HTTPS on your tailnet only. Nothing is exposed to the public internet and Funnel is not used.

There is a native Android app in [`android/`](android/). It wraps the mobile remote UI in a full-screen WebView with a native first-run setup screen, saved server URL, microphone permission handling, error/retry screen and Android back-button support. Build the debug APK with `npm run android:build` (needs JDK 17+ and the Android SDK; set `ANDROID_HOME` or `android/local.properties`), then install `dist-release/sheyna-android-debug.apk` with `adb install -r dist-release/sheyna-android-debug.apk` or by opening the file on the phone. On first launch tap **Scan QR code** and point the camera at the QR printed by `sheyna remote on` or shown in **Settings → Remote**, or enter the URL and optional pairing code manually; later launches open the saved server directly.

There is one URL for every device: `https://<pc>.<tailnet>.ts.net/`. Android and mobile browsers get the mobile PWA, while desktop browsers get the **full desktop app UI** automatically. The desktop UI is the same React interface as the desktop app with a browser transport: sidebar, sessions, composer, attachments, review panel, settings, voice and spoken replies. Host-only desktop settings (Updates, Paths, launch at startup) are hidden in the browser build; the folder/file picker browses the host filesystem through the paired daemon, and dropped files are uploaded to the host before attaching. `/desktop/` still works as a direct link to the desktop UI, and `?mobile=1` forces the mobile UI on a desktop browser.

```text
sheyna remote on                 # start remote access, print URL, code and QR
sheyna remote status             # daemon, Tailscale, URL and paired devices
sheyna remote pair               # create another one-time pairing code
sheyna remote devices            # list paired devices
sheyna remote revoke <id|all>    # revoke one device or all of them
sheyna remote off                # stop remote access and remove the Serve handler
```

You can also control remote access from the desktop app: open **Settings → Remote** to turn it on or off, copy the remote URL, generate a pairing code, QR and link, and revoke paired devices. The CLI commands below do the same thing.

Setup:

1. Install Tailscale on the PC and Android phone and sign in to the same tailnet. Enable HTTPS certificates for the tailnet in the Tailscale admin console if prompted.
2. Run `sheyna remote on` on the PC. It prints one URL, a pairing code and a QR code (add `--https-port 8443` if 443 is already used). The same QR is shown in the desktop app under **Settings → Remote**.
3. On Android, keep Tailscale connected, open the sheyna app and tap **Scan QR code** to pair in one step (or enter the code manually once). On a computer, open the same URL and enter the code; the desktop interface is selected automatically.
4. Use the app to browse running and saved sessions, send prompts, answer approvals, switch model and mode, review changes, hold the mic to dictate, and enable spoken replies. Keep the PC awake and Tailscale connected.

Security notes:

- The remote listener binds only to `127.0.0.1`. Tailscale Serve terminates HTTPS for your MagicDNS name.
- Pairing codes are single-use, expire after 10 minutes and are rate limited. Each paired device gets a random token stored only as a SHA-256 hash in `~/.sheyna/remote.json`; the browser keeps it in an `HttpOnly`, `Secure`, `SameSite=Strict` cookie.
- The desktop bearer token never leaves the PC. A paired device controls sheyna as you, so revoke devices you no longer use with `sheyna remote devices` / `sheyna remote revoke`.
- The daemon stays alive while remote access is on. After a reboot, run `sheyna remote status` and `sheyna remote on` again if the URL does not answer.
- Remote web assets are bundled into the CLI and standalone executable; `npm run build:remote` builds them for source dev runs.

## Desktop app

The desktop app is a Tauri window with a React UI (`desktop/src`).

- Session sidebar, command palette (Ctrl+K), Markdown replies, approval cards and a changes review panel.
- Settings for startup, sessions, providers, projects, import/export, paths and updates.
- Providers tab: add Sarvam or OpenAI-compatible profiles, check connectivity, set keys, switch providers and export/import profiles. Exports contain API keys, so keep them private.
- Background sessions continue in the daemon while the window is closed. Reopening attaches to running sessions.

Run in development:

```bash
npm --prefix desktop install
npm --prefix desktop run dev
```

Build installers with `npm --prefix desktop run build`.

## Data folder and paths

By default sheyna keeps provider profiles, sessions, history and cached config in `~/.sheyna` (`%USERPROFILE%\.sheyna` on Windows).

A bootstrap file `~/.sheyna-location.json` stores a custom data folder and desktop CLI/Node paths:

```bash
sheyna paths
sheyna paths --json
sheyna paths --set-data D:\sheyna-data
sheyna paths --reset-data
sheyna paths --set-cli D:\tools\sheyna-cli.js
sheyna paths --set-node C:\nodejs\node.exe
```

Precedence for the data folder: `SHEYNA_HOME`, then the test sandbox, then the saved custom folder, then `~/.sheyna`.

## Doctor and updates

```bash
sheyna doctor            # check provider, API key, model list and settings
sheyna doctor --ping     # also send one short test message
```

`sheyna update` checks a JSON manifest over HTTPS (plain HTTP is allowed only for localhost test servers), downloads the right asset for this platform and requires a matching sha256 checksum in the manifest.

- Default source: `https://github.com/JasnRathore/sheyna/releases/latest/download/latest.json`
- Override with `sheyna update --set-source <url>` or `SHEYNA_UPDATE_URL`. `SHEYNA_UPDATE_URL=off` disables checks.
- Releases are published by GitHub Actions (`.github/workflows/release.yml`) when a `v*` tag matches the package versions.

## Development

```bash
npm run dev            # run the CLI from TypeScript source
npm run build          # compile to dist/
npm run typecheck
npm run test:ci        # build and run the hermetic suite
npm run test           # same suite without rebuilding
```

Tests use a local fake OpenAI-compatible server (`test/fake-chat.ts`) and never contact a live provider. `SHEYNA_TEST=1` or `NODE_ENV=test` blocks non-loopback requests and ignores real environment keys.

Source layout:

```text
src/openai-compat.ts   OpenAI-compatible chat completions client and SSE parser
src/providers.ts       provider presets, Sarvam model catalogue, reasoning mapping
src/config.ts          config.json, provider profiles, paths and history
src/profiles.ts        provider export/import and connectivity checks
src/agent.ts           Code Mode turn loop
src/prompt.ts          system instructions and exec-result messages
src/sandbox.ts         exec script runtime and host tool bridge
src/cli.ts             CLI entry point, REPL, commands and bridge host
src/doctor.ts          doctor command
src/sessions.ts        transcripts, message sidecars and settling
src/daemon.ts          background session daemon
src/bridge.ts          JSON-lines protocol for the desktop app
src/voice/             speech input, term resolver, reply language preference, spoken replies
src/remote/            Tailscale remote daemon gateway, pairing, commands and mobile PWA
android/               native Android WebView app for remote access
desktop/               Tauri + React desktop app
docs/                  survey, Sarvam notes, demo script
benchmarks/            sample repo and task set
```

## Contributing

Issues and pull requests are welcome. Run `npm run typecheck` and `npm run test:ci` before opening a PR; desktop changes should also pass `npm --prefix desktop run web:build`. Add API shapes only from the official docs (`docs/SARVAM.md` records what was verified and when). Never commit keys, `.env` files or personal recordings. Feature ideas and bugs: open an issue.
