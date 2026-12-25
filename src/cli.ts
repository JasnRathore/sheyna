#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { envVar } from "./env.js";
import { createCompleter } from "./completion.js";
import { BUILTIN_COMMAND_NAMES } from "./commands.js";
import { runShellCommand } from "./tools/shell.js";
import { stripAnsi } from "./tui-core.js";
import { spawn } from "node:child_process";
import { promises as fsp, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import { Command, Option, InvalidArgumentError } from "commander";
import { EXEC_TOOL, runTurn, type CompletionRequest, type TurnSummary, type TurnUi } from "./agent.js";
import { createShellApprover, createWriteApprover, noGrants } from "./approval.js";
import { notifyOnPrompts, sendNotification } from "./notify.js";
import { createUserAsker } from "./ask.js";
import { ToolError } from "./tools/types.js";
import type { RunSubagent, SubagentRequest, SubagentResult } from "./tools/agent.js";
import { MODE_NAMES, applyPermissions, describeMode, isReadPathDenied, modeNotice, modeRule, parseMode, type PermissionMode } from "./permissions.js";
import { EFFORT_LEVELS, effortSummary, effortNote, effortNotice, parseEffort, type EffortLevel } from "./effort.js";
import { loadSkills, skillCatalog, type Skill } from "./skills.js";
import { describeProject, loadProjectInstructions, projectNotice, type ProjectInstructions } from "./project-instructions.js";
import { evaluateShell, formatRules, loadRules, type RuleSet } from "./rules.js";
import { expandCustomCommand, formatCustomCommand, loadCustomCommands, type CustomCommand } from "./commands.js";
import { expandFileMentions } from "./mentions.js";
import {
  MAX_UPLOAD_BYTES,
  displayAttachmentPath,
  formatAttachmentLine,
  formatAttachedText,
  formatBytes,
  prepareAttachments,
  type PreparedAttachment,
  type PreparedAttachments,
} from "./attachments.js";
import { formatSnapshotChange, SnapshotStore } from "./snapshots.js";
import {
  ApiError,
  ChatClient,
  describeApiError,
  noProviderMessage,
  type ChatContentPart,
  type ChatMessage,
  type CompletionResult,
  type TokenUsage,
} from "./openai-compat.js";
import {
  DEFAULT_SARVAM_MODEL,
  buildModelCatalog,
  effortForModel,
  enrichModel,
  modelInfoOf,
  normalizeBaseUrl,
  parseProviderKind,
  pickDefaultModel,
  presetFor,
  type ModelInfo,
  type ProviderKind,
  type ProviderProfile,
} from "./providers.js";
import {
  DEFAULT_AUTO_SETTLE_DAYS,
  getConfigPaths,
  isValidProfileName,
  loadConfig,
  loadHistory,
  loadSessionSettings,
  removeProvider,
  resolveProvider,
  saveActiveProvider,
  saveHistory,
  saveProvider,
  saveSessionSettings,
  uniqueProfileName,
  type ConfigPaths,
  type ResolvedProvider,
} from "./config.js";
import {
  checkProviderStatus,
  exportProvidersBundle,
  formatPendingExecNotice,
  importProvidersBundle,
  type ProviderCheckResult,
} from "./profiles.js";
import { LineReader, canSteer, stripLineContinuation, type PromptReader } from "./input.js";
import { ensureTuiRuntime } from "./tui-runtime.js";
import type { TuiApp } from "./tui.js";
import { openBridge, type Bridge, type BridgeHost } from "./bridge.js";
import { draftStore } from "./drafts.js";
import {
  buildCarryOverSummary,
  buildChatInstructions,
  buildCompactionRequest,
  buildCompactionSummary,
  type ConversationExchange,
  type ExecOutcome,
} from "./prompt.js";
import { runExec as runExecSandbox, type ExecResult, type ExecTimeoutControl } from "./sandbox.js";
import { buildNamespaces, buildRuntimeTools, describeToolDeclarations, type RuntimeTools } from "./tools/index.js";
import { killActiveShellCommands } from "./tools/shell.js";
import { formatToolTrace } from "./trace.js";
import { Ui } from "./ui.js";
import { StreamRecorder } from "./record.js";
import {
  SessionStore,
  clipText,
  EXEC_CODE_CLIP,
  EXEC_OUTPUT_CLIP,
  formatSessionLine,
  sameWorkspace,
  sessionTitle,
  type LoadedSession,
  type SessionEvent,
  type SessionSummary,
  type SessionWriter,
} from "./sessions.js";
import { runDoctorCommand } from "./doctor.js";
import { runPathsCommand } from "./paths.js";
import { runUpdateCommand } from "./update.js";
import { cliRuntime, moduleFileUrl } from "./cli-runtime.js";

declare const __SHEYNA_VERSION__: string | undefined;
const pkg: { version: string } = (() => {
  if (typeof __SHEYNA_VERSION__ === "string" && __SHEYNA_VERSION__.length > 0) return { version: __SHEYNA_VERSION__ };
  try {
    const moduleUrl = moduleFileUrl();
    if (moduleUrl === null) return { version: "0.0.0" };
    return createRequire(moduleUrl)("../package.json") as { version: string };
  } catch {
    return { version: "0.0.0" };
  }
})();

const DEFAULT_MAX_TURNS = 40;
const DEFAULT_EXEC_TIMEOUT_MS = 180_000;
/** Total attempts for one model request when a transient error hits (1 try + 2 retries). */
const MAX_REQUEST_ATTEMPTS = 3;

function assistantChatMessage(result: CompletionResult): ChatMessage {
  const toolCalls = result.toolCalls ?? [];
  if (toolCalls.length > 0) {
    return {
      role: "assistant",
      content: result.text.length > 0 ? result.text : null,
      tool_calls: toolCalls,
    };
  }
  return { role: "assistant", content: result.text };
}
/** Longest Retry-After we are willing to wait out inside a turn. */
const MAX_RETRY_WAIT_MS = 60_000;

interface CliOptions {
  /** Directory for sanitised raw SSE streams (--record). */
  record?: string;
  /** Continue the most recent session in this workspace (--continue). */
  continue?: boolean;
  /** Resume a saved session by id, prefix or number (--resume). */
  resume?: string;
  /** False with --no-session: do not write a transcript. */
  session?: boolean;
  /** Permission mode: plan, ask, edit or auto (--mode). */
  mode?: string;
  /** Extended thinking (--thinking). */
  thinking?: boolean;
  /** Effort hint: low, medium or high (--effort). */
  effort?: string;
  /** Auto-compact when the estimated context is this percent full; 0 turns it off. */
  compactAt?: number;
  /** Provider profile name or preset (overrides the saved active provider). */
  provider?: string;
  model?: string;
  maxTurns: number;
  timeout: number;
  yes: boolean;
  verbose: boolean;
  quiet: boolean;
  color: boolean;
  interactive: boolean;
  /** Send a compact tool index and let the model call tools.describe(...). */
  lazyTools?: boolean;
  /** Stop reading each reply at its first closed exec block and run it right away. */
  stopAtExec?: boolean;
  /** Files attached natively to the next user message (--attach, repeatable). */
  attach?: string[];
  /** Use the full-screen OpenTUI interface for interactive sessions (--tui). */
  tui?: boolean;
  /** Speak JSON lines on stdin/stdout to a graphical client (--bridge). */
  bridge?: boolean;
  /** False with --no-daemon: keep the interactive TUI session in this process. */
  daemon?: boolean;
  /** Attach the TUI to a running background session by daemon session id. */
  daemonSession?: string;
}

function parsePercent(name: string): (value: string) => number {
  return (value: string): number => {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > 95) throw new Error(name + " must be a number from 0 to 95 (0 turns it off), got: " + value);
    return n;
  };
}

function parsePositiveInt(flag: string): (value: string) => number {
  return (value: string): number => {
    if (!/^\d+$/.test(value.trim())) {
      throw new InvalidArgumentError(`${flag} must be a positive integer`);
    }
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n < 1) {
      throw new InvalidArgumentError(`${flag} must be a positive integer`);
    }
    return n;
  };
}

/** Commander value collector for repeatable options (--attach a --attach b). */
function collectValues(value: string, previous: string[]): string[] {
  return [...previous, value];
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function abortError(): Error {
  const err = new Error("Request cancelled");
  err.name = "AbortError";
  return err;
}

function isAuthError(err: unknown): boolean {
  return err instanceof ApiError && err.kind === "auth";
}

/**
 * How long to wait before retrying a failed model request, or null when the
 * error is not transient. Rate limits are retried only when the provider sent
 * a Retry-After short enough to sit out; network errors and 5xx responses use
 * exponential backoff.
 */
function retryDelayMs(err: unknown, attempt: number): number | null {
  if (!(err instanceof ApiError)) return null;
  if (err.kind === "rate_limit") {
    if (err.retryAfterMs !== undefined && err.retryAfterMs <= MAX_RETRY_WAIT_MS) return err.retryAfterMs;
    return null;
  }
  if (err.kind === "network" || err.kind === "stream") return 1000 * 2 ** attempt;
  if (err.kind === "http" && (err.status ?? 0) >= 500) return 1000 * 2 ** attempt;
  return null;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError());
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(abortError());
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

function providerDisplayName(provider: ResolvedProvider): string {
  return provider.kind === "sarvam" ? "Sarvam" : hostOf(provider.baseUrl);
}

function makeClient(provider: ResolvedProvider): ChatClient {
  return new ChatClient({
    baseUrl: provider.baseUrl,
    kind: provider.kind,
    ...(provider.apiKey.length > 0 ? { apiKey: provider.apiKey } : {}),
  });
}

/** Fetch the provider model list and add any manually configured ids. Falls back to known metadata on error. */
async function listModelsFor(provider: ResolvedProvider, client: ChatClient): Promise<{ models: ModelInfo[]; error: unknown | null }> {
  try {
    const listed = await client.listModels(AbortSignal.timeout(20_000));
    const models = [...listed];
    for (const id of provider.models) {
      const trimmed = id.trim();
      if (trimmed.length > 0 && !models.some((m) => m.id === trimmed)) models.push(enrichModel(provider.kind, { id: trimmed }));
    }
    return { models, error: null };
  } catch (err) {
    return { models: buildModelCatalog(provider.kind, [], provider.models), error: err };
  }
}

/**
 * Interactive provider setup: choose Sarvam or an OpenAI-compatible endpoint,
 * collect the URL and key, verify the connection and save a named profile.
 */
async function configureProvider(
  ui: Ui,
  reader: PromptReader,
  paths: ConfigPaths,
  opts: { name?: string; hint?: string; activate: boolean },
): Promise<ResolvedProvider | null> {
  const cfg = await loadConfig(paths);
  const existing = cfg?.providers ?? {};
  let kind: ProviderKind | null = opts.hint !== undefined ? parseProviderKind(opts.hint) : null;
  let hintedBaseUrl: string | undefined;
  if (kind === null && opts.hint !== undefined && /^https?:\/\//i.test(opts.hint.trim())) {
    kind = "openai-compatible";
    hintedBaseUrl = opts.hint.trim();
  }
  if (kind === null) {
    if (reader.canPick) {
      const choice = await reader.pick(
        "Choose a model provider",
        ["Sarvam AI (built in; API key from dashboard.sarvam.ai)", "OpenAI-compatible API (OpenAI, OpenRouter, Ollama, LM Studio, ...)"],
        0,
      );
      if (choice === null) {
        ui.printInfo("Cancelled.", { force: true });
        return null;
      }
      kind = choice === 0 ? "sarvam" : "openai-compatible";
    } else {
      const answer = await reader.question("  Provider type: sarvam or openai-compatible > ", { kind: "main" });
      if (answer === null) return null;
      kind = parseProviderKind(answer);
      if (kind === null) {
        ui.printError('Unknown provider type. Use "sarvam" or "openai-compatible".');
        return null;
      }
    }
  }
  const preset = presetFor(kind);
  let name: string;
  if (opts.name !== undefined) {
    if (!isValidProfileName(opts.name)) {
      ui.printError('Provider names use letters, digits, ".", "_" or "-" (max 32 characters, not "default").');
      return null;
    }
    name = opts.name;
  } else {
    name = uniqueProfileName(existing, kind === "sarvam" ? "sarvam" : "custom");
  }

  let baseUrl: string;
  if (kind === "sarvam") {
    baseUrl = preset.defaultBaseUrl;
  } else if (hintedBaseUrl !== undefined) {
    try {
      baseUrl = normalizeBaseUrl(hintedBaseUrl);
    } catch (err) {
      ui.printError(errorText(err));
      return null;
    }
  } else {
    const answer = await reader.question(
      "  Base URL (for example https://api.openai.com/v1 or http://localhost:11434/v1) > ",
      { kind: "main" },
    );
    if (answer === null) {
      ui.printInfo("Cancelled.", { force: true });
      return null;
    }
    try {
      baseUrl = normalizeBaseUrl(answer);
    } catch (err) {
      ui.printError(errorText(err));
      return null;
    }
  }

  const keyPrompt = kind === "sarvam" ? `  Sarvam API key (from ${preset.keyUrl}) > ` : "  API key (leave empty for local servers) > ";
  const keyAnswer = await reader.question(keyPrompt, { mask: true, kind: "secret" });
  if (keyAnswer === null) {
    ui.printInfo("Cancelled.", { force: true });
    return null;
  }
  const apiKey = keyAnswer.trim();
  if (kind === "sarvam" && apiKey.length === 0) {
    ui.printError("Sarvam needs an API key. Create one at " + preset.keyUrl + " and run /provider add again.");
    return null;
  }

  const draft: ResolvedProvider = {
    name,
    savedName: name,
    kind,
    baseUrl,
    apiKey,
    models: [],
    source: "config",
  };
  const probe = makeClient(draft);
  const listed = await listModelsFor(draft, probe);
  if (listed.error !== null) {
    if (listed.error instanceof ApiError && listed.error.kind === "auth") {
      ui.printError("Could not verify the API key: " + describeApiError(listed.error).split("\n")[0]);
      return null;
    }
    ui.printWarning("Could not list models from " + baseUrl + " (" + (describeApiError(listed.error).split("\n")[0] ?? "unknown error") + ").");
  }
  let model = pickDefaultModel(kind, listed.models);
  if (model === undefined) {
    const asked = await reader.question("  Model id > ", { kind: "main" });
    const trimmed = asked?.trim() ?? "";
    if (trimmed.length === 0) {
      ui.printError("No model chosen. Add a model with /model <id> or set SHEYNA_MODEL.");
      return null;
    }
    model = trimmed;
  }
  const profile: ProviderProfile = {
    name,
    kind,
    baseUrl,
    ...(apiKey.length > 0 ? { apiKey } : {}),
    model,
  };
  await saveProvider(paths, profile);
  if (opts.activate) await saveActiveProvider(paths, name);
  ui.printInfo(
    `Saved provider ${name} (${kind === "sarvam" ? "Sarvam AI" : baseUrl}) with model ${model} to ${paths.file}.`,
    { force: true },
  );
  return { ...draft, model };
}

/** Ask for a fresh API key after the provider rejected the saved one. */
async function rekeyProviderInteractive(
  ui: Ui,
  reader: PromptReader,
  paths: ConfigPaths,
  provider: ResolvedProvider,
): Promise<ResolvedProvider | null> {
  const label = provider.kind === "sarvam" ? "  New Sarvam API key > " : "  New API key > ";
  const answer = await reader.question(label, { mask: true, kind: "secret" });
  if (answer === null) return null;
  const apiKey = answer.trim();
  if (provider.kind === "sarvam" && apiKey.length === 0) {
    ui.printError("No API key entered.");
    return null;
  }
  const next: ResolvedProvider = { ...provider, apiKey };
  const probe = makeClient(next);
  try {
    await probe.listModels(AbortSignal.timeout(15_000));
  } catch (err) {
    if (err instanceof ApiError && err.kind === "auth") {
      ui.printError(describeApiError(err).split("\n")[0] ?? "The API key was rejected.");
      return null;
    }
    /* Network or /models glitches do not disprove the key; let the next request decide. */
  }
  if (provider.savedName !== null) {
    try {
      const cfg = await loadConfig(paths);
      const existing = cfg?.providers?.[provider.savedName];
      if (existing !== undefined) await saveProvider(paths, { ...existing, ...(apiKey.length > 0 ? { apiKey } : { apiKey: undefined }) });
    } catch (err) {
      ui.printWarning("Could not save the new key: " + errorText(err));
    }
  } else {
    ui.printInfo("This provider comes from the environment, so the new key applies to this session only.", { force: true });
  }
  return next;
}

interface GitResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

function runGit(workspaceRoot: string, args: string[]): Promise<GitResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    const child = spawn("git", ["--no-pager", ...args], {
      cwd: workspaceRoot,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => resolve({ code: null, stdout, stderr, error: err.message }));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** Changed files and the patch against HEAD, for the desktop app's changes panel. */
async function readWorkspaceChanges(workspaceRoot: string): Promise<{ repository: boolean; status: string; patch: string }> {
  const status = await runGit(workspaceRoot, ["status", "--porcelain", "--untracked-files=all"]);
  if (status.code !== 0) return { repository: false, status: "", patch: "" };
  const diffArgs = ["diff", "--no-ext-diff", "--no-textconv", "--no-color"];
  let patch = await runGit(workspaceRoot, [...diffArgs, "HEAD"]);
  // A repository with no commits yet has no HEAD to compare against.
  if (patch.code !== 0) patch = await runGit(workspaceRoot, diffArgs);
  return { repository: true, status: status.stdout.slice(0, 1_000_000), patch: patch.stdout.slice(0, 200_000) };
}

/** `/diff`: show what changed in the workspace and how to undo it. */
async function showWorkspaceDiff(ui: Ui, workspaceRoot: string): Promise<void> {
  const inside = await runGit(workspaceRoot, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.error !== undefined) {
    ui.printWarning(`Could not run git: ${inside.error}`);
    return;
  }
  if (inside.code !== 0 || inside.stdout.trim() !== "true") {
    ui.printInfo(
      "This workspace is not a git repository, so there is no history to diff against.\nRun `git init` and commit before letting sheyna edit files to get /diff and easy undo.",
    );
    return;
  }
  const [status, stat] = await Promise.all([
    runGit(workspaceRoot, ["status", "--short"]),
    runGit(workspaceRoot, ["diff", "--stat"]),
  ]);
  const sections: string[] = [];
  const changed = stat.stdout.trim();
  const shortStatus = status.stdout.trim();
  if (changed.length > 0) sections.push(changed);
  if (shortStatus.length > 0) sections.push(`git status --short:\n${shortStatus}`);
  if (sections.length === 0) sections.push("No changes in the workspace.");
  sections.push("Full patch: git diff · undo one file: git checkout -- <file> (discards all changes to it)");
  ui.printSection("Workspace changes", sections.join("\n\n"));
}

async function runCli(promptParts: string[], opts: CliOptions): Promise<number> {
  const workspaceRoot = process.cwd();
  let ui: Ui = new Ui({
    verbose: opts.verbose,
    quiet: opts.quiet,
    color: opts.color === false ? false : undefined,
  });
  const parsedMode = opts.mode !== undefined ? parseMode(opts.mode) : opts.yes ? "auto" : "edit";
  if (parsedMode === null) {
    ui.printError('Unknown --mode "' + String(opts.mode) + '". Use one of: ' + MODE_NAMES.join(", ") + ".");
    return 1;
  }
  const initialMode: PermissionMode = parsedMode;
  const parsedEffort = opts.effort !== undefined ? parseEffort(opts.effort) : "medium";
  if (parsedEffort === null) {
    ui.printError('Unknown --effort "' + String(opts.effort) + '". Use one of: ' + EFFORT_LEVELS.join(", ") + ".");
    return 1;
  }
  const initialEffort: EffortLevel = parsedEffort;
  const stdinIsTty = Boolean((process.stdin as NodeJS.ReadStream & { isTTY?: boolean }).isTTY);
  const stdoutIsTty = Boolean((process.stdout as NodeJS.WriteStream & { isTTY?: boolean }).isTTY);
  const interactive = opts.bridge === true || (promptParts.length === 0 && (opts.interactive || stdinIsTty));

  let promptText = promptParts.join(" ").trim();
  if (!interactive && promptParts.length === 0) {
    promptText = (await readAllStdin()).trim();
    if (promptText.length === 0) {
      ui.printError(
        "No prompt given. Pass a prompt, pipe one on stdin, or run sheyna in a terminal for an interactive session.",
      );
      return 1;
    }
  }

  // TUI sessions live in the background daemon by default so closing the
  // terminal only detaches; --no-daemon / SHEYNA_NO_DAEMON=1 keeps it here.
  if (
    interactive &&
    opts.tui === true &&
    opts.bridge !== true &&
    stdinIsTty &&
    stdoutIsTty &&
    opts.daemon !== false &&
    envVar(process.env, "NO_DAEMON") !== "1"
  ) {
    const { runDaemonTui } = await import("./daemon-tui.js");
    const outcome = await runDaemonTui({
      version: pkg.version,
      ...(opts.verbose ? { verbose: true } : {}),
      ...(opts.quiet ? { quiet: true } : {}),
      ...(opts.color === false ? { color: false } : {}),
      ...(opts.resume !== undefined ? { resume: opts.resume } : {}),
      ...(opts.continue === true ? { continue: true } : {}),
      ...(opts.daemonSession !== undefined ? { daemonSession: opts.daemonSession } : {}),
      args: process.argv.slice(2),
    });
    if (outcome.kind === "done") return outcome.code;
    if (outcome.kind === "error") {
      ui.printError(outcome.message);
      return 1;
    }
    if (outcome.warning !== undefined) ui.printWarning(outcome.warning);
  }

  const paths = getConfigPaths();
  let reader: PromptReader | null = null;
  let tuiApp: TuiApp | null = null;
  let bridge: Bridge | null = null;
  if (opts.tui === true) {
    if (!interactive) {
      ui.printWarning("--tui needs an interactive session; ignoring it.");
    } else if (!stdinIsTty || !stdoutIsTty) {
      ui.printWarning("--tui needs an interactive terminal (stdin and stdout); using the line-based session instead.");
    }
  }
  if (interactive) {
    const history = await loadHistory(paths);
    if (opts.bridge === true) {
      bridge = openBridge({ history, verbose: opts.verbose, version: pkg.version });
      ui = bridge.ui;
      reader = bridge.reader;
    } else if (opts.tui === true && stdinIsTty && stdoutIsTty) {
      try {
        const { openTuiSession } = await import("./tui.js");
        tuiApp = await openTuiSession({
          history,
          verbose: opts.verbose,
          quiet: opts.quiet,
          color: opts.color === false ? false : undefined,
          title: "sheyna",
          version: pkg.version,
        });
        ui = tuiApp.ui;
        reader = tuiApp.reader;
      } catch (err) {
        tuiApp = null;
        ui.printWarning("Could not start the TUI (" + errorText(err) + "); using the line-based session instead.");
      }
    }
    if (reader === null) reader = new LineReader({ output: process.stderr, history });
    // Only at a real terminal; SHEYNA_NOTIFY=off silences it.
    // A graphical client is only notified while its window is in the background.
    const graphical = bridge;
    if ((stdinIsTty || graphical !== null) && envVar(process.env, "NOTIFY") !== "off") {
      notifyOnPrompts(reader, (message) => {
        if (graphical === null || !graphical.focused) sendNotification(message);
      });
    }
  }
  // In the desktop bridge and TUI the chrome/sidebar already shows provider and model,
  // so retries stay out of the chat timeline.
  const quietLimits = bridge !== null || tuiApp !== null;
  let temporaryReader = false;
  let saveChain: Promise<void> = Promise.resolve();

  try {
    // ---- provider, client and model catalogue ------------------------------
    const stored = await loadConfig(paths);
    const startupEnv = opts.provider !== undefined && opts.provider.trim().length > 0 ? { ...process.env, SHEYNA_PROVIDER: opts.provider.trim() } : process.env;
    let provider: ResolvedProvider | null = resolveProvider(startupEnv, stored);
    const bridgeMode = opts.bridge === true;
    if (provider === null && !bridgeMode) {
      if (reader === null && stdinIsTty) {
        reader = new LineReader({ output: process.stderr });
        temporaryReader = true;
      }
      if (reader === null) {
        ui.printError(noProviderMessage(paths.file));
        return 1;
      }
      provider = await configureProvider(ui, reader, paths, { activate: true });
      if (provider === null) return 1;
    }
    let client: ChatClient | null = provider !== null ? makeClient(provider) : null;
    let activeProviderName: string | null = provider?.savedName ?? null;
    let listed: { models: ModelInfo[]; error: unknown | null } = { models: [], error: null };
    if (provider !== null && client !== null) {
      listed = await listModelsFor(provider, client);
      if (listed.error instanceof ApiError && listed.error.kind === "auth" && !bridgeMode && interactive && reader !== null) {
        if (!quietLimits) ui.printWarning("The API key for " + provider.name + " was rejected.");
        const updated = await rekeyProviderInteractive(ui, reader, paths, provider);
        if (updated !== null) {
          provider = updated;
          client = makeClient(provider);
          listed = await listModelsFor(provider, client);
        }
      }
      if (listed.error instanceof ApiError && listed.error.kind === "auth" && !bridgeMode) {
        ui.printError(describeApiError(listed.error, { models: listed.models }));
        return 1;
      }
      if (listed.error !== null) {
        ui.printWarning(
          "Could not list models from " + provider.baseUrl + " (" + (describeApiError(listed.error).split("\n")[0] ?? "unknown error") + ").",
        );
      }
    }
    let modelCatalog: ModelInfo[] = listed.models;
    const requestedModel = opts.model?.trim() ?? provider?.model?.trim() ?? "";
    let activeModel =
      requestedModel.length > 0
        ? requestedModel
        : provider !== null
          ? (pickDefaultModel(provider.kind, modelCatalog) ?? (provider.kind === "sarvam" ? DEFAULT_SARVAM_MODEL : ""))
          : "";
    if (activeModel.length === 0 && provider !== null && !bridgeMode) {
      ui.printError("No model selected. Pass --model <id> or set SHEYNA_MODEL.");
      return 1;
    }
    const requireClient = (): ChatClient => {
      if (client === null) throw new Error("No model provider is configured. Add one in Settings or with /provider add.");
      return client;
    };
    /** Bumped when the user picks a model while a reply is in flight. */
    let modelRevision = 0;

    if (temporaryReader && reader !== null) {
      reader.close();
      reader = null;
      temporaryReader = false;
    }

    // ---- harness -----------------------------------------------------------
    const store = new Map<string, unknown>();
    const recorder = opts.record !== undefined && opts.record.length > 0 ? new StreamRecorder(opts.record) : null;
    if (recorder !== null) {
      ui.printInfo("Recording raw reply streams to " + recorder.dir + ". They contain the model's replies (including any code or file excerpts); review them before sharing.");
    }
    let quitRequested = false;
    let controller: AbortController | null = null;
    let turnTouchedFiles = false;
    let diffHintShown = false;
    /**
     * Signal of the exec script currently running: aborted by a turn interrupt,
     * by the script timing out, or when the script ends. Tools wait on this so
     * an approval prompt can never outlive the script that asked for it.
     */
    let execSignal: AbortSignal | null = null;
    /** Pause/resume handle for the running script's wall-clock timeout. */
    let execTimeout: ExecTimeoutControl | null = null;
    const getSignal = (): AbortSignal | undefined => execSignal ?? controller?.signal;

    // ---- permission mode, thinking and effort (changed at runtime with /mode, /thinking, /effort) ----
    let mode: PermissionMode = initialMode;
    let thinking = opts.thinking === true;
    let effort: EffortLevel = initialEffort;
    /** What the current conversation was last told. Differences are sent as a notice ahead of the next message. */
    let toldMode: PermissionMode = initialMode;
    let toldEffort: EffortLevel = initialEffort;
    /** AGENTS.md / CLAUDE.md as last read; goes into the instructions of each new conversation. */
    const initialSkills = await loadSkills(workspaceRoot, paths.home);
    let skills: Skill[] = initialSkills.skills;
    for (const w of initialSkills.warnings) ui.printWarning(w);
    const initialProject = await loadProjectInstructions(workspaceRoot, paths.home, skillCatalog(skills));
    let project: ProjectInstructions | null = initialProject.project;
    /** Hash of the project instructions the current conversation was last told about. */
    let toldProject = project?.hash ?? "";
    /** allow / ask / deny rules from ~/.sheyna/permissions.json and the workspace (see /rules). */
    const initialRules = await loadRules(workspaceRoot, paths.home);
    let rules: RuleSet = initialRules.rules;
    let ruleFiles: string[] = initialRules.files;
    /** Markdown slash commands from ~/.sheyna/commands and .sheyna/commands (see /commands). */
    const initialCommands = await loadCustomCommands(workspaceRoot, paths.home);
    /** Skills are also slash commands, unless a command already has the name. */
    const withSkills = (commands: readonly CustomCommand[]): Map<string, CustomCommand> => {
      const map = new Map<string, CustomCommand>(commands.map((c) => [c.name, c]));
      for (const skill of skills) {
        if (map.has(skill.name) || BUILTIN_COMMAND_NAMES.includes(skill.name)) continue;
        map.set(skill.name, {
          name: skill.name,
          description: skill.description,
          argumentHint: "",
          template: skill.body,
          source: skill.dir.startsWith(workspaceRoot) ? "project" : "global",
          file: path.join(skill.dir, "SKILL.md"),
          truncated: false,
        });
      }
      return map;
    };
    let customCommands = withSkills(initialCommands.commands);
    /** Commands that come from command files, not skills (those are listed by /skills). */
    const fileCommands = (): CustomCommand[] =>
      [...customCommands.values()]
        .filter((c) => path.basename(c.file) !== "SKILL.md")
        .sort((a, b) => a.name.localeCompare(b.name));
    /** Workspace snapshots for /undo and /redo (interactive sessions only). */
    const snapshots: SnapshotStore | null = interactive ? await SnapshotStore.open({ workspaceRoot, home: paths.home }) : null;
    /** Files queued for the next user message (--attach, /attach); consumed by sendPreparedMessage. */
    let queuedAttachments: string[] = [...(opts.attach ?? [])];

    const grants = noGrants();
    const startMode = mode;
    const modeFromFlags = opts.mode !== undefined || opts.yes === true;
    let savePermissions = (): void => {};
    const approver = createShellApprover({
      grants,
      onGrant: () => savePermissions(),
      autoApprove: () => mode === "auto",
      shellVerdict: (command) => evaluateShell(rules, command),
      reader,
      ui,
      cwd: workspaceRoot,
      getSignal,
      // Time spent reading the approval prompt does not count against the
      // script's timeout.
      onWaitStart: () => execTimeout?.pause(),
      onWaitEnd: () => execTimeout?.resume(),
      onQuit: () => {
        quitRequested = true;
        controller?.abort();
      },
    });

    const writeApprover = createWriteApprover({
      grants,
      onGrant: () => savePermissions(),
      reader,
      ui,
      getSignal,
      onWaitStart: () => execTimeout?.pause(),
      onWaitEnd: () => execTimeout?.resume(),
      onQuit: () => {
        quitRequested = true;
        controller?.abort();
      },
    });

    const askUser = createUserAsker({
      reader,
      ui,
      getSignal,
      // Time the user spends reading and answering a question does not count
      // against the script's timeout.
      onWaitStart: () => execTimeout?.pause(),
      onWaitEnd: () => execTimeout?.resume(),
    });

    /**
     * `tools.agent.run` implementation: a fresh conversation with its own
     * message history and its own store, using the
     * same host tools (minus `agent`, so sub-agents cannot recurse), permission
     * wrapper and timeout, but silent prose (only its final reply comes back).
     * Runs are serialized so nested exec/timeout state and prompts never collide.
     */
    let subagentQueue: Promise<unknown> = Promise.resolve();
    const runSubagentOnce = async (request: SubagentRequest, signal?: AbortSignal): Promise<SubagentResult> => {
      if (signal?.aborted) throw new ToolError("agent.run: interrupted");

      const subagentNamespaces = namespaces.filter((ns) => ns.name !== "agent");
      const subagentTools: RuntimeTools = {};
      for (const [nsName, fns] of Object.entries(runtimeTools)) {
        if (nsName !== "agent") subagentTools[nsName] = fns;
      }
      const notes: string[] = [
        "You are a sub-agent spawned by another sheyna agent for one self-contained task. You have the same tools except tools.agent. When the task is done, finish with a concise plain-text report and no exec block: it is returned to the parent agent, not shown directly to the user.",
      ];
      if (mode !== "edit") notes.push(describeMode(mode));
      if (effort !== "medium") notes.push(effortNote(effort));
      const instructions = buildChatInstructions({
        workspaceRoot,
        namespaces: subagentNamespaces,
        timeoutMs: opts.timeout,
        notes,
        ...(opts.lazyTools === true ? { lazyTools: true } : {}),
        ...(project !== null ? { projectInstructions: project.text } : {}),
      });

      const subMessages: ChatMessage[] = [];
      const subAffinityId = randomUUID();
      const complete = async (req: CompletionRequest): Promise<CompletionResult> => {
        const sig = req.signal;
        let sawDelta = false;
        const userMsg: ChatMessage | null =
          req.toolResults === undefined ? { role: "user", content: userContent(req.prompt, req.images) } : null;
        if (req.toolResults !== undefined) {
          for (const tr of req.toolResults) {
            subMessages.push({ role: "tool", tool_call_id: tr.toolCallId, name: tr.name, content: tr.content });
          }
        }
        const attemptOnce = async (): Promise<CompletionResult> => {
          const base: ChatMessage[] =
            req.instructions !== undefined && subMessages.length === 0
              ? [{ role: "system", content: req.instructions }]
              : [...subMessages];
          const outgoing = userMsg !== null ? [...base, userMsg] : base;
          const rec = recorder !== null ? recorder.begin() : null;
          const effortValue = reasoningEffortFor();
          const maxTokens = outputTokenBudget();
          return requireClient()
            .streamCompletion({
              messages: outgoing,
              model: activeModel,
              sessionId: subAffinityId,
              tools: [EXEC_TOOL],
              ...(maxTokens !== undefined ? { maxTokens } : {}),
              ...(effortValue !== undefined ? { reasoningEffort: effortValue } : {}),
              ...(sig ? { signal: sig } : {}),
              ...(rec !== null ? { onRawEvent: rec.push } : {}),
              ...(req.shouldStop ? { shouldStop: req.shouldStop } : {}),
              onTextDelta: (delta) => {
                sawDelta = true;
                req.onTextDelta?.(delta);
              },
            })
            .finally(() => rec?.end());
        };
        for (let attempt = 0; ; attempt++) {
          sawDelta = false;
          try {
            const result = await attemptOnce();
            if (req.instructions !== undefined && subMessages.length === 0) {
              subMessages.push({ role: "system", content: req.instructions });
            }
            if (userMsg !== null) subMessages.push(userMsg);
            subMessages.push(assistantChatMessage(result));
            if (result.usage !== null) lastUsage = result.usage;
            return result;
          } catch (err) {
            const delay = !sawDelta && !sig?.aborted ? retryDelayMs(err, attempt) : null;
            if (delay === null || attempt >= MAX_REQUEST_ATTEMPTS - 1) throw err;
            await abortableSleep(delay, sig);
          }
        }
      };

      let currentReply = "";
      const subUi: TurnUi = {
        onRequestStart: () => {
          currentReply = "";
        },
        onTextDelta: (delta) => {
          currentReply += delta;
        },
        onWarning: (message) => ui.printWarning("sub-agent: " + message),
        onInfo: (message) => ui.printInfo("sub-agent: " + message),
      };

      // One store per sub-agent conversation: shared across its exec calls and
      // separate from the parent's store.
      const subStore = new Map<string, unknown>();
      const runSubExec = async (code: string, execAbort?: AbortSignal): Promise<ExecResult> => {
        const execController = new AbortController();
        const onOuterAbort = () => execController.abort();
        if (execAbort?.aborted) execController.abort();
        else execAbort?.addEventListener("abort", onOuterAbort, { once: true });
        const thisSignal = execController.signal;
        const prevSignal = execSignal;
        const prevTimeout = execTimeout;
        execSignal = thisSignal;
        try {
          return await runExecSandbox(code, {
            tools: subagentTools,
            store: subStore,
            describeTool: (name) => describeToolDeclarations(subagentNamespaces, name),
            timeoutMs: opts.timeout,
            signal: thisSignal,
            onTimeoutControl: (control) => {
              execTimeout = control;
            },
            onTimeout: () => {
              killActiveShellCommands();
              execController.abort();
            },
            onAbort: () => killActiveShellCommands(),
            onEvent: (event) => {
              if (event.type === "log") {
                ui.printLog(event.line);
              } else if (event.type === "tool-end") {
                if ((event.name === "fs.editFile" || event.name === "fs.writeFile") && event.ok) {
                  turnTouchedFiles = true;
                }
                const trace = formatToolTrace(event);
                sessionLog({ type: "tool", ok: trace.ok, text: clipText(trace.text, 300), ...(trace.diff ? { diff: trace.diff } : {}) });
                ui.printToolTrace(trace);
              }
            },
          });
        } finally {
          execAbort?.removeEventListener("abort", onOuterAbort);
          if (execSignal === thisSignal) execSignal = prevSignal;
          execTimeout = prevTimeout;
        }
      };

      // Model round-trips of the sub-agent should not eat the outer script's
      // wall-clock timeout while it waits on `agent.run`.
      const outerTimeout = execTimeout;
      outerTimeout?.pause();
      try {
        let summary: TurnSummary;
        try {
          summary = await runTurn({
            complete,
            prompt: request.prompt,
            instructions,
            firstMessage: true,
            maxTurns: request.maxTurns,
            runExec: runSubExec,
            ui: subUi,
            ...(signal ? { signal } : {}),
            onPendingResults: () => {},
            ...(opts.stopAtExec === true ? { stopAtFirstExec: true } : {}),
          });
        } catch (err) {
          if (
            signal?.aborted ||
            (err instanceof ApiError && err.kind === "aborted") ||
            (err instanceof Error && err.name === "AbortError")
          ) {
            throw new ToolError("agent.run: interrupted");
          }
          throw new ToolError("agent.run: sub-agent failed: " + describeApiError(err));
        }
        return {
          text: currentReply.trim(),
          stopReason: summary.stopReason,
          requests: summary.requests,
          execCalls: summary.execCalls,
        };
      } finally {
        outerTimeout?.resume();
      }
    };
    const runSubagent: RunSubagent = (request, signal) => {
      const result = subagentQueue.then(() => runSubagentOnce(request, signal));
      subagentQueue = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    };

    const isPathReadDenied = async (relPath: string): Promise<boolean> =>
      (await isReadPathDenied(workspaceRoot, rules, relPath, "git.diff"))?.action === "deny";
    const namespaces = buildNamespaces({
      workspaceRoot,
      skills: () => skills,
      approveShell: approver,
      onShellOutput: (chunk) => ui.showOutput(chunk),
      askUser,
      runSubagent,
      getSignal,
      isPathDenied: isPathReadDenied,
    });
    const runtimeTools = applyPermissions(buildRuntimeTools(namespaces), {
      getMode: () => mode,
      approveWrite: writeApprover,
      workspaceRoot,
      getRules: () => rules,
    });
    /** Rebuilt for every new conversation so it reflects the mode and effort in force at that moment. */
    const buildInstructions = (): string => {
      const notes: string[] = [];
      if (mode !== "edit") notes.push(describeMode(mode));
      if (effort !== "medium") notes.push(effortNote(effort));
      return buildChatInstructions({
        workspaceRoot,
        namespaces,
        timeoutMs: opts.timeout,
        notes,
        ...(opts.lazyTools === true ? { lazyTools: true } : {}),
        ...(project !== null ? { projectInstructions: project.text } : {}),
      });
    };

    const chromeProvider = (): string => {
      if (provider === null) return "";
      const label = provider.kind === "sarvam" ? "Sarvam AI" : hostOf(provider.baseUrl);
      return provider.name === "environment" ? label : provider.name + " · " + label;
    };
    const currentModelInfo = (): ModelInfo | undefined => modelInfoOf(modelCatalog, activeModel);
    /** Output token budget for a request: profile override, then model metadata. */
    const outputTokenBudget = (): number | undefined => provider?.maxTokens ?? currentModelInfo()?.maxTokens;
    /** reasoning_effort to send when the user turned thinking on; undefined means omit it. */
    const reasoningEffortFor = (): string | undefined => {
      if (!thinking) return undefined;
      const info = currentModelInfo();
      if (info?.reasoning !== undefined) return effortForModel(effort, info);
      if (provider?.kind === "sarvam") return undefined;
      return effort;
    };
    const userContent = (prompt: string, images?: readonly PreparedAttachment[]): string | ChatContentPart[] => {
      const usable = (images ?? []).filter((img) => img.kind === "image" && img.dataBase64 !== undefined);
      if (usable.length === 0) return prompt;
      const parts: ChatContentPart[] = [{ type: "text", text: prompt }];
      for (const img of usable) {
        parts.push({ type: "image_url", image_url: { url: `data:${img.mimeType};base64,${img.dataBase64 ?? ""}` } });
      }
      return parts;
    };

    const runExec = async (code: string, signal?: AbortSignal): Promise<ExecResult> => {
      // Each script gets its own abort signal, forwarded from the turn signal.
      // It is also aborted when the turn's script times out and when the script
      // finishes, so pending approval prompts and commands it started without
      // awaiting are cancelled instead of lingering on the shared reader.
      const execController = new AbortController();
      const onTurnAbort = () => execController.abort();
      if (signal?.aborted) execController.abort();
      else signal?.addEventListener("abort", onTurnAbort, { once: true });
      const thisSignal = execController.signal;
      let timeoutControl: ExecTimeoutControl | null = null;
      execSignal = thisSignal;
      try {
        return await runExecSandbox(code, {
          tools: runtimeTools,
          store,
          describeTool: (name) => describeToolDeclarations(namespaces, name),
          timeoutMs: opts.timeout,
          signal: thisSignal,
          onTimeoutControl: (control) => {
            timeoutControl = control;
            execTimeout = control;
          },
          onTimeout: () => {
            killActiveShellCommands();
            execController.abort();
          },
          onAbort: () => killActiveShellCommands(),
          onEvent: (event) => {
            if (event.type === "log") {
              ui.printLog(event.line);
            } else if (event.type === "tool-end") {
              if ((event.name === "fs.editFile" || event.name === "fs.writeFile") && event.ok) {
                turnTouchedFiles = true;
              }
              const trace = formatToolTrace(event);
              sessionLog({ type: "tool", ok: trace.ok, text: clipText(trace.text, 300), ...(trace.diff ? { diff: trace.diff } : {}) });
              ui.printToolTrace(trace);
            }
          },
        });
      } finally {
        signal?.removeEventListener("abort", onTurnAbort);
        if (execSignal === thisSignal) execSignal = null;
        if (timeoutControl !== null && execTimeout === timeoutControl) execTimeout = null;
        // The script is over: cancel anything it left waiting (an un-awaited
        // shell.run approval, for example).
        execController.abort();
      }
    };

    // ---- conversation state ------------------------------------------------
    /** Model-visible message history of the active conversation, sent in full to the stateless chat completions API. */
    let messages: ChatMessage[] = [];
    /** Stable id for providers that support session affinity across turns (Sarvam x-session-affinity). */
    let affinityId: string = randomUUID();
    /** Characters sent and received in the current conversation; the basis of the context estimate. */
    let contextChars = 0;
    /** Monotonic sequence for local exchanges in this session. */
    let threadSeq = 0;
    let lastUsage: TokenUsage | null = null;
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let createdThisTurn = false;
    let anyCompletedThisTurn = false;
    /** Exec results produced but not yet accepted by the model. */
    let pendingExec: ExecOutcome[] = [];
    /** The error that ended the last turn, if any. */
    let lastTurnError: unknown = null;
    /** Exchanges of the current conversation (for the /new carry-over summary). */
    let exchanges: ConversationExchange[] = [];
    /** Summary waiting to be prepended to the next user message. */
    let carryOver: string | null = null;
    /** Summary shared by every fresh conversation in the current generation (after /compact or /new). */
    let generationSeed: string | null = null;
    let currentReply = "";

    const historyChars = (list: readonly ChatMessage[]): number => {
      let total = 0;
      for (const m of list) {
        if (typeof m.content === "string") total += m.content.length;
        else if (Array.isArray(m.content)) {
          for (const part of m.content) if (part.type === "text") total += part.text.length;
        }
        if (m.tool_calls !== undefined) {
          for (const call of m.tool_calls) total += call.function.name.length + call.function.arguments.length;
        }
      }
      return total;
    };
    const persistMessages = async (): Promise<void> => {
      if (sessions === null || writer === null || !sessionOnDisk) return;
      await sessions.writeMessages(writer.id, messages);
    };

    // ---- local session transcript (--continue, --resume, /sessions, /resume) ----
    const sessions = opts.session === false ? null : SessionStore.forHome(paths.home, workspaceRoot);
    let writer: SessionWriter | null = sessions !== null ? sessions.create(activeModel) : null;
    const SESSION_DAY_MS = 86_400_000;
    /** List saved sessions, first applying the configured auto-settle delay to inactive ones. */
    const listSessions = async (limit = 60, everyWorkspace = true, autoSettle = true): Promise<SessionSummary[]> => {
      if (sessions === null) return [];
      if (autoSettle) {
        const settings = await loadSessionSettings(paths).catch(() => ({ autoSettleDays: DEFAULT_AUTO_SETTLE_DAYS }));
        if (settings.autoSettleDays > 0) {
          await sessions.autoSettle(
            settings.autoSettleDays * SESSION_DAY_MS,
            Date.now(),
            writer !== null ? [writer.id] : [],
          );
        }
      }
      return sessions.list(limit, everyWorkspace);
    };
    /** Active local session title (explicit rename, else first user message). */
    let localTitle = "";
    const sessionLog = (event: SessionEvent): void => {
      writer?.append(event);
    };
    /** True once the active session has a file, so changing a setting never creates an empty one. */
    let sessionOnDisk = false;
    const drafts = tuiApp !== null ? draftStore(paths.home) : null;
    const syncDraft = (): void => {
      if (drafts === null || tuiApp === null) return;
      tuiApp.reader.useDraft(drafts, {
        sessionId: writer?.id ?? null,
        saved: sessionOnDisk,
        workspace: workspaceRoot,
      });
    };
    savePermissions = (): void => {
      sessionLog({ type: "permissions", mode, ...grants, prefixes: [...grants.prefixes] });
    };
    const saveState = (): void => {
      sessionOnDisk = true;
      syncDraft();
      if (mode !== startMode || grants.allShell || grants.allWrites || grants.prefixes.length > 0) savePermissions();
      sessionLog({
        type: "state",
        model: activeModel,
        provider: activeProviderName ?? provider?.name ?? "",
        pending: pendingExec,
        carryOver,
        ...(generationSeed !== null ? { generationSeed } : {}),
        mode: toldMode,
        effort: toldEffort,
        project: toldProject,
        contextChars,
        threadSeq,
        affinityId,
        totalPromptTokens,
        totalCompletionTokens,
      });
    };
    /** Make a saved session the active one: restore its message history and state. */
    const attachSession = async (loaded: LoadedSession, restoreModel: boolean): Promise<void> => {
      checkpoints = [];
      const state = loaded.parsed.state;
      localTitle = loaded.parsed.title;
      shellNotes = [];
      const rawExchanges = loaded.parsed.exchanges.slice(-20);
      let maxSeq = 0;
      exchanges = rawExchanges.map((e, i) => {
        const seq = typeof e.seq === "number" && Number.isFinite(e.seq) && e.seq >= 0 ? e.seq : i + 1;
        if (seq > maxSeq) maxSeq = seq;
        return { user: e.user, assistant: e.assistant, seq };
      });
      threadSeq = Math.max(state?.threadSeq ?? 0, maxSeq);
      pendingExec = state !== null ? [...state.pending] : [];
      carryOver = state !== null ? state.carryOver : null;
      generationSeed = state?.generationSeed ?? null;
      messages = sessions !== null ? await sessions.readMessages(loaded.id) : [];
      affinityId = state?.affinityId ?? randomUUID();
      contextChars = state?.contextChars ?? historyChars(messages);
      totalPromptTokens = state?.totalPromptTokens ?? 0;
      totalCompletionTokens = state?.totalCompletionTokens ?? 0;
      lastUsage = null;
      const restoredConversation = messages.length > 0;
      if (!restoredConversation && carryOver === null) carryOver = buildCarryOverSummary(exchanges);
      if (restoreModel && state !== null && state.model.length > 0) {
        activeModel = state.model;
        if (!modelCatalog.some((m) => m.id === activeModel)) modelCatalog = [...modelCatalog, enrichModel(provider?.kind ?? "openai-compatible", { id: activeModel })];
      }
      if (sessions !== null && loaded.parsed.settled) await sessions.settle(loaded.id, false);
      writer = sessions !== null ? sessions.open(loaded.id) : null;
      sessionOnDisk = true;
      syncDraft();
      store.clear();
      // Each session has its own approvals, and they only apply in the workspace where they were given.
      const here = loaded.parsed.header !== null && sameWorkspace(loaded.parsed.header.workspace, workspaceRoot);
      const saved = here ? loaded.parsed.permissions : undefined;
      Object.assign(grants, noGrants(), saved ? { allShell: saved.allShell, allWrites: saved.allWrites, prefixes: [...saved.prefixes] } : {});
      // --mode and --yes win over the saved mode when resuming at startup.
      if (!(restoreModel && modeFromFlags)) {
        mode = parseMode(saved?.mode ?? "") ?? startMode;
        ui.updateChrome({ mode, autoApprove: mode === "auto" });
      }
      bridge?.ui.clear();
      if (interactive) ui.printHistory(loaded.parsed.history);
      const header = loaded.parsed.header;
      if (header !== null && !sameWorkspace(header.workspace, workspaceRoot)) {
        ui.printWarning("This session was recorded in " + header.workspace + ", not here. Tools act on " + workspaceRoot + ".");
      }
      if (restoredConversation) {
        // The conversation knows the settings it was last told, not the ones in force now.
        toldMode = parseMode(state?.mode ?? "") ?? "edit";
        toldEffort = parseEffort(state?.effort ?? "") ?? "medium";
        toldProject = state?.project ?? "";
      } else {
        toldMode = mode;
        toldEffort = effort;
        toldProject = project?.hash ?? "";
      }
      if (bridge === null) ui.printInfo("Session resumed.", { force: true });
      if (pendingExec.length > 0) {
        ui.printInfo(
          pendingExec.length + " unsent exec result" + (pendingExec.length === 1 ? "" : "s") + " kept; they go to the model with your next message.",
          { force: true },
        );
      }
      ui.updateChrome({ model: activeModel, contextPercent: contextPercent(), provider: chromeProvider() });
    };

    /** Prose of the reply being streamed, saved to the session when it ends. */
    let replySegment = "";

    const uiHandlers: TurnUi = {
      onRequestStart: () => ui.startSpinner("Connecting to " + (provider !== null ? providerDisplayName(provider) : "provider"), { hint: "Esc to interrupt", hintDelaySeconds: 3 }),
      onRequestEnd: () => {
        ui.stopSpinner();
      },
      onAssistantStart: () => {
        ui.stopSpinner();
      },
      onTextDelta: (delta) => {
        currentReply += delta;
        replySegment += delta;
        ui.writeText(delta);
      },
      onAssistantEnd: () => {
        const text = replySegment.trim();
        replySegment = "";
        if (text.length > 0) sessionLog({ type: "assistant", text });
        ui.ensureNewline();
      },
      onExecStart: (code) => {
        sessionLog({ type: "exec", code: clipText(code, EXEC_CODE_CLIP) });
        ui.stopSpinner();
        ui.ensureNewline();
        ui.printExec(code);
        ui.startSpinner("Running exec", { hint: "Esc to interrupt", hintDelaySeconds: 0 });
      },
      onExecEnd: (result) => {
        sessionLog({ type: "exec_result", ok: !result.isError, ms: result.durationMs, output: clipText(result.isError ? (result.error ?? "") + "\n" + result.output : result.output, EXEC_OUTPUT_CLIP) });
        ui.stopSpinner();
        ui.printExecResult(result);
      },
      onWarning: (message) => ui.printWarning(message),
      onInfo: (message) => ui.printInfo(message),
      onTurnEnd: (summary) => {
        ui.printTurnSummary(summary, activeModel);
        ui.updateChrome({ model: activeModel, contextPercent: contextPercent(), thinking, effort, mode });
      },
    };

    const handleMessage = async (text: string, attachmentPaths: string[] = []): Promise<TurnSummary | null> => {
      if (provider === null || client === null) {
        ui.printError("No model provider is configured. Add one in Settings or with /provider add.");
        return null;
      }
      const turnController = new AbortController();
      controller = turnController;
      createdThisTurn = false;
      anyCompletedThisTurn = false;
      lastTurnError = null;
      turnTouchedFiles = false;
      /** Messages the user typed during this turn that were handed to the model mid-task. */
      const steered: string[] = [];
      const steer = (): string[] => {
        const lines = (reader?.takeQueued(canSteer) ?? []).map((l) => l.trim()).filter((l) => l.length > 0);
        for (const line of lines) {
          steered.push(line);
          sessionLog({ type: "user", text: line, steered: true });
          ui.printInfo("Sent to the model mid-task: " + clipText(line.replace(/\s+/g, " "), 80), { force: true });
        }
        return lines;
      };
      currentReply = "";
      const modelAtStart = currentModelInfo();
      let preparedAttachments: PreparedAttachments = { included: [], images: [], warnings: [] };
      if (attachmentPaths.length > 0) {
        try {
          preparedAttachments = await prepareAttachments(attachmentPaths, {
            cwd: workspaceRoot,
            imagesSupported: modelAtStart?.supportsImages !== false,
            ...(modelAtStart !== undefined ? { model: activeModel } : {}),
          });
        } catch (err) {
          ui.printWarning("Could not prepare attachments: " + errorText(err));
        }
        for (const warning of preparedAttachments.warnings) ui.printWarning(warning);
        for (const item of preparedAttachments.included) ui.printInfo(formatAttachmentLine(item));
      }
      sessionLog({
        type: "user",
        text,
        ...(preparedAttachments.included.length > 0
          ? { attachments: preparedAttachments.included.map((item) => item.path) }
          : {}),
      });
      if (localTitle === "") localTitle = sessionTitle(text);
      if (writer !== null) {
        sessionOnDisk = true;
        syncDraft();
      }
      // A new session must show in the client's list now, not when the reply ends.
      if (bridge !== null) {
        await writer?.flush();
        bridge.publishCatalog();
      }
      const firstMessage = messages.length === 0;
      createdThisTurn = firstMessage;
      const usedCarryOver = carryOver !== null;
      const notices: string[] = [];
      if (!firstMessage) {
        if (mode !== toldMode) notices.push(modeNotice(mode));
        if (effort !== toldEffort) notices.push(effortNotice(effort));
        if ((project?.hash ?? "") !== toldProject) notices.push(projectNotice(project));
      }
      const baseForTurn = usedCarryOver ? `${carryOver}\n\n${text}` : text;
      const sentShellNotes = shellNotes.length;
      const attachedBlocks = preparedAttachments.included
        .filter((item) => item.kind === "text")
        .map((item) => formatAttachedText(item))
        .join("\n\n");
      const promptParts = [...notices, ...shellNotes, baseForTurn, ...(attachedBlocks.length > 0 ? [attachedBlocks] : [])];
      const promptForTurn = promptParts.join("\n\n");

      const complete = async (req: CompletionRequest): Promise<CompletionResult> => {
        const signal = req.signal;
        let sawDelta = false;
        const userMsg: ChatMessage | null =
          req.toolResults === undefined ? { role: "user", content: userContent(req.prompt, req.images) } : null;
        if (req.toolResults !== undefined) {
          for (const tr of req.toolResults) {
            messages.push({ role: "tool", tool_call_id: tr.toolCallId, name: tr.name, content: tr.content });
          }
          await persistMessages();
        }

        const attemptOnce = async (): Promise<CompletionResult> => {
          const base: ChatMessage[] =
            req.instructions !== undefined && messages.length === 0
              ? [{ role: "system", content: req.instructions }]
              : [...messages];
          const outgoing = userMsg !== null ? [...base, userMsg] : base;
          const rec = recorder !== null ? recorder.begin() : null;
          const effortValue = reasoningEffortFor();
          const maxTokens = outputTokenBudget();
          return requireClient()
            .streamCompletion({
              messages: outgoing,
              model: activeModel,
              sessionId: affinityId,
              tools: [EXEC_TOOL],
              ...(maxTokens !== undefined ? { maxTokens } : {}),
              ...(effortValue !== undefined ? { reasoningEffort: effortValue } : {}),
              ...(signal ? { signal } : {}),
              ...(rec !== null ? { onRawEvent: rec.push } : {}),
              ...(req.shouldStop ? { shouldStop: req.shouldStop } : {}),
              onMessageStart: () => {
                if (!sawDelta) ui.startSpinner("Model is thinking", { hint: "Esc to interrupt", hintDelaySeconds: 3 });
              },
              onTextDelta: (delta) => {
                if (!sawDelta) {
                  sawDelta = true;
                  ui.startSpinner("Model is writing", { hint: "Esc to interrupt", hintDelaySeconds: 3 });
                }
                req.onTextDelta?.(delta);
              },
            })
            .finally(() => rec?.end());
        };

        for (let attempt = 0; ; attempt++) {
          sawDelta = false;
          try {
            const result = await attemptOnce();
            anyCompletedThisTurn = true;
            if (req.instructions !== undefined && messages.length === 0) {
              messages.push({ role: "system", content: req.instructions });
            }
            if (userMsg !== null) messages.push(userMsg);
            messages.push(assistantChatMessage(result));
            contextChars = historyChars(messages);
            if (result.usage !== null) {
              lastUsage = result.usage;
              totalPromptTokens += result.usage.promptTokens;
              totalCompletionTokens += result.usage.completionTokens;
            }
            await persistMessages();
            return result;
          } catch (err) {
            const delay = !sawDelta && !signal?.aborted ? retryDelayMs(err, attempt) : null;
            if (delay === null || attempt >= MAX_REQUEST_ATTEMPTS - 1) throw err;
            const rateLimited = err instanceof ApiError && err.kind === "rate_limit";
            const label = rateLimited ? "Rate limited - retrying in" : "Connection problem - retrying in";
            const deadline = Date.now() + delay;
            ui.startSpinner(label, {
              detail: () => {
                const secs = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
                return `${secs}s (attempt ${attempt + 2}/${MAX_REQUEST_ATTEMPTS})`;
              },
              hint: "Esc to cancel",
              hintDelaySeconds: 0,
              showElapsed: false,
            });
            try {
              await abortableSleep(delay, signal);
            } finally {
              ui.stopSpinner();
            }
            // Back to the connecting phase for the next attempt.
            ui.startSpinner("Connecting to " + (provider !== null ? providerDisplayName(provider) : "provider"), { hint: "Esc to interrupt", hintDelaySeconds: 3 });
          }
        }
      };

      try {
        const summary = await runTurn({
          complete,
          prompt: promptForTurn,
          instructions: buildInstructions(),
          firstMessage,
          maxTurns: opts.maxTurns,
          runExec,
          steer,
          pending: pendingExec,
          onPendingResults: (outcomes) => {
            pendingExec = outcomes;
          },
          ui: uiHandlers,
          signal: turnController.signal,
          ...(opts.stopAtExec === true ? { stopAtFirstExec: true } : {}),
          ...(preparedAttachments.images.length > 0 ? { images: preparedAttachments.images } : {}),
        });
        shellNotes = shellNotes.slice(sentShellNotes);
        if (usedCarryOver) carryOver = null;
        toldMode = mode;
        toldEffort = effort;
        toldProject = project?.hash ?? "";
        const reply = currentReply.trim();
        if (reply.length > 0) {
          const asked = [text, ...steered].join("\n\n");
          threadSeq += 1;
          exchanges.push({ user: asked, assistant: reply, seq: threadSeq });
          sessionLog({ type: "exchange", user: asked, assistant: reply, seq: threadSeq });
          if (exchanges.length > 20) exchanges = exchanges.slice(-20);
        }
        if (pendingExec.length > 0) {
          ui.printWarning(
            `Stopped with ${pendingExec.length} unsent exec result${pendingExec.length === 1 ? "" : "s"} - type /continue (or send any message) to hand ${pendingExec.length === 1 ? "it" : "them"} back to the model.`,
          );
        } else if (turnTouchedFiles && interactive && ui.tty && !diffHintShown) {
          diffHintShown = true;
          ui.printInfo("Files changed · /diff shows what changed · undo with git checkout -- <file>");
        }
        return summary;
      } catch (err) {
        // The very first request of a new conversation failed: forget the half-built
        // conversation so the next attempt injects the instructions again.
        if (createdThisTurn && !anyCompletedThisTurn) {
          messages = [];
          affinityId = randomUUID();
          contextChars = 0;
        }
        if (turnController.signal.aborted) {
          if (!quitRequested) ui.printWarning("Interrupted.");
          if (pendingExec.length > 0 && !quitRequested) {
            ui.printInfo(formatPendingExecNotice(pendingExec.length));
          }
        } else {
          const rateLimited = err instanceof ApiError && err.kind === "rate_limit";
          if (!(rateLimited && quietLimits)) {
            ui.printError(`\n${describeApiError(err, { models: modelCatalog })}`);
          }
          if (pendingExec.length > 0) {
            ui.printInfo(formatPendingExecNotice(pendingExec.length));
          }
        }
        lastTurnError = err;
        return null;
      } finally {
        controller = null;
        ui.stopSpinner();
        saveState();
      }
    };

    // ---- providers (/provider) --------------------------------------------
    const providerEntries = async (): Promise<ProviderProfile[]> => {
      const cfg = await loadConfig(paths);
      return Object.values(cfg?.providers ?? {}).sort((a, b) => a.name.localeCompare(b.name));
    };

    const resolvedFromProfile = (entry: ProviderProfile): ResolvedProvider => ({
      name: entry.name,
      savedName: entry.name,
      kind: entry.kind,
      baseUrl: entry.baseUrl,
      apiKey: entry.apiKey ?? "",
      models: [...(entry.models ?? [])],
      ...(entry.model !== undefined ? { model: entry.model } : {}),
      ...(entry.maxTokens !== undefined ? { maxTokens: entry.maxTokens } : {}),
      source: "config",
    });

    /** Make a saved profile active, updating the client, model catalogue and saved selection. */
    const applyProviderProfile = async (entry: ProviderProfile, models: ModelInfo[], warnOnSaveFailure = true): Promise<void> => {
      provider = resolvedFromProfile(entry);
      client = makeClient(provider);
      activeProviderName = entry.name;
      modelCatalog = models;
      if (!modelCatalog.some((m) => m.id === activeModel)) {
        const fallback = entry.model ?? pickDefaultModel(entry.kind, modelCatalog);
        if (fallback !== undefined) activeModel = fallback;
      }
      modelRevision += 1;
      try {
        await saveActiveProvider(paths, entry.name);
      } catch {
        if (warnOnSaveFailure) ui.printWarning("Could not save the selected provider for next time.");
      }
      ui.updateChrome({ model: activeModel, contextPercent: contextPercent(), provider: chromeProvider() });
      saveState();
      bridge?.publishCatalog();
    };

    /** Switch the active provider, reload its models and keep the current conversation. */
    const switchProvider = async (target: string): Promise<boolean> => {
      const entry = (await providerEntries()).find((p) => p.name.toLowerCase() === target.toLowerCase());
      if (entry === undefined) {
        ui.printError('No saved provider named "' + target + '". /provider lists them.');
        return false;
      }
      if (entry.name === activeProviderName) {
        ui.printInfo("Already using that provider.", { force: true });
        return false;
      }
      const nextProvider = resolvedFromProfile(entry);
      const nextClient = makeClient(nextProvider);
      const listed = await listModelsFor(nextProvider, nextClient);
      if (listed.error instanceof ApiError && listed.error.kind === "auth") {
        ui.printError(describeApiError(listed.error).split("\n")[0] ?? "The API key was rejected.");
        return false;
      }
      if (listed.error !== null) {
        ui.printWarning(
          "Could not list models from " + entry.baseUrl + " (" + (describeApiError(listed.error).split("\n")[0] ?? "unknown error") + ").",
        );
      }
      await applyProviderProfile(entry, listed.models);
      if (!quietLimits) {
        ui.printInfo(
          "Switched to provider " + entry.name + " (" + (entry.kind === "sarvam" ? "Sarvam AI" : entry.baseUrl) + ").",
          { force: true },
        );
      }
      return true;
    };

    const handleProviderCommand = async (arg: string): Promise<void> => {
      const parts = arg.split(/\s+/).filter((p) => p.length > 0);
      const sub = (parts[0] ?? "").toLowerCase();
      const nameArg = parts[1] ?? "";
      if (sub === "" || sub === "list") {
        ui.printInfo(
          "Current: " +
            (activeProviderName ?? provider?.name ?? "none") +
            (provider !== null ? " · " + (provider.kind === "sarvam" ? "Sarvam AI" : provider.baseUrl) : ""),
          { force: true },
        );
        const entries = await providerEntries();
        if (entries.length === 0) ui.printInfo("No saved providers. Add one with /provider add <name>.", { force: true });
        for (const p of entries) {
          const cur = p.name === activeProviderName ? "  (current)" : "";
          const keyState =
            p.apiKey !== undefined && p.apiKey.length > 0 ? "key saved" : presetFor(p.kind).keyOptional ? "no key" : "no key saved";
          ui.printInfo("  " + p.name + "  " + (p.kind === "sarvam" ? "sarvam" : p.baseUrl) + "  (" + keyState + ")" + cur, { force: true });
        }
        ui.printInfo("/provider use <name> · add <name> [sarvam|openai|<base-url>] · set-key <name> · remove <name>", { force: true });
        return;
      }
      if (sub === "use" || sub === "switch") {
        if (nameArg === "") ui.printError("Usage: /provider use <name>");
        else await switchProvider(nameArg);
        return;
      }
      if (sub === "add") {
        if (reader === null) {
          ui.printError("/provider add needs an interactive session.");
          return;
        }
        const name = nameArg.length > 0 ? nameArg : undefined;
        const existing =
          name !== undefined ? (await providerEntries()).find((p) => p.name.toLowerCase() === name.toLowerCase()) : undefined;
        if (existing !== undefined) {
          ui.printError(
            'Provider "' + existing.name + '" already exists. Use /provider set-key ' + existing.name + " to change its key, or remove it first.",
          );
          return;
        }
        const hint = parts.slice(2).join(" ").trim() || undefined;
        const added = await configureProvider(ui, reader, paths, {
          ...(name !== undefined ? { name } : {}),
          ...(hint !== undefined ? { hint } : {}),
          activate: false,
        });
        if (added === null) return;
        await switchProvider(added.name);
        return;
      }
      if (sub === "set-key" || sub === "key") {
        const name = nameArg.length > 0 ? nameArg : (activeProviderName ?? (provider?.savedName ?? ""));
        if (name === "") {
          ui.printError("Usage: /provider set-key <name>");
          return;
        }
        const entry = (await providerEntries()).find((p) => p.name.toLowerCase() === name.toLowerCase());
        if (entry === undefined) {
          ui.printError('No saved provider named "' + name + '".');
          return;
        }
        if (reader === null) {
          ui.printError("/provider set-key needs an interactive session.");
          return;
        }
        const updated = await rekeyProviderInteractive(ui, reader, paths, {
          name: entry.name,
          savedName: entry.name,
          kind: entry.kind,
          baseUrl: entry.baseUrl,
          apiKey: entry.apiKey ?? "",
          models: [...(entry.models ?? [])],
          ...(entry.model !== undefined ? { model: entry.model } : {}),
          ...(entry.maxTokens !== undefined ? { maxTokens: entry.maxTokens } : {}),
          source: "config",
        });
        if (updated === null) return;
        if (provider?.name === entry.name) {
          provider = updated;
          client = makeClient(updated);
        }
        bridge?.publishCatalog();
        ui.printInfo("Updated the API key for " + entry.name + ".", { force: true });
        return;
      }
      if (sub === "remove" || sub === "rm") {
        if (nameArg === "") {
          ui.printError("Usage: /provider remove <name>");
          return;
        }
        const removed = await removeProvider(paths, nameArg);
        if (removed && activeProviderName === nameArg) {
          activeProviderName = null;
          try {
            await saveActiveProvider(paths, null);
          } catch {
            /* best effort */
          }
        }
        if (removed) {
          bridge?.publishCatalog();
          ui.printInfo("Removed " + nameArg + ". The current session keeps working.", { force: true });
        } else {
          ui.printInfo('No saved provider named "' + nameArg + '".', { force: true });
        }
        return;
      }
      ui.printError("Usage: /provider [list] · use <name> · add <name> [sarvam|openai|<base-url>] · set-key <name> · remove <name>");
    };

    const contextWindowOf = (): number => modelInfoOf(modelCatalog, activeModel)?.contextWindow ?? 200_000;
    const estimatedTokens = (): number => Math.round(contextChars / 3.5);
    const contextPercent = (): number => Math.round((estimatedTokens() / contextWindowOf()) * 100);
    const compactAtPercent = opts.compactAt ?? 70;
    const kTokens = (n: number): string => (n >= 1000 ? String(Math.round(n / 100) / 10) + "k" : String(n));

    /**
     * Ask the model for a handoff summary of the current messages, then reset
     * the conversation: the next message starts fresh, seeded with the summary.
     * If the summary cannot be had, fall back to the local exchange summary.
     */
    const compactConversation = async (auto: boolean): Promise<boolean> => {
      if (messages.length === 0) {
        if (!auto) ui.printInfo("Nothing to compact yet: there is no conversation.", { force: true });
        return false;
      }
      const EXEC_FENCE = new RegExp("^" + "`".repeat(3) + "exec", "m");
      const compactController = new AbortController();
      controller = compactController;
      ui.startSpinner("Summarising the conversation", { hint: "Esc to interrupt", hintDelaySeconds: 3 });
      let written: string | null = null;
      let interrupted = false;
      try {
        const effortValue = reasoningEffortFor();
        const maxTokens = outputTokenBudget();
        const reply = await requireClient().streamCompletion({
          messages: [...messages, { role: "user", content: buildCompactionRequest() }],
          model: activeModel,
          sessionId: affinityId,
          ...(maxTokens !== undefined ? { maxTokens } : {}),
          ...(effortValue !== undefined ? { reasoningEffort: effortValue } : {}),
          signal: compactController.signal,
        });
        const body = reply.text.trim();
        if (body.length > 0 && !EXEC_FENCE.test(body)) written = body;
        else ui.printWarning("The model's summary was empty or tried to run code; using a shorter local summary instead.");
      } catch (err) {
        if (compactController.signal.aborted) interrupted = true;
        else ui.printWarning("Could not get a summary from the model (" + errorText(err) + "); using a shorter local summary instead.");
      } finally {
        controller = null;
        ui.stopSpinner();
      }
      if (interrupted) {
        ui.printWarning("Interrupted. The conversation was not compacted.");
        return false;
      }
      checkpoints = [];
      const summary =
        written !== null ? buildCompactionSummary(written, [...store.keys()]) : buildCarryOverSummary(exchanges);
      if (summary === null) {
        ui.printInfo("Nothing to summarise yet.", { force: true });
        return false;
      }
      const before = contextPercent();
      carryOver = summary;
      generationSeed = summary;
      exchanges = [];
      messages = [];
      affinityId = randomUUID();
      contextChars = 0;
      sessionLog({ type: "compact", summaryChars: summary.length });
      saveState();
      await persistMessages();
      ui.printInfo(
        "Compacted the conversation (it was about " + before + "% full). Your next message starts a new conversation with the summary.",
        { force: true },
      );
      ui.updateChrome({ contextPercent: contextPercent() });
      return true;
    };

    const autoCompactIfNeeded = async (): Promise<void> => {
      if (compactAtPercent <= 0 || messages.length === 0 || pendingExec.length > 0) return;
      const pct = contextPercent();
      if (pct < compactAtPercent) return;
      ui.printInfo("The conversation is about " + pct + "% full; compacting it before your message.", { force: true });
      await compactConversation(true);
    };

    /** Conversation and file state before each message of this run, for /rewind. */
    interface Checkpoint {
      text: string;
      messages: ChatMessage[];
      affinityId: string;
      exchanges: ConversationExchange[];
      pendingExec: ExecOutcome[];
      carryOver: string | null;
      contextChars: number;
      told: { mode: PermissionMode; effort: EffortLevel; project: string };
      snapshot: number | null;
    }
    /** Cleared whenever the session moves to another conversation. */
    let checkpoints: Checkpoint[] = [];

    const rewind = async (arg: string): Promise<void> => {
      if (reader === null || checkpoints.length === 0) {
        ui.printInfo("Nothing to rewind: there are no earlier messages in this conversation from this run.", { force: true });
        return;
      }
      const newestFirst = [...checkpoints].reverse();
      const labels = newestFirst.map((c) => clipText(c.text.replace(/\s+/g, " "), 100));
      let choice: number | null;
      if (/^\d+$/.test(arg)) choice = Number(arg) - 1;
      else if (reader.canPick) choice = await reader.pick("Rewind to just before which message?", labels);
      else {
        labels.forEach((label, i) => ui.printInfo(i + 1 + ". " + label, { force: true }));
        ui.printInfo("/rewind <number> goes back to just before that message.", { force: true });
        return;
      }
      if (choice === null) return;
      const target = newestFirst[choice];
      if (target === undefined) {
        ui.printError("There is no message " + (choice + 1) + ". /rewind lists them.");
        return;
      }
      let restoreFiles = false;
      if (snapshots !== null && target.snapshot !== null && target.snapshot !== snapshots.currentSeq) {
        const answer = await reader.question("  Also put the files back as they were then? y/N › ", { remember: false, kind: "confirm" });
        restoreFiles = answer !== null && /^y(es)?$/i.test(answer.trim());
      }
      const dropped = Math.max(0, exchanges.length - target.exchanges.length);
      messages = [...target.messages];
      affinityId = target.affinityId;
      exchanges = [...target.exchanges];
      pendingExec = [...target.pendingExec];
      carryOver = target.carryOver;
      contextChars = target.contextChars;
      ({ mode: toldMode, effort: toldEffort, project: toldProject } = target.told);
      shellNotes = [];
      checkpoints = checkpoints.slice(0, checkpoints.indexOf(target));
      sessionLog({ type: "rewind", dropped });
      saveState();
      await persistMessages();
      ui.updateChrome({ contextPercent: contextPercent() });
      if (restoreFiles && snapshots !== null && target.snapshot !== null) {
        ui.printInfo(formatSnapshotChange("Restored the files", await snapshots.restore(target.snapshot)), { force: true });
      }
      ui.printInfo("Rewound to before: " + clipText(target.text.replace(/\s+/g, " "), 200), { force: true });
    };

    /** Run one user message; on an auth failure in interactive mode, ask for a new API key and retry once. */
    const sendUserMessage = async (text: string, attachmentPaths: string[] = []): Promise<TurnSummary | null> => {
      lastTurnError = null;
      // Record the workspace before and after the turn so /undo can step back
      // whatever changed (file tools and shell commands alike).
      if (snapshots !== null) await snapshots.capture("before message");
      try {
        await autoCompactIfNeeded();
        if (interactive) {
          checkpoints.push({
            text,
            messages: [...messages],
            affinityId,
            exchanges: [...exchanges],
            pendingExec: [...pendingExec],
            carryOver,
            contextChars,
            told: { mode: toldMode, effort: toldEffort, project: toldProject },
            snapshot: snapshots?.currentSeq ?? null,
          });
        }
        let result = await handleMessage(text, attachmentPaths);
        if (result === null && isAuthError(lastTurnError) && !quitRequested && !bridgeMode && interactive && reader !== null) {
          if (!quietLimits) ui.printWarning("The API key was rejected. Paste a new one to continue.");
          const updated = provider !== null ? await rekeyProviderInteractive(ui, reader, paths, provider) : null;
          if (updated !== null) {
            provider = updated;
            client = makeClient(updated);
            bridge?.publishCatalog();
            result = await handleMessage(text, attachmentPaths);
          }
        }
        return result;
      } finally {
        if (snapshots !== null) await snapshots.capture("after message");
      }
    };

    const handleSnapshotsCommand = async (which: "undo" | "redo"): Promise<void> => {
      if (snapshots === null) {
        ui.printInfo("/" + which + " is only available in interactive sessions.", { force: true });
        return;
      }
      const result = which === "undo" ? await snapshots.undo() : await snapshots.redo();
      ui.printInfo(formatSnapshotChange(which === "undo" ? "Undid the last change" : "Redid the last undone change", result), {
        force: true,
      });
    };

    const handleRulesCommand = async (arg: string): Promise<void> => {
      const wanted = arg.trim().toLowerCase();
      if (wanted === "reload") {
        const loaded = await loadRules(workspaceRoot, paths.home);
        for (const w of loaded.warnings) ui.printWarning(w);
        rules = loaded.rules;
        ruleFiles = loaded.files;
        const own = rules.rules.filter((r) => r.source !== "built-in").length;
        ui.printInfo("Reloaded permission rules: " + own + " rule" + (own === 1 ? "" : "s") + " from " + (ruleFiles.length === 0 ? "no files" : ruleFiles.length + " file" + (ruleFiles.length === 1 ? "" : "s")) + ".", { force: true });
        return;
      }
      if (wanted.length > 0) {
        ui.printWarning("Usage: /rules [reload]");
        return;
      }
      for (const line of formatRules(rules, ruleFiles)) ui.printInfo(line, { force: true });
    };

    /** Expand `@file` mentions, attach files queued for this message, and send it. */
    const sendPreparedMessage = async (raw: string): Promise<TurnSummary | null> => {
      const expanded = await expandFileMentions(raw, {
        workspaceRoot,
        isReadDenied: async (relPath) =>
          (await isReadPathDenied(workspaceRoot, rules, relPath, "@file"))?.action === "deny",
      });
      for (const w of expanded.warnings) ui.printWarning(w);
      for (const m of expanded.included) {
        ui.printInfo(
          "Attached " + m.path + " (" + (m.lines === 1 ? "1 line" : m.lines + " lines") + (m.truncated ? ", truncated" : "") + ")",
        );
      }
      const attached = queuedAttachments;
      queuedAttachments = [];
      return sendUserMessage(expanded.text, attached);
    };

    /** Split command arguments into paths, honouring single or double quotes (for /attach "my notes.md"). */
    const parsePathArgs = (arg: string): string[] => {
      const out: string[] = [];
      let current = "";
      let quote: string | null = null;
      for (let i = 0; i < arg.length; i++) {
        const ch = arg[i]!;
        if (quote !== null) {
          if (ch === quote) quote = null;
          else if (ch === "\\" && i + 1 < arg.length && (arg[i + 1] === quote || arg[i + 1] === "\\")) current += arg[++i]!;
          else current += ch;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (/\s/.test(ch)) {
          if (current.length > 0) {
            out.push(current);
            current = "";
          }
        } else {
          current += ch;
        }
      }
      if (current.length > 0) out.push(current);
      return out;
    };

    const queueAttachment = async (raw: string): Promise<void> => {
      const abs = path.resolve(workspaceRoot, raw);
      const display = displayAttachmentPath(workspaceRoot, abs);
      let stat: import("node:fs").Stats;
      try {
        stat = await fsp.stat(abs);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        ui.printWarning("Cannot attach " + display + ": " + (code === "ENOENT" || code === "ENOTDIR" ? "no such file." : errorText(err)));
        return;
      }
      if (!stat.isFile()) {
        ui.printWarning("Cannot attach " + display + ": it is not a regular file.");
        return;
      }
      if (stat.size > MAX_UPLOAD_BYTES) {
        ui.printWarning(
          "Cannot attach " + display + ": it is " + formatBytes(stat.size) + " (the attachment limit is " + formatBytes(MAX_UPLOAD_BYTES) + ").",
        );
        return;
      }
      const key = (p: string): string => {
        const resolved = path.resolve(workspaceRoot, p);
        return process.platform === "win32" ? resolved.toLowerCase() : resolved;
      };
      if (queuedAttachments.some((p) => key(p) === key(raw))) {
        ui.printInfo(display + " is already queued for your next message.", { force: true });
        return;
      }
      queuedAttachments.push(raw);
      ui.printInfo(
        "Queued " + display + " for your next message (" + queuedAttachments.length + " queued; /attachments lists or clears them).",
        { force: true },
      );
    };

    const handleAttachmentsCommand = (arg: string): void => {
      const wanted = arg.trim().toLowerCase();
      if (wanted === "clear") {
        if (queuedAttachments.length === 0) {
          ui.printInfo("No attachments queued.", { force: true });
          return;
        }
        const n = queuedAttachments.length;
        queuedAttachments = [];
        ui.printInfo("Cleared " + n + " queued attachment" + (n === 1 ? "" : "s") + ".", { force: true });
        return;
      }
      if (wanted.length > 0) {
        ui.printWarning("Usage: /attachments [clear]");
        return;
      }
      if (queuedAttachments.length === 0) {
        ui.printInfo("No attachments queued. Use /attach <path> to add one for your next message.", { force: true });
        return;
      }
      ui.printInfo("Attachments queued for your next message:", { force: true });
      for (const p of queuedAttachments) {
        ui.printInfo("  " + displayAttachmentPath(workspaceRoot, path.resolve(workspaceRoot, p)), { force: true });
      }
    };

    const handleCommandsCommand = (arg: string): void => {
      if (arg.trim().length > 0) {
        ui.printWarning("Usage: /commands");
        return;
      }
      if (fileCommands().length === 0) {
        ui.printInfo(
          "No custom commands. Add markdown files to .sheyna/commands/ (project) or " + paths.home + "/commands/ (global), then /reload or restart.",
          { force: true },
        );
        return;
      }
      ui.printInfo(
        "Custom commands (" + fileCommands().length + "). Type /name args; $ARGUMENTS and $1..$9 in the template are replaced, and @file mentions are attached:",
        { force: true },
      );
      for (const cmd of fileCommands()) {
        ui.printInfo(formatCustomCommand(cmd), { force: true });
      }
    };

    const handleReloadCommand = async (): Promise<void> => {
      const reloadedSkills = await loadSkills(workspaceRoot, paths.home);
      for (const w of reloadedSkills.warnings) ui.printWarning(w);
      skills = reloadedSkills.skills;
      const loaded = await loadProjectInstructions(workspaceRoot, paths.home, skillCatalog(skills));
      for (const w of loaded.warnings) ui.printWarning(w);
      const before = project?.hash ?? "";
      project = loaded.project;
      const loadedCommands = await loadCustomCommands(workspaceRoot, paths.home);
      for (const w of loadedCommands.warnings) ui.printWarning(w);
      customCommands = withSkills(loadedCommands.commands);
      if ((project?.hash ?? "") === before) {
        ui.printInfo(
          project === null
            ? "No project instructions found (AGENTS.md or CLAUDE.md in the workspace, or " + paths.home + "/AGENTS.md)."
            : "Project instructions are unchanged (" + describeProject(project) + ").",
          { force: true },
        );
      } else {
        ui.printInfo(
          project === null
            ? "Project instructions removed. The model is told with your next message."
            : "Reloaded project instructions: " + describeProject(project) + ". The model gets them with your next message.",
          { force: true },
        );
      }
      ui.printInfo(
        "Custom commands: " + loadedCommands.commands.length + " loaded from " + (loadedCommands.files.length === 0 ? "no files" : loadedCommands.files.length + " file" + (loadedCommands.files.length === 1 ? "" : "s")) + ".",
        { force: true },
      );
    };

    const handleModelsCommand = (arg: string): void => {
      const available = modelCatalog;
      const wanted = arg.trim();
      if (wanted.length === 0) {
        if (available.length === 0) {
          ui.printInfo(
            "Current model: " + activeModel + ". The provider did not list models; /models <id> sets one.",
            { force: true },
          );
          return;
        }
        ui.printInfo("Models available (current: " + activeModel + "). /models <number or id> switches:", { force: true });
        available.forEach((m, i) => {
          const ctx = m.contextWindow !== undefined ? "  " + Math.round(m.contextWindow / 1000) + "k context" : "";
          const cur = m.id === activeModel ? "  (current)" : "";
          ui.printInfo(String(i + 1).padStart(2) + ". " + m.id + "  " + m.name + ctx + cur, { force: true });
        });
        return;
      }
      const lower = wanted.toLowerCase();
      let match: (typeof available)[number] | undefined;
      if (/^\d{1,2}$/.test(wanted)) {
        match = available[Number(wanted) - 1];
      } else {
        match =
          available.find((m) => m.id === wanted) ??
          available.find((m) => m.id.toLowerCase() === lower) ??
          available.find((m) => m.name.toLowerCase() === lower);
        if (match === undefined) {
          const partial = available.filter((m) => m.id.toLowerCase().includes(lower) || m.name.toLowerCase().includes(lower));
          if (partial.length === 1) match = partial[0];
        }
      }
      if (match === undefined) {
        if (available.length === 0 && !/^\d{1,2}$/.test(wanted)) {
          activeModel = wanted;
          modelRevision += 1;
          ui.updateChrome({ model: activeModel, contextPercent: contextPercent() });
          bridge?.publishCatalog();
          ui.printInfo("Model set to " + activeModel + ".", { force: true });
          return;
        }
        ui.printWarning('No model matches "' + wanted + '". /models lists the available ones.');
        return;
      }
      activeModel = match.id;
      modelRevision += 1;
      ui.updateChrome({ model: activeModel, contextPercent: contextPercent() });
      bridge?.publishCatalog();
      ui.printInfo("Model set to " + activeModel + ". It applies from your next message.", { force: true });
    };

    const handleModeCommand = (arg: string, announce = true): void => {
      const wanted = arg.trim();
      if (wanted.length === 0) {
        ui.printInfo("Permission mode: " + mode + ". " + modeRule(mode), { force: true });
        ui.printInfo("Modes: " + MODE_NAMES.join(", ") + ". /mode <name> switches.", { force: true });
        return;
      }
      const next = parseMode(wanted);
      if (next === null) {
        ui.printWarning('Unknown mode "' + wanted + '". Use one of: ' + MODE_NAMES.join(", ") + ".");
        return;
      }
      if (next === mode) {
        ui.printInfo("Already in " + mode + " mode.", { force: true });
        return;
      }
      mode = next;
      if (sessionOnDisk) savePermissions();
      ui.updateChrome({ mode: next, autoApprove: next === "auto" });
      bridge?.publishCatalog();
      if (announce) ui.printInfo("Permission mode: " + next + ". " + modeRule(next), { force: true });
    };

    const handleThinkingCommand = (arg: string): void => {
      const wanted = arg.trim().toLowerCase();
      if (wanted.length === 0) {
        ui.printInfo("Reasoning is " + (thinking ? "on" : "off") + ". /thinking on or /thinking off changes it.", { force: true });
        return;
      }
      if (wanted === "on" || wanted === "off") {
        thinking = wanted === "on";
        ui.updateChrome({ thinking });
        bridge?.publishCatalog();
        const info = currentModelInfo();
        const mapped = reasoningEffortFor();
        const detail =
          info?.reasoning === undefined && provider?.kind === "sarvam"
            ? " The current model does not accept reasoning_effort, so the setting is ignored until you switch models."
            : mapped !== undefined
              ? " Requests send reasoning_effort=" + mapped + " (from your effort level " + effort + ")."
              : "";
        ui.printInfo(
          thinking
            ? "Reasoning is on for new messages." + detail + " It can take longer and use more tokens."
            : "Reasoning is off. Requests omit reasoning_effort.",
          { force: true },
        );
        return;
      }
      ui.printWarning("Usage: /thinking [on|off]");
    };

    const handleEffortCommand = (arg: string): void => {
      const wanted = arg.trim();
      if (wanted.length === 0) {
        ui.printInfo("Effort: " + effort + ". " + effortSummary(effort), { force: true });
        ui.printInfo("Levels: " + EFFORT_LEVELS.join(", ") + ". /effort <level> changes it.", { force: true });
        return;
      }
      const next = parseEffort(wanted);
      if (next === null) {
        ui.printWarning('Unknown effort "' + wanted + '". Use one of: ' + EFFORT_LEVELS.join(", ") + ".");
        return;
      }
      if (next === effort) {
        ui.printInfo("Effort is already " + effort + ".", { force: true });
        return;
      }
      const previous = effort;
      effort = next;
      ui.updateChrome({ effort: next });
      bridge?.publishCatalog();
      ui.printInfo("effort: " + previous + " -> " + next, { force: true });
    };

    const handleModelCommand = (arg: string): void => {
      const wanted = arg.trim();
      const available = modelCatalog;
      if (wanted.length === 0) {
        ui.printInfo(`Current model: ${activeModel}`, { force: true });
        if (available.length === 0) {
          ui.printInfo("The provider did not list models; use /model <id> to set one.", { force: true });
        } else {
          const listed = available.map((m) => `${m.id}${m.id === activeModel ? " (current)" : ""}`).join(", ");
          ui.printInfo(`Available models: ${listed}`, { force: true });
        }
        return;
      }
      const match =
        available.find((m) => m.id === wanted) ??
        available.find((m) => m.id.toLowerCase() === wanted.toLowerCase());
      if (available.length > 0 && match === undefined) {
        ui.printWarning(`Unknown model "${wanted}". Available: ${available.map((m) => m.id).join(", ")}`);
        return;
      }
      activeModel = match !== undefined ? match.id : wanted;
      modelRevision += 1;
      ui.updateChrome({ model: activeModel, contextPercent: contextPercent() });
      bridge?.publishCatalog();
      ui.printInfo(`Model set to ${activeModel}.`, { force: true });
    };

    /** Arrow-key list for /model and /models. False when there is nothing to show one with. */
    const pickModel = async (): Promise<boolean> => {
      const models = modelCatalog;
      if (reader === null || !reader.canPick || models.length === 0) return false;
      const current = models.findIndex((m) => m.id === activeModel);
      const choice = await reader.pick("Model", models.map((m, i) => m.id + "  " + m.name + (i === current ? "  (current)" : "")), current);
      const chosen = choice === null ? undefined : models[choice];
      if (chosen !== undefined && chosen.id !== activeModel) handleModelCommand(chosen.id);
      return true;
    };

    /** `!command` output waiting to go to the model with the next message. */
    let shellNotes: string[] = [];

    /** Shift+Tab. "auto" stays out of the cycle unless the run started there. */
    const cycleMode = (): void => {
      const cycle: PermissionMode[] = ["edit", "plan", "ask", ...(initialMode === "auto" ? (["auto"] as const) : [])];
      handleModeCommand(cycle[(cycle.indexOf(mode) + 1) % cycle.length] as string, tuiApp === null && bridge === null);
    };

    /** `!cmd` runs a command you typed yourself; `!!cmd` also keeps its output from the model. */
    const runUserCommand = async (input: string): Promise<void> => {
      const share = !input.startsWith("!!");
      const command = input.slice(share ? 1 : 2).trim();
      if (command.length === 0) {
        ui.printInfo("Usage: !<command> runs it (output goes to the model with your next message); !!<command> keeps the output private.", { force: true });
        return;
      }
      const abort = new AbortController();
      controller = abort;
      ui.startSpinner("Running command", { hint: "Esc to interrupt", hintDelaySeconds: 0 });
      try {
        const result = await runShellCommand({
          workspaceRoot,
          command,
          timeoutMs: 600_000,
          signal: abort.signal,
          onOutput: (chunk) => ui.showOutput(chunk),
        });
        ui.stopSpinner();
        const output = [result.stdout, result.stderr].filter((s) => s.length > 0).join("\n").trimEnd();
        const status = result.aborted ? "interrupted" : result.timedOut ? "timed out" : "exit " + result.exitCode;
        ui.printSection("$ " + command + "  (" + status + ")", stripAnsi(output) || "(no output)");
        sessionLog({ type: "tool", ok: result.exitCode === 0, text: "! " + clipText(command, 200) + " · " + status });
        if (share) {
          const body = clipText(stripAnsi(output), 4_000).replace(/<\/(user_shell_command|user_message)/gi, "<\\/$1");
          shellNotes.push(
            "<user_shell_command>\nThe user ran this in the workspace themselves (" + status + "):\n$ " + command + "\n" + body + "\n</user_shell_command>",
          );
          ui.printInfo("The output goes to the model with your next message.");
        }
      } finally {
        ui.stopSpinner();
        controller = null;
      }
    };

    /** What the desktop app lists and queries; `changes` and `setMode` also work while a task runs. */
    const bridgeHost: BridgeHost = {
      catalog: async () => ({
        model: activeModel,
        mode,
        effort,
        thinking,
        sessionId: writer?.id ?? null,
        saved: sessionOnDisk,
        provider: activeProviderName ?? provider?.name ?? "",
        providerKind: provider?.kind ?? "openai-compatible",
        baseUrl: provider?.baseUrl ?? "",
        models: modelCatalog.map((m) => ({
          id: m.id,
          name: m.name,
          ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
        })),
        // Names only: saved API keys never leave this process.
        providers: (await providerEntries()).map((entry) => entry.name),
        workspace: workspaceRoot,
        sessions: await listSessions(60, true),
        commands: [
          ...BUILTIN_COMMAND_NAMES.map((name) => ({ name, description: "" })),
          ...[...customCommands.values()].map((c) => ({ name: c.name, description: c.description })),
        ],
      }),
      setMode: (params) => handleModeCommand(String(params.mode ?? ""), false),
      // An image pasted into the client. Written synchronously, so it is queued before the message that follows it is read.
      pasteImage: (params) => {
        const extension = /^image\/(png|jpeg|gif|webp)$/.exec(String(params.type))?.[1];
        if (extension === undefined) throw new Error("Only PNG, JPEG, GIF and WebP images can be pasted.");
        const file = path.join(mkdtempSync(path.join(os.tmpdir(), "sheyna-paste-")), "pasted." + extension);
        writeFileSync(file, Buffer.from(String(params.data ?? ""), "base64"));
        queuedAttachments.push(file);
      },
      // Files picked or dropped in the desktop composer; any absolute path is allowed,
      // including files outside the workspace. Runs synchronously so the submit message
      // right after it sees the queue already filled.
      attachFiles: (params) => {
        const raw = Array.isArray(params.paths) ? params.paths : [];
        const seen = new Set(
          queuedAttachments.map((entry) => {
            const abs = path.resolve(workspaceRoot, entry);
            return process.platform === "win32" ? abs.toLowerCase() : abs;
          }),
        );
        for (const value of raw) {
          if (typeof value !== "string" || value.trim().length === 0) continue;
          const abs = path.resolve(workspaceRoot, value);
          const key = process.platform === "win32" ? abs.toLowerCase() : abs;
          if (seen.has(key)) continue;
          seen.add(key);
          queuedAttachments.push(abs);
        }
        return { queued: queuedAttachments.length };
      },
      changes: () => readWorkspaceChanges(workspaceRoot),
      renameSession: async (params) => {
        const id = String(params.id);
        const title = String(params.title ?? "").trim();
        if (sessions === null || title === "") throw new Error("A session name cannot be empty.");
        await writer?.flush();
        if (!(await sessions.rename(id, title))) throw new Error("That session no longer exists.");
        if (id === writer?.id) localTitle = sessionTitle(title);
        return { sessions: await listSessions(60, true, false), sessionId: writer?.id ?? null };
      },
      settleSession: async (params) => {
        const id = String(params.id ?? "").trim();
        const settled = params.settled !== false;
        if (sessions === null) throw new Error("Sessions are turned off.");
        if (id.length === 0) throw new Error("Missing session id.");
        await writer?.flush();
        if (!(await sessions.settle(id, settled))) throw new Error("That session no longer exists.");
        return {
          sessions: await listSessions(60, true, false),
          sessionId: writer?.id ?? null,
          id,
          settled,
        };
      },
      getSessionSettings: async () => loadSessionSettings(paths),
      saveSessionSettings: async (params) => {
        const raw = params.autoSettleDays;
        const days = typeof raw === "number" ? raw : Number(raw);
        const settings = await saveSessionSettings(paths, { autoSettleDays: days });
        bridge?.publishCatalog();
        return { settings, sessions: await listSessions(60, true, false) };
      },
      exportSessions: async () => {
        if (sessions === null) throw new Error("Sessions are turned off.");
        await writer?.flush();
        return {
          version: 1,
          exportedAt: new Date().toISOString(),
          settings: await loadSessionSettings(paths),
          sessions: await sessions.exportAll(),
        };
      },
      deleteSession: async (params) => {
        const id = String(params.id);
        if (sessions === null) throw new Error("Sessions are turned off.");
        const current = id === writer?.id;
        if (current && controller !== null) throw new Error("Stop the running task before deleting its session.");
        await writer?.flush();
        const loaded = await sessions.load(id);
        if (loaded === null) throw new Error("That session no longer exists.");
        if (!(await sessions.remove(id))) throw new Error("That session no longer exists.");
        if (current) {
          // Start clean, so nothing from the deleted session is written back or carried over.
          writer = sessions.create(activeModel);
          localTitle = "";
          sessionOnDisk = false;
          syncDraft();
          checkpoints = [];
          shellNotes = [];
          exchanges = [];
          pendingExec = [];
          carryOver = null;
          generationSeed = null;
          messages = [];
          affinityId = randomUUID();
          contextChars = 0;
          threadSeq = 0;
          lastUsage = null;
          totalPromptTokens = 0;
          totalCompletionTokens = 0;
          store.clear();
          bridge?.ui.clear();
        }
        return { sessions: await listSessions(60, true, false), sessionId: writer?.id ?? null };
      },
      usage: async () => ({ usage: lastUsage }),
      saveProvider: async (params) => {
        await saveChain;
        const name = String(params.name ?? "").trim();
        const kind = parseProviderKind(String(params.kind ?? ""));
        if (!isValidProfileName(name)) {
          throw new Error('Provider names use letters, digits, ".", "_" or "-" (max 32 characters, and not "default").');
        }
        if (kind === null) throw new Error("Unknown provider kind.");
        const existing = (await loadConfig(paths))?.providers?.[name];
        const baseUrlRaw =
          typeof params.baseUrl === "string" && params.baseUrl.trim().length > 0
            ? params.baseUrl
            : existing?.baseUrl ?? presetFor(kind).defaultBaseUrl;
        let baseUrl: string;
        try {
          baseUrl = normalizeBaseUrl(baseUrlRaw);
        } catch (err) {
          throw new Error(errorText(err));
        }
        const apiKey =
          typeof params.apiKey === "string" ? params.apiKey.trim() : (existing?.apiKey ?? "");
        if (kind === "sarvam" && apiKey.length === 0) throw new Error("Sarvam needs an API key.");
        const resolvedForProbe: ResolvedProvider = {
          name,
          savedName: name,
          kind,
          baseUrl,
          apiKey,
          models: [...(existing?.models ?? [])],
          ...(existing?.model !== undefined ? { model: existing.model } : {}),
          ...(existing?.maxTokens !== undefined ? { maxTokens: existing.maxTokens } : {}),
          source: "config",
        };
        const listed = await listModelsFor(resolvedForProbe, makeClient(resolvedForProbe));
        if (listed.error instanceof ApiError && listed.error.kind === "auth") {
          throw new Error(describeApiError(listed.error).split("\n")[0] ?? "The API key was rejected.");
        }
        const model = existing?.model ?? pickDefaultModel(kind, listed.models);
        if (model === undefined) throw new Error("The provider listed no models; add a model id to the profile.");
        const profile: ProviderProfile = {
          name,
          kind,
          baseUrl,
          ...(apiKey.length > 0 ? { apiKey } : {}),
          ...(existing?.models !== undefined ? { models: existing.models } : {}),
          ...(existing?.maxTokens !== undefined ? { maxTokens: existing.maxTokens } : {}),
          model,
        };
        await saveProvider(paths, profile);
        const shouldActivate = provider === null || existing === undefined || activeProviderName === profile.name || provider.savedName === profile.name;
        if (shouldActivate) {
          await applyProviderProfile(profile, listed.models);
        } else {
          bridge?.publishCatalog();
        }
        return { provider: profile, providers: (await providerEntries()).map((entry) => entry.name) };
      },
      removeProvider: async (params) => {
        await saveChain;
        const name = String(params.name ?? "").trim();
        if (!isValidProfileName(name)) {
          throw new Error('Provider names use letters, digits, ".", "_" or "-" (max 32 characters, and not "default").');
        }
        const removed = await removeProvider(paths, name);
        if (removed && (activeProviderName === name || provider?.savedName === name)) {
          activeProviderName = null;
          provider = null;
          client = null;
          modelCatalog = [];
          activeModel = "";
          try {
            await saveActiveProvider(paths, null);
          } catch {
            /* best effort */
          }
          ui.updateChrome({ model: activeModel, contextPercent: contextPercent(), provider: chromeProvider() });
        }
        bridge?.publishCatalog();
        return { removed, providers: (await providerEntries()).map((entry) => entry.name) };
      },
      exportProviders: async () => {
        await saveChain;
        return exportProvidersBundle(paths);
      },
      importProviders: async (params) => {
        await saveChain;
        const result = await importProvidersBundle(paths, params.data, {
          overwrite: params.overwrite !== false,
        });
        if (provider === null && result.providers.length > 0) {
          const cfg = await loadConfig(paths);
          const entries = Object.values(cfg?.providers ?? {});
          const wanted = cfg?.activeProvider ?? result.providers[0];
          const entry = entries.find((p) => p.name === wanted) ?? entries[0];
          if (entry !== undefined) {
            const nextProvider = resolvedFromProfile(entry);
            const nextClient = makeClient(nextProvider);
            const listedModels = await listModelsFor(nextProvider, nextClient);
            await applyProviderProfile(entry, listedModels.models, false);
          }
        } else {
          bridge?.publishCatalog();
        }
        return result;
      },
      checkProviders: async (params) => {
        await saveChain;
        const requested = typeof params.name === "string" ? params.name.trim() : "";
        const targets = (await providerEntries()).filter((entry) => requested.length === 0 || entry.name === requested);
        const results: ProviderCheckResult[] = [];
        for (const entry of targets) results.push(await checkProviderStatus(entry.name, entry));
        return { results };
      },
      // Read a saved session's transcript without attaching to it (for viewing only).
      transcript: async (params) => {
        if (sessions === null) throw new Error("Sessions are turned off.");
        const id = String(params.id ?? "").trim();
        if (id.length === 0) throw new Error("Missing session id.");
        const found = await sessions.find(id);
        if ("error" in found || found.id !== id) throw new Error("That session no longer exists.");
        const loaded = await sessions.load(found.id);
        if (loaded === null) throw new Error("Could not read session " + found.id + ".");
        // Only text/transcript fields: never API keys.
        return {
          id: loaded.id,
          title: loaded.parsed.title,
          workspace: loaded.parsed.header?.workspace ?? null,
          updatedAt: loaded.parsed.updatedAt,
          mode: loaded.parsed.permissions?.mode ?? null,
          model: loaded.parsed.state?.model ?? loaded.parsed.header?.model ?? null,
          effort: loaded.parsed.state?.effort ?? null,
          history: loaded.parsed.history,
        };
      },
    };

    /** Commands that can run immediately while a turn is still in progress. */
    const busyCommandAllowed = (name: string, arg: string): boolean => {
      switch (name) {
        case "help":
        case "usage":
        case "context":
        case "model":
        case "models":
        case "mode":
        case "thinking":
        case "effort":
        case "rules":
        case "reload":
        case "commands":
        case "skills":
        case "attach":
        case "attachments":
        case "diff":
          return true;
        case "provider": {
          const sub = (arg.split(/\s+/).filter((p) => p.length > 0)[0] ?? "").toLowerCase();
          return sub !== "use" && sub !== "switch";
        }
        default:
          return false;
      }
    };

    const runBusyCommand = async (name: string, arg: string): Promise<void> => {
      switch (name) {
        case "help":
          ui.printHelp();
          break;
        case "usage":
          ui.printUsage(lastUsage);
          break;
        case "context":
          ui.printInfo(
            "Context: about " + kTokens(estimatedTokens()) + " of " + kTokens(contextWindowOf()) + " tokens (" + contextPercent() + "%), estimated from message sizes; /usage shows the provider's reported token counts. " +
              (compactAtPercent > 0 ? "Auto-compacts at " + compactAtPercent + "%." : "Auto-compaction is off.") +
              " /compact summarises now.",
            { force: true },
          );
          break;
        case "model":
          handleModelCommand(arg);
          break;
        case "models":
          handleModelsCommand(arg);
          break;
        case "mode":
          handleModeCommand(arg);
          break;
        case "thinking":
          handleThinkingCommand(arg);
          break;
        case "effort":
          handleEffortCommand(arg);
          break;
        case "rules":
          await handleRulesCommand(arg);
          break;
        case "reload":
          await handleReloadCommand();
          break;
        case "commands":
          handleCommandsCommand(arg);
          break;
        case "skills":
          if (skills.length === 0) {
            ui.printInfo("No skills. Add <name>/SKILL.md under .sheyna/skills, .claude/skills, .agents/skills or " + paths.home + "/skills, then /reload.", { force: true });
          } else {
            ui.printSkillList(
              skills.map((s) => ({
                name: s.name,
                description: s.description,
                project: !path.relative(workspaceRoot, s.dir).startsWith("..") && !path.isAbsolute(path.relative(workspaceRoot, s.dir)),
              })),
            );
          }
          break;
        case "attach": {
          if (arg.length === 0) {
            ui.printWarning('Usage: /attach <path> (quote paths with spaces: /attach "my notes.md")');
            break;
          }
          const attachPaths = parsePathArgs(arg);
          if (attachPaths.length === 0) {
            ui.printWarning("Usage: /attach <path>");
            break;
          }
          for (const p of attachPaths) await queueAttachment(p);
          break;
        }
        case "attachments":
          handleAttachmentsCommand(arg);
          break;
        case "diff":
          await showWorkspaceDiff(ui, workspaceRoot);
          break;
        case "provider":
          await handleProviderCommand(arg.length > 0 ? arg : "list");
          break;
        default:
          break;
      }
    };

    if (reader) {
      reader.completer = createCompleter({
        workspaceRoot,
        commands: () => [...BUILTIN_COMMAND_NAMES, ...(tuiApp ? ["sidebar"] : []), ...customCommands.keys()],
      });
      reader.onCycleMode = cycleMode;
      reader.onImmediateCommand = (name, arg) => {
        if (!busyCommandAllowed(name, arg)) return false;
        void runBusyCommand(name, arg).catch((err) => ui.printError(errorText(err)));
        return true;
      };
      if (reader instanceof LineReader) {
        const lineReader = reader;
        ui.typedAhead = () => lineReader.typedAhead;
      }
      reader.onInterrupt = () => {
        if (controller) controller.abort();
        else reader?.close();
      };
      reader.onEscape = () => {
        if (controller) controller.abort();
      };
    }

    bridge?.serve(bridgeHost);

    // Raw-mode terminals deliver Ctrl+C through readline (above); this covers
    // one-shot runs and other environments where the OS sends SIGINT.
    const onSigint = () => {
      if (controller) controller.abort();
      else if (reader) reader.close();
      else process.exit(130);
    };
    process.on("SIGINT", onSigint);

    try {
      ui.printBanner({
        model: activeModel,
        workspaceRoot,
        autoApprove: initialMode === "auto",
        ...(provider !== null ? { provider: chromeProvider(), baseUrl: provider.baseUrl } : {}),
      });
      ui.updateChrome({
        mode,
        thinking,
        effort,
        contextPercent: contextPercent(),
        provider: chromeProvider(),
        autoApprove: mode === "auto",
      });

      if (initialMode !== "edit") ui.printInfo("Permission mode: " + initialMode + ". " + modeRule(initialMode));
      if (thinking) ui.printInfo("Reasoning is on (sent as reasoning_effort when the model supports it).");
      if (opts.stopAtExec === true) {
        ui.printInfo("Each reply stops streaming at its first complete exec block and the block runs immediately.");
      }
      if (queuedAttachments.length > 0) {
        ui.printInfo(
          "Attachments queued for your next message: " +
            queuedAttachments.map((p) => displayAttachmentPath(workspaceRoot, path.resolve(workspaceRoot, p))).join(", ") +
            ".",
        );
      }
      {
        const own = rules.rules.filter((r) => r.source !== "built-in");
        if (own.length > 0) {
          const n = (a: string): number => own.filter((r) => r.action === a).length;
          ui.printInfo("Permission rules: " + n("deny") + " deny, " + n("ask") + " ask, " + n("allow") + " allow (/rules lists them).");
        }
        for (const w of initialRules.warnings) ui.printWarning(w);
      }
      for (const w of initialProject.warnings) ui.printWarning(w);
      for (const w of initialCommands.warnings) ui.printWarning(w);
      ui.printLoaded({
        project: project !== null && project.sources.some((s) => s !== "your skills") ? describeProject(project) : null,
        skills: skills.length,
        commands: fileCommands().map((c) => c.name),
      });
      if (initialEffort !== "medium") ui.printInfo("Effort: " + initialEffort + ".");

      {
        const resumeRef = opts.resume !== undefined ? opts.resume : opts.continue === true ? "" : undefined;
        if (resumeRef !== undefined) {
          if (sessions === null) {
            ui.printError("--resume and --continue need session recording; remove --no-session.");
            return 1;
          }
          const found = await sessions.find(resumeRef);
          if ("error" in found) {
            if (resumeRef === "") ui.printWarning(found.error + " Starting a new session.");
            else {
              ui.printError(found.error);
              return 1;
            }
          } else {
            const loaded = await sessions.load(found.id);
            if (loaded === null) {
              ui.printError("Could not read session " + found.id + ".");
              return 1;
            }
            await attachSession(loaded, requestedModel.length === 0);
          }
        }
      }

      if (interactive && reader) {
        syncDraft();
        /** Read one message; a trailing backslash continues on the next line. */
        const readMultiline = async (): Promise<string | null> => {
          const first = await reader!.question(ui.prompt(), { kind: "main" });
          if (first === null) return null;
          const stripped = stripLineContinuation(first);
          if (!stripped.continues) return first;
          const parts = [stripped.text];
          let continues = true;
          while (continues) {
            const next = await reader!.question(ui.continuationPrompt(), { kind: "continuation" });
            if (next === null) break;
            const step = stripLineContinuation(next);
            parts.push(step.text);
            continues = step.continues;
          }
          return parts.join("\n");
        };

        while (!quitRequested) {
          // A prompt left pending by an earlier phase (e.g. an approval for a
          // script that has since ended) must never wedge the session.
          reader.cancelPending();
          const answer = await readMultiline();
          if (answer === null) break;
          const input = answer.trim();
          if (input.length === 0) continue;

          if (input.startsWith("!")) {
            await runUserCommand(input);
            continue;
          }

          const commandMatch = /^\/([A-Za-z][\w-]*)(?:\s+([\s\S]*))?$/.exec(input);
          if (commandMatch !== null) {
            const name = (commandMatch[1] ?? "").toLowerCase();
            const arg = (commandMatch[2] ?? "").trim();
            switch (name) {
              case "exit":
              case "quit":
                quitRequested = true;
                break;
              case "help":
                ui.printHelp();
                break;
              case "usage":
                ui.printUsage(lastUsage);
                break;
              case "new":
              case "clear": {
                checkpoints = [];
                shellNotes = [];
                const summary = buildCarryOverSummary(exchanges);
                carryOver = summary;
                generationSeed = summary;
                exchanges = [];
                pendingExec = [];
                messages = [];
                affinityId = randomUUID();
                store.clear();
                contextChars = 0;
                sessionLog({ type: "new" });
                saveState();
                await persistMessages();
                ui.updateChrome({ contextPercent: contextPercent() });
                ui.printInfo(
                  summary !== null
                    ? "Started a new conversation (carrying over a short summary of the previous one)."
                    : "Started a new conversation.",
                  { force: true },
                );
                tuiApp?.showHome();
                bridge?.ui.clear();
                break;
              }
              case "continue": {
                if (pendingExec.length === 0) ui.printInfo("Asking the model to continue.", { force: true });
                await sendUserMessage("Continue from where you left off.");
                break;
              }
              case "rewind":
                await rewind(arg);
                break;
              case "provider":
                await handleProviderCommand(arg);
                break;
              case "model":
                if (arg.length === 0 && (await pickModel())) break;
                handleModelCommand(arg);
                break;
              case "diff":
                await showWorkspaceDiff(ui, workspaceRoot);
                break;
              case "rules":
                await handleRulesCommand(arg);
                break;
              case "undo":
              case "redo":
                if (arg.length > 0) {
                  ui.printWarning("Usage: /" + name);
                  break;
                }
                await handleSnapshotsCommand(name);
                break;
              case "compact":
                await compactConversation(false);
                break;
              case "context": {
                ui.printInfo(
                  "Context: about " + kTokens(estimatedTokens()) + " of " + kTokens(contextWindowOf()) + " tokens (" + contextPercent() + "%), estimated from message sizes; /usage shows the provider's reported token counts. " +
                    (compactAtPercent > 0 ? "Auto-compacts at " + compactAtPercent + "%." : "Auto-compaction is off.") +
                    " /compact summarises now.",
                  { force: true },
                );
                break;
              }
              case "reload":
                await handleReloadCommand();
                break;
              case "commands":
                handleCommandsCommand(arg);
                break;
              case "skills":
                if (skills.length === 0) {
                  ui.printInfo("No skills. Add <name>/SKILL.md under .sheyna/skills, .claude/skills, .agents/skills or " + paths.home + "/skills, then /reload.", { force: true });
                } else {
                  ui.printSkillList(
                    skills.map((s) => ({
                      name: s.name,
                      description: s.description,
                      project: !path.relative(workspaceRoot, s.dir).startsWith("..") && !path.isAbsolute(path.relative(workspaceRoot, s.dir)),
                    })),
                  );
                }
                break;
              case "attach": {
                if (arg.length === 0) {
                  ui.printWarning('Usage: /attach <path> (quote paths with spaces: /attach "my notes.md")');
                  break;
                }
                const paths = parsePathArgs(arg);
                if (paths.length === 0) {
                  ui.printWarning("Usage: /attach <path>");
                  break;
                }
                for (const p of paths) await queueAttachment(p);
                break;
              }
              case "attachments":
                handleAttachmentsCommand(arg);
                break;
              case "models":
                if (arg.length === 0 && (await pickModel())) break;
                handleModelsCommand(arg);
                break;
              case "mode":
                handleModeCommand(arg);
                break;
              case "thinking":
                handleThinkingCommand(arg);
                break;
              case "effort":
                handleEffortCommand(arg);
                break;
              case "sessions": {
                if (sessions === null) {
                  ui.printInfo("Session recording is off (--no-session).", { force: true });
                  break;
                }
                const list = await listSessions(15, false);
                if (list.length === 0) {
                  ui.printInfo("No earlier sessions for this workspace.", { force: true });
                } else {
                  ui.printInfo("Sessions in this workspace, newest first. /resume <number or id> continues one:", { force: true });
                  const now = Date.now();
                  list.forEach((s, i) => ui.printInfo(formatSessionLine(s, i + 1, now, writer?.id), { force: true }));
                }
                break;
              }
              case "resume": {
                if (sessions === null) {
                  ui.printInfo("Session recording is off (--no-session).", { force: true });
                  break;
                }
                let ref = arg;
                if (ref.length === 0 && reader.canPick) {
                  const list = await listSessions(15, false);
                  const now = Date.now();
                  const choice = await reader.pick("Resume which session?", list.map((s, i) => formatSessionLine(s, i + 1, now, writer?.id).trim()));
                  const picked = choice === null ? undefined : list[choice];
                  if (picked === undefined) {
                    if (list.length === 0) ui.printInfo("No earlier sessions for this workspace.", { force: true });
                    break;
                  }
                  ref = picked.id;
                }
                if (ref.length === 0) {
                  ui.printError("Usage: /resume <number or id>. /sessions lists them.");
                  break;
                }
                const found = await sessions.find(ref);
                if ("error" in found) {
                  ui.printError(found.error);
                  break;
                }
                const loaded = await sessions.load(found.id);
                if (loaded === null) {
                  ui.printError("Could not read session " + found.id + ".");
                  break;
                }
                await attachSession(loaded, false);
                break;
              }
              default: {
                const custom = customCommands.get(name);
                if (custom !== undefined) {
                  await sendPreparedMessage(expandCustomCommand(custom, arg));
                  break;
                }
                ui.printError(`Unknown command: /${name}. Type /help to see the available commands.`);
                break;
              }
            }
            continue;
          }

          await sendPreparedMessage(input);
        }
        return 0;
      }

      let outgoing = promptText;
      {
        const oneShotCommand = /^\/([A-Za-z][\w-]*)(?:\s+([\s\S]*))?$/.exec(promptText.trim());
        if (oneShotCommand !== null) {
          const custom = customCommands.get((oneShotCommand[1] ?? "").toLowerCase());
          if (custom !== undefined) outgoing = expandCustomCommand(custom, (oneShotCommand[2] ?? "").trim());
        }
      }
      const summary = await sendPreparedMessage(outgoing);
      return summary === null ? 1 : 0;
    } finally {
      process.off("SIGINT", onSigint);
      if (writer !== null) {
        await writer.flush();
        if (writer.wrote) ui.printInfo("Session " + writer.id + " saved. Resume it with: sheyna --resume " + writer.id);
        if (writer.failed) ui.printWarning("Could not write the session transcript (is " + paths.home + " writable?).");
      }
    }
  } finally {
    await saveChain.catch(() => {});
    if (reader) {
      const history = reader.getHistory();
      reader.close();
      if (tuiApp !== null) {
        try {
          await tuiApp.closed;
        } catch {
          /* the renderer failed to shut down cleanly */
        }
      }
      if (history.length > 0) {
        try {
          await saveHistory(paths, history);
        } catch {
          /* history persistence is best-effort */
        }
      }
    }
  }
}

async function main(argv: string[]): Promise<void> {
  const program = new Command()
    .name("sheyna")
    .description(
      "Code Mode coding agent for any OpenAI-compatible API, with built-in Sarvam AI support: one `exec` tool, typed TypeScript tools, your local workspace.",
    )
    .version(pkg.version)
    .argument("[prompt...]", "task to run; omit it (with a TTY) to start an interactive session")
    .option(
      "-m, --model <model>",
      "model id (default: the provider profile's model, else a sensible default)",
      envVar(process.env, "MODEL"),
    )
    .option("--provider <name>", "provider profile name or preset (sarvam, openai) to use for this run")
    .option(
      "--max-turns <n>",
      "max model requests per user message",
      parsePositiveInt("--max-turns"),
      DEFAULT_MAX_TURNS,
    )
    .option(
      "--timeout <ms>",
      "time limit for one exec script in milliseconds",
      parsePositiveInt("--timeout"),
      DEFAULT_EXEC_TIMEOUT_MS,
    )
    .option("-y, --yes", "allow shell commands without asking (non-interactive runs deny unless set)", false)
    .option(
      "-i, --interactive",
      "force the line-by-line session instead of a one-shot run (works with piped stdin, e.g. for scripts and tests)",
      false,
    )
    .option("-v, --verbose", "show exec source code and the full output each exec sends back to the model", false)
    .option(
      "-q, --quiet",
      "hide the banner, exec previews, tool traces, logs and turn summaries (answers, prompts and errors only)",
      false,
    )
    .option("--no-color", "disable colored output")
    .option(
      "--record <dir>",
      "save each reply's raw event stream (ids and keys redacted) to this directory, for tests and debugging",
    )
    .option("-c, --continue", "continue the most recent session in this workspace (see /sessions)", false)
    .option("-r, --resume <id>", "resume a saved session by id, id prefix or number from /sessions")
    .option("--no-session", "do not save a local transcript of this run")
    .option(
      "--mode <mode>",
      "permission mode: plan (read-only), ask (approve every edit and command), edit (default: edits applied, commands asked), auto (no prompts; what -y sets)",
    )
    .option("--thinking", "ask the model to use its reasoning mode (sent as reasoning_effort; see /thinking)", false)
    .option("--effort <level>", "effort hint for the model when reasoning is on: low, medium or high (default medium)")
    .option(
      "--compact-at <percent>",
      "summarise and restart the conversation when the estimated context is this percent full (0 turns it off)",
      parsePercent("--compact-at"),
      70,
    )
    .option(
      "--lazy-tools",
      "send a compact tool index instead of full declarations; the model fetches declarations on demand with tools.describe(...)",
      false,
    )
    .option(
      "--attach <path>",
      "attach a file to your message (repeatable; text files are sent inline, images are sent to models that accept image input)",
      collectValues,
      [] as string[],
    )
    .option(
      "--stop-at-exec",
      "stop reading each reply as soon as its first exec block closes and run it right away (later prose or blocks in that reply are skipped)",
      false,
    )
    .option("--tui", "use the full-screen OpenTUI interface for interactive sessions (needs Bun >= 1.3.14 or Node >= 26.4.0)", false)
    .option("--no-daemon", "keep the interactive TUI session in this process instead of a background daemon (also SHEYNA_NO_DAEMON=1)")
    .addOption(new Option("--daemon-session <id>", "attach the TUI to a running background session by id").hideHelp())
    .addOption(new Option("--bridge", "serve a graphical client over JSON lines (used by the desktop app)").hideHelp())
    .showHelpAfterError()
    .action(async (promptParts: string[], options: CliOptions) => {
      if (
        options.tui === true &&
        promptParts.length === 0 &&
        Boolean((process.stdin as NodeJS.ReadStream & { isTTY?: boolean }).isTTY) &&
        Boolean((process.stdout as NodeJS.WriteStream & { isTTY?: boolean }).isTTY)
      ) {
        const outcome = ensureTuiRuntime({
          env: process.env,
          argv: process.argv.slice(2),
          entry: process.argv[1] ?? "",
          execPath: process.execPath,
        });
        if (outcome.kind === "relaunched") {
          process.exitCode = outcome.status;
          return;
        }
        if (outcome.kind === "fallback") {
          process.stderr.write("sheyna: --tui unavailable: " + outcome.reason + ". " + outcome.hint + "\n");
          options.tui = false;
        }
      }
      const code = await runCli(promptParts, options);
      if (code !== 0) process.exitCode = code;
    });

  program
    .command("doctor")
    .description("check the configured provider, API key, model list and reply stream, and say what looks wrong")
    .option(
      "--ping",
      "also send one short test message (uses a few tokens)",
      false,
    )
    .action(async (options: { ping: boolean }) => {
      const code = await runDoctorCommand(options.ping);
      if (code !== 0) process.exitCode = code;
    });

  program
    .command("update")
    .description("check for and install sheyna updates from the configured update manifest")
    .option("--check", "only check for an update, do not install it", false)
    .option("--json", "print the result as JSON", false)
    .option("--set-source <url>", "save (or clear, with an empty value) the update manifest URL")
    .addOption(new Option("--desktop-exe <path>", "also replace this desktop executable").hideHelp())
    .addOption(new Option("--desktop-pid <pid>", "wait for this desktop process to exit before replacing it").hideHelp())
    .addOption(new Option("--restart", "restart the desktop app after installing its update").hideHelp())
    .action(
      async (options: {
        check?: boolean;
        json?: boolean;
        setSource?: string;
        desktopExe?: string;
        desktopPid?: string;
        restart?: boolean;
      }) => {
        const pid = options.desktopPid !== undefined ? Number(options.desktopPid) : undefined;
        const code = await runUpdateCommand(
          {
            ...(options.check === true ? { check: true } : {}),
            ...(options.json === true ? { json: true } : {}),
            ...(options.setSource !== undefined ? { setSource: options.setSource } : {}),
            ...(options.desktopExe !== undefined ? { desktopExe: options.desktopExe } : {}),
            ...(pid !== undefined && Number.isFinite(pid) ? { desktopPid: pid } : {}),
            ...(options.restart === true ? { restart: true } : {}),
          },
          { version: pkg.version, paths: getConfigPaths() },
        );
        if (code !== 0) process.exitCode = code;
      },
    );

  program
    .command("paths")
    .description("show or customize the data folder and desktop CLI/Node executable paths")
    .option("--json", "print the result as JSON", false)
    .option("--set-data <path>", "save a custom data folder (copies existing data when the new folder is empty)")
    .option("--reset-data", "move the data folder back to the default location", false)
    .option("--set-cli <path>", "save the CLI script or executable used by the desktop app")
    .option("--reset-cli", "clear the saved desktop CLI path", false)
    .option("--set-node <path>", "save the Node executable used by the desktop app to run a JavaScript CLI")
    .option("--reset-node", "clear the saved desktop Node path", false)
    .action(async (options: {
      json?: boolean;
      setData?: string;
      resetData?: boolean;
      setCli?: string;
      resetCli?: boolean;
      setNode?: string;
      resetNode?: boolean;
    }) => {
      const code = await runPathsCommand(
        {
          ...(options.json === true ? { json: true } : {}),
          ...(options.setData !== undefined ? { setData: options.setData } : {}),
          ...(options.resetData === true ? { resetData: true } : {}),
          ...(options.setCli !== undefined ? { setCli: options.setCli } : {}),
          ...(options.resetCli === true ? { resetCli: true } : {}),
          ...(options.setNode !== undefined ? { setNode: options.setNode } : {}),
          ...(options.resetNode === true ? { resetNode: true } : {}),
        },
        { env: process.env, userHome: os.homedir() },
      );
      if (code !== 0) process.exitCode = code;
    });

  await program.parseAsync(argv);
}

async function runEntry(argv: string[]): Promise<void> {
  const raw = argv.slice(2);
  const first = raw[0];
  if (first === "--daemon") {
    const { runDaemon } = await import("./daemon.js");
    await runDaemon({ cliEntry: argv[1] ?? "" });
    return;
  }
  if (first === "--daemon-list") {
    const { daemonListSessions, liveDaemon } = await import("./daemon.js");
    const info = await liveDaemon();
    const sessions = info === null ? [] : await daemonListSessions(info).catch(() => []);
    process.stdout.write(JSON.stringify({ daemon: info !== null, sessions }) + "\n");
    return;
  }
  if (first === "--daemon-stop-all") {
    const { daemonListSessions, daemonStopSession, liveDaemon } = await import("./daemon.js");
    const info = await liveDaemon();
    if (info === null) {
      process.stdout.write(JSON.stringify({ daemon: false, stopped: 0 }) + "\n");
      return;
    }
    const sessions = await daemonListSessions(info).catch(() => []);
    let stopped = 0;
    for (const s of sessions) {
      try {
        await daemonStopSession(info, s.id);
        stopped += 1;
      } catch {
        /* session may have already ended */
      }
    }
    process.stdout.write(JSON.stringify({ daemon: true, stopped }) + "\n");
    return;
  }
  if (first === "--client") {
    const { parseClientArgs, runClientProxy } = await import("./client-proxy.js");
    const outcome = await runClientProxy(raw.slice(1));
    if (outcome === "done") return;
    const parsed = parseClientArgs(raw.slice(1));
    const runtime = cliRuntime();
    const bridgeArgv = [
      runtime.command,
      runtime.entry,
      "--bridge",
      ...parsed.args,
      ...(parsed.resume !== undefined ? ["--resume", parsed.resume] : []),
      ...(parsed.continue ? ["--continue"] : []),
    ];
    await main(bridgeArgv);
    return;
  }
  await main(argv);
}

runEntry(process.argv).catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
