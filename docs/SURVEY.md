# Codebase survey

Written 25 December 2026 against commit `1616d3f` ("Model-first selection, multiple keys per provider, opencode-style turn loop"). See `docs/SARVAM.md` for speech and TTS API notes and the Linear Sheyna project for feature specs.

## Running and testing

| What | Command |
| -- | -- |
| Build CLI (`dist/`) | `npm run build` (`tsc -p tsconfig.json`) |
| Typecheck | `npm run typecheck` |
| Tests (build + hermetic) | `npm run test:ci` |
| Unit tests only | `npm run test:unit` |
| Dev CLI | `npm run dev -- ...` |
| Desktop web UI | `npm --prefix desktop run web:build` (see `desktop/package.json` for the Tauri dev/build scripts) |
| Desktop installers | `desktop` build scripts; output in `dist-release/` (git-ignored) |

Tests use `node --test` with `test/hermetic.mjs` (blocks real network/keys) and `test/fake-chat.ts` (a local fake OpenAI-compatible server). Each test file is `test/<name>.test.ts`.

## Entry points

- `src/cli.ts` — the CLI. Parses flags, resolves a provider, builds the workspace/rules/permissions, opens either the TUI (OpenTUI, `--tui` / interactive) or the JSON-lines bridge (`--bridge`, used by the desktop app), then runs turns. It also hosts the bridge RPC map (`BridgeHost`: `catalog`, `useModel`, `submit`, `setMode`, `changes`, provider/key/profile RPCs, session RPCs, `transcript`, ...).
- `src/daemon.ts` / `src/daemon-tui.ts` — background session daemon for `--tui`.
- `desktop/` — Tauri + React app. Its webview never talks to providers: it spawns the CLI with `--bridge` and exchanges JSON lines through `desktop/src/bridge.ts`.
- `src/commands.ts` — slash commands (`/model`, `/provider`, `/compact`, `/undo`, `/rewind`, `/mode`, ...).

## Agent loop

`src/agent.ts` → `runTurn(opts: RunTurnOptions)`. One native tool, `EXEC_TOOL` (`exec`), defined alongside its TypeScript declaration text. Per round-trip:

1. Sends the conversation (`messages`) plus system instructions and the native `exec` tool to the provider.
2. Streams `text` deltas (`onTextDelta`) and ignores `reasoning_content` for display but keeps it out of history.
3. Parses `exec` tool calls (`src/toolparse.ts`) into `ExecResult` / model prose.
4. Runs the script with `opts.runExec(code, signal)` (sandbox + host tools).
5. Feeds the script's `text()` output back as the tool result and loops.

Turn control: no request cap by default (`maxTurns` undefined = infinite). When a budget is set, the last request is tool-less (`finalStep`) so the model summarises. Auto-continue triggers when a reply hits the output limit or comes back empty. Compaction happens against the context window (`src/compaction.ts`, `src/context.ts`). Pending exec outcomes from an interrupted turn are delivered ahead of the next prompt (`pending`, `pendingNote`). Steering messages are injected into a running turn. Events: `onRequestStart/End`, `onAssistantStart/End`, `onTextDelta`, `onExecStart/End`, `onInfo`, `onWarning`, `onTurnEnd`.

## Message formats

- `ChatMessage` (`src/openai-compat.ts`): `role`, `content` (string or text/image parts), optional `tool_calls`, `tool_call_id`, `name`.
- System prompt assembled in `src/prompt.ts` (plus project instructions from `src/project-instructions.ts`, skills, attachments from `src/attachments.ts` / `<attached_file>` blocks expanded by `src/mentions.ts`).
- The model output protocol is prose plus fenced `exec` blocks / a native `exec` tool call. What the script passes to `text()` is what returns to the model.
- Sessions persist the full message list (`src/sessions.ts`); `sessionId` is also sent as `x-session-affinity` to Sarvam for prompt caching.

## Provider layer

- `src/providers.ts`: `ProviderKind = "sarvam" | "openai-compatible"`, presets, `SARVAM_BASE_URL = "https://api.sarvam.ai/v2"`, `DEFAULT_SARVAM_MODEL = "sarvam-105b"`, built-in Sarvam model catalogue (`SARVAM_MODELS`, reasoning efforts, context windows, vision), `ProviderProfile { name, kind, baseUrl, keys[], activeKeyId, apiKey?, models?, model?, maxTokens? }`, `activeKeyOf`, `activeKeyValue`, `looksLikeSarvam`.
- `src/config.ts`: `StoredConfig { providers, defaultModel, activeProvider?, updateUrl?, sessionSettings? }`, `resolveProvider(env, stored)` (env overrides win; saved profile from `defaultModel.provider`; else `SARVAM_API_KEY`), multi-key helpers (`addProviderKey`, `setActiveProviderKey`, `removeProviderKey`, `touchProviderKey`), config lock. Config lives under the sheyna home (`~/.sheyna/config.json` by default; `getConfigPaths`).
- `src/profiles.ts`: import/export provider bundles, `checkProviderStatus` for per-key connection checks.
- `src/openai-compat.ts`: `ChatClient` streaming `POST {baseUrl}/chat/completions` and `GET {baseUrl}/models`; `ApiError` (`kind`: auth, rate_limit, model_unavailable, http, network, stream, protocol, aborted); headers include `Authorization: Bearer`, and for Sarvam `api-subscription-key` + `x-session-affinity`. Key rotation on 401/429 happens in `src/cli.ts` using `touchProviderKey` + the next key. Reasoning effort is mapped per model.
- Model selection is a `(provider, model)` pair held per session; the last used pair is saved as `defaultModel`. There is no active-provider concept.

## Code tool and sandbox

- `src/sandbox.ts` (`runExec`) spawns `src/sandbox-worker.ts` with the script, exposes typed host tool namespaces built in `src/sandbox-core.ts` and implemented under `src/tools/`:
  - `fs` (`src/tools/fs.ts`): read/write/edit/list/search/grep etc., workspace-relative paths with fs safety checks (`src/tools/fsutil.ts`).
  - `shell` (`src/tools/shell.ts`): `run` command with timeout and output streaming.
  - `git` (`src/tools/git.ts`), `diagnostics` (`src/tools/diagnostics.ts`), `web.fetch` (`src/tools/web.ts`, SSRF checks), `ask.user` (`src/tools/ask.ts`), `agent.run` sub-agents (`src/tools/agent.ts`).
- `ExecResult { ok, text, logs?, ... }`; only `text()` reaches the model. `SandboxOptions` carries workspace root, timeouts, abort, onOutput, approval hooks, tree-shaken declarations.

## Permissions, approval, changes

- `src/permissions.ts`: `PermissionMode = "plan" | "ask" | "edit" | "auto"`; `applyPermissions(tools: RuntimeTools, opts)` wraps the runtime tools so file reads/writes consult the rules, the mode, and the write approver. `describeWrite` builds `WriteRequest { tool, path, diff, ... }`.
- `src/approval.ts`: `createShellApprover` (per-prompt y/n/q/all/prefix grants, `Grants`, `noGrants`), `createWriteApprover` (y/n/all in `ask` mode), both serialized to one pending prompt; non-interactive runs deny by default.
- `src/rules.ts`: `.sheyna/permissions.json` / global `permissions.json` allow/ask/deny rules for `read` / `write` / `shell`, path globs and command prefixes, `evaluatePath`, `evaluateShell`.
- `src/snapshots.ts`: `SnapshotStore` captures file contents before/after edits (8 MB per-file cap); `src/cli.ts` exposes `changes` (workspace diff for the review panel) and undo/rewind (`/undo`, `/redo`, `/rewind`).
- Approvals and user questions are requested through the `PromptReader`/`Ui` seams: TUI draws a prompt; bridge turns them into `question` events and reads the answer from stdin (`src/bridge.ts`, `PromptCard` in `desktop/src/components/prompt-card.tsx`).

## TUI and desktop sharing

Both front ends drive the same CLI backend and differ only in their `Ui` and `PromptReader` implementations (`src/ui.ts`, `src/input.ts`):

- `src/cli-runtime.ts` holds shared run state/setup; `src/cli.ts` wires the host.
- `src/bridge.ts` (`sheyna --bridge`): `BridgeUi` emits JSON events (`catalog`, `text`, `exec`, `turn-end`, `question`, ...), `BridgeReader` reads JSON requests/answers from stdin. `BridgeHost` (in `src/cli.ts`) answers RPCs: `catalog`, `useModel`, `submit`, `setMode`, `setEffort`, `changes`, `transcript`, `addProviderKey`, `setActiveProviderKey`, `removeProviderKey`, `saveProvider`, `checkProviders`, session RPCs, etc.
- `desktop/src/state.ts` reduces `BridgeEvent`s into UI state (`items`, `question`, `catalog`, `busy`, ...). `desktop/src/App.tsx` composes `Sidebar`, transcript `Timeline`, `PromptCard`, `Composer`, `Review`, and `SettingsView`. `desktop/src/bridge.ts` is the typed client.
- The TUI builds on `src/tui-core.ts` / OpenTUI rendering; it shares commands, sessions, permissions and the agent loop with the bridge path.

## Voice input, spoken replies and remote access

- `src/voice/sarvam-speech.ts` holds speech-to-text (`saaras:v4`) and text-to-speech (`bulbul:v3`) clients. Speech and TTS reuse the active key of the Sarvam profile (`api-subscription-key`).
- `src/voice/glossary.ts`, `match.ts`, `protect.ts` resolve spoken repo terms. The desktop composer and mobile PWA call `voiceTranscribe` through the bridge host and show ambiguity chips.
- Voice input goes straight into the normal `submit` path, permission modes and approval cards. There is no separate plan or teach pipeline.
- `src/voice/reply-speech.ts` strips code and Markdown and caps reply text before TTS. `voiceSpeak` refuses calls unless `voice.tts` is enabled in config. Desktop and mobile play completed live replies only.
- `src/remote/` adds the daemon's loopback remote listener, pairing and device state (`~/.sheyna/remote.json`), Tailscale Serve integration (`sheyna remote`), and the mobile PWA assets. The browser reuses `/v1/attach`, `/v1/sessions/:id/events` and `/v1/clients/:id/input`; remote `/v1/*` uses a paired device cookie, while local clients keep the bearer token.
