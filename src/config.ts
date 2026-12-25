import { existsSync, readFileSync } from "node:fs";
import { envVar, isHermeticTest, isLoopbackUrl } from "./env.js";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Lang, ModelProfile } from "./voice/types.js";
import { isLang } from "./voice/types.js";
import {
  OPENAI_BASE_URL,
  PROVIDER_PRESETS,
  SARVAM_BASE_URL,
  activeKeyValue,
  looksLikeSarvam,
  normalizeBaseUrl,
  parseProviderKind,
  type ProviderKey,
  type ProviderKind,
  type ProviderProfile,
} from "./providers.js";

/** Session list settings shared by the CLI and desktop app. */
export interface SessionSettings {
  /** Days of inactivity before a session settles automatically. 0 turns auto-settling off. */
  autoSettleDays: number;
}

export const DEFAULT_AUTO_SETTLE_DAYS = 7;
export const MAX_AUTO_SETTLE_DAYS = 3650;

/** The model selected for new conversations when the user has not picked one. */
export interface ModelSelection {
  provider: string;
  model: string;
}

/** Voice harness settings shared by the desktop app and TUI. */
export interface VoiceSettings {
  /** Language the student picked for the voice session (hi-IN, mr-IN or en-IN), or "auto" to detect each message. */
  lang?: Lang | "auto";
  /** Per-model input routing, keyed by "provider/model". Missing entries use the provider default. */
  routes?: Record<string, ModelProfile["input"]>;
  /** Teach-mode level; beginner unless changed. */
  teachLevel?: "beginner" | "intermediate";
}

export const VOICE_ROUTE_KEY_RE = /^[^/]+\/.+$/;

export interface StoredConfig {
  /** Named provider connections: name to profile. */
  providers?: Record<string, ProviderProfile>;
  /** Legacy single active provider. Read only to seed a default selection; dropped on the next write. */
  activeProvider?: string;
  /** Last used model, the default for new conversations and sessions without one of their own. */
  defaultModel?: ModelSelection;
  /** Optional URL of the update manifest (`latest.json`). */
  updateUrl?: string;
  /** Settling and session list behavior. */
  sessionSettings?: SessionSettings;
  /** Voice harness language and routing preferences. */
  voice?: VoiceSettings;
}

export const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/;
/** The old built-in pseudo-account name; real profiles may not use it. */
const RESERVED_NAME = "default";

export function isReservedProfileName(name: string): boolean {
  return name.toLowerCase() === RESERVED_NAME;
}

/** True when `name` is a valid, non-reserved provider profile name. */
export function isValidProfileName(name: string): boolean {
  return PROFILE_NAME_RE.test(name) && !isReservedProfileName(name);
}

/** Pick a profile name based on `base` that is not already taken. */
export function uniqueProfileName(profiles: Record<string, ProviderProfile>, base: string): string {
  const taken = new Set(Object.keys(profiles).map((name) => name.toLowerCase()));
  const clean = isValidProfileName(base) ? base : "provider";
  if (!taken.has(clean.toLowerCase())) return clean;
  for (let n = 2; ; n++) {
    const candidate = `${clean}-${n}`;
    if (candidate.length > 32) throw new Error("Provider names use letters, digits, '.', '_' or '-' (max 32 characters).");
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Normalise a key id: letters, digits, ".", "_" or "-", max 32 characters. */
export function isValidKeyId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/.test(id);
}

/** Pick a key id based on `base` that is not already used by the profile. */
export function uniqueKeyId(profile: ProviderProfile | null | undefined, base: string): string {
  const taken = new Set((profile?.keys ?? []).map((k) => k.id.toLowerCase()));
  const clean = isValidKeyId(base) ? base : "key";
  if (!taken.has(clean.toLowerCase())) return clean;
  for (let n = 2; ; n++) {
    const candidate = `${clean}-${n}`;
    if (candidate.length > 32) throw new Error("Key ids use letters, digits, '.', '_' or '-' (max 32 characters).");
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

function parseKeyList(raw: unknown): ProviderKey[] {
  const out: ProviderKey[] = [];
  if (!Array.isArray(raw)) return out;
  const seen = new Set<string>();
  for (const item of raw) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    const id = nonEmptyString(o["id"]);
    const apiKey = nonEmptyString(o["apiKey"]);
    if (id === undefined || apiKey === undefined || !isValidKeyId(id) || seen.has(id.toLowerCase())) continue;
    seen.add(id.toLowerCase());
    const label = nonEmptyString(o["label"]);
    const lastUsedAtRaw = o["lastUsedAt"];
    const lastUsedAt =
      typeof lastUsedAtRaw === "number" && Number.isFinite(lastUsedAtRaw) && lastUsedAtRaw >= 0 ? Math.floor(lastUsedAtRaw) : undefined;
    out.push({
      id,
      ...(label !== undefined ? { label } : {}),
      apiKey,
      ...(lastUsedAt !== undefined ? { lastUsedAt } : {}),
    });
  }
  return out;
}

/** Parse one provider profile from config.json. Invalid entries are dropped. */
export function parseProviderProfile(name: string, raw: unknown): ProviderProfile | null {
  if (!isValidProfileName(name) || raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const kind = parseProviderKind(typeof obj["kind"] === "string" ? obj["kind"] : "");
  if (kind === null) return null;
  const rawBase = nonEmptyString(obj["baseUrl"]) ?? PROVIDER_PRESETS[kind].defaultBaseUrl;
  let baseUrl: string;
  try {
    baseUrl = normalizeBaseUrl(rawBase);
  } catch {
    return null;
  }
  const apiKey = nonEmptyString(obj["apiKey"]);
  const keys = parseKeyList(obj["keys"]);
  if (keys.length === 0 && apiKey !== undefined) keys.push({ id: "default", apiKey });
  const activeKeyIdRaw = nonEmptyString(obj["activeKeyId"]);
  // With keys present the profile always names the one it uses, defaulting to the first.
  const activeKeyId =
    keys.length === 0
      ? undefined
      : activeKeyIdRaw !== undefined && keys.some((k) => k.id === activeKeyIdRaw)
        ? activeKeyIdRaw
        : keys[0]!.id;
  const modelsRaw = Array.isArray(obj["models"]) ? obj["models"] : [];
  const models: string[] = [];
  for (const item of modelsRaw) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (id.length > 0 && !models.includes(id)) models.push(id);
  }
  const model = nonEmptyString(obj["model"]);
  const maxTokensRaw = obj["maxTokens"];
  const maxTokens =
    typeof maxTokensRaw === "number" && Number.isFinite(maxTokensRaw) && maxTokensRaw >= 1 ? Math.floor(maxTokensRaw) : undefined;
  const profile: ProviderProfile = {
    name,
    kind,
    baseUrl,
    ...(keys.length > 0 ? { keys } : {}),
    ...(activeKeyId !== undefined ? { activeKeyId } : {}),
    ...(models.length > 0 ? { models } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
  };
  // Keep the legacy single-key field in sync with the active key so older builds still work.
  const active = activeKeyValue(profile);
  if (active.length > 0) profile.apiKey = active;
  return profile;
}

function parseProviders(raw: unknown): Record<string, ProviderProfile> | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: Record<string, ProviderProfile> = {};
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    const profile = parseProviderProfile(name, value);
    if (profile !== null) out[name] = profile;
  }
  return Object.keys(out).length > 0 ? out : null;
}

export interface LocationSettings {
  /** Custom data folder (the desktop and CLI store this outside the folder itself). */
  home?: string;
  /** Optional CLI script or executable used by the desktop app. */
  cliPath?: string;
  /** Optional Node executable used by the desktop app to run a JavaScript CLI. */
  nodePath?: string;
}

export interface ConfigPaths {
  home: string;
  file: string;
  /** Persistent REPL history (one JSON-encoded entry per line). */
  historyFile: string;
  /** How `home` was chosen. */
  source: "env" | "hermetic" | "custom" | "default";
  /** Default data folder when no custom path is saved (~/.sheyna). */
  defaultHome: string;
  /** Folder holding the bootstrap location file (usually the user home). */
  userHome: string;
  /** Bootstrap pointer file (`~/.sheyna-location.json`). */
  locationFile: string;
  /** Saved custom data folder, even while an env override is active. */
  customHome: string | null;
}

export interface DataHomeChangeResult {
  home: string;
  previousHome: string;
  source: ConfigPaths["source"];
  migrated: boolean;
  copiedFiles: number;
  destinationHadData: boolean;
  configFile: string;
  locationFile: string;
  defaultHome: string;
}

/** ~/.sheyna. */
function defaultHome(userHome: string): string {
  return path.join(userHome, ".sheyna");
}

const LOCATION_FILE_NAME = ".sheyna-location.json";

/** Location of the small bootstrap file that stores custom data/executable paths. */
export function locationFilePath(userHome: string = os.homedir()): string {
  return path.join(userHome, LOCATION_FILE_NAME);
}

function expandUserPath(raw: string, userHome: string, cwd: string = process.cwd()): string {
  let value = raw.trim();
  if (value.startsWith("~") && (value.length === 1 || value[1] === "/" || value[1] === "\\")) {
    value = path.join(userHome, value.slice(1));
  }
  if (path.isAbsolute(value)) return path.normalize(value);
  return path.resolve(cwd, value);
}

function isFilesystemRoot(target: string): boolean {
  const resolved = path.resolve(target);
  const root = path.parse(resolved).root;
  return resolved.length <= root.length && resolved.toLowerCase() === root.toLowerCase();
}

function validateDataHomePath(raw: string, userHome: string, cwd: string = process.cwd()): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) throw new Error("The data folder path is empty.");
  if (trimmed.includes("\0")) throw new Error("The data folder path is not valid.");
  const resolved = expandUserPath(trimmed, userHome, cwd);
  if (isFilesystemRoot(resolved)) throw new Error("The data folder cannot be the root of the drive or filesystem.");
  return resolved;
}

function parseLocationSettings(raw: unknown, userHome: string): LocationSettings {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const out: LocationSettings = {};
  const homeRaw = obj["home"] ?? obj["dataHome"];
  if (typeof homeRaw === "string" && homeRaw.trim().length > 0 && !homeRaw.includes("\0")) {
    const resolved = expandUserPath(homeRaw, userHome, userHome);
    if (!isFilesystemRoot(resolved)) out.home = resolved;
  }
  const cliRaw = obj["cliPath"] ?? obj["cli"];
  if (typeof cliRaw === "string" && cliRaw.trim().length > 0 && !cliRaw.includes("\0")) {
    out.cliPath = expandUserPath(cliRaw, userHome, userHome);
  }
  const nodeRaw = obj["nodePath"] ?? obj["node"];
  if (typeof nodeRaw === "string" && nodeRaw.trim().length > 0 && !nodeRaw.includes("\0")) {
    out.nodePath = expandUserPath(nodeRaw, userHome, userHome);
  }
  return out;
}

/** Read the bootstrap location file (missing or malformed files yield no overrides). */
export function readLocationSettings(userHome: string = os.homedir()): LocationSettings {
  try {
    const raw: unknown = JSON.parse(readFileSync(locationFilePath(userHome), "utf8"));
    return parseLocationSettings(raw, userHome);
  } catch {
    return {};
  }
}

async function writeLocationSettings(userHome: string, settings: LocationSettings): Promise<void> {
  const file = locationFilePath(userHome);
  const clean: LocationSettings = {};
  if (settings.home !== undefined) clean.home = settings.home;
  if (settings.cliPath !== undefined) clean.cliPath = settings.cliPath;
  if (settings.nodePath !== undefined) clean.nodePath = settings.nodePath;
  if (Object.keys(clean).length === 0) {
    try {
      await fsp.unlink(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    return;
  }
  await fsp.mkdir(userHome, { recursive: true, mode: 0o700 });
  const body = JSON.stringify(clean, null, 2) + "\n";
  const temp = `${file}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await fsp.writeFile(temp, body, { encoding: "utf8", mode: 0o600 });
    try {
      await fsp.chmod(temp, 0o600);
    } catch {
      /* best effort (Windows ignores POSIX modes) */
    }
    try {
      await fsp.rename(temp, file);
    } catch {
      await fsp.writeFile(file, body, { encoding: "utf8", mode: 0o600 });
      await fsp.rm(temp, { force: true }).catch(() => {});
    }
  } catch (err) {
    await fsp.rm(temp, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Where sheyna keeps its config. Precedence: `SHEYNA_HOME`, then the test
 * sandbox, then a custom folder saved in `~/.sheyna-location.json`,
 * then `~/.sheyna`.
 */
export function getConfigPaths(env: NodeJS.ProcessEnv = process.env, userHome: string = os.homedir()): ConfigPaths {
  const override = envVar(env, "HOME")?.trim();
  const fallback = defaultHome(userHome);
  const locationFile = locationFilePath(userHome);
  const saved = readLocationSettings(userHome);
  const customHome = saved.home ?? null;
  let home: string;
  let source: ConfigPaths["source"];
  if (override !== undefined && override.length > 0) {
    home = path.resolve(override);
    source = "env";
  } else if (isHermeticTest(env)) {
    home = path.join(os.tmpdir(), "sheyna-hermetic-" + process.pid);
    source = "hermetic";
  } else if (customHome !== null) {
    home = customHome;
    source = "custom";
  } else {
    home = fallback;
    source = "default";
  }
  return {
    home,
    file: path.join(home, "config.json"),
    historyFile: path.join(home, "history"),
    source,
    defaultHome: fallback,
    userHome,
    locationFile,
    customHome,
  };
}

async function directoryHasEntries(dir: string): Promise<boolean> {
  try {
    return (await fsp.readdir(dir)).length > 0;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

async function copyTreeContents(from: string, to: string): Promise<number> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fsp.readdir(from, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw err;
  }
  await fsp.mkdir(to, { recursive: true, mode: 0o700 });
  let copied = 0;
  for (const entry of entries) {
    // Skip transient lock/temp files so a migration never copies a stale lock.
    if (entry.name.endsWith(".lock")) continue;
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) {
      copied += await copyTreeContents(source, target);
    } else if (entry.isFile()) {
      if (existsSync(target)) continue;
      await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await fsp.copyFile(source, target);
      try {
        const info = await fsp.stat(source);
        await fsp.chmod(target, info.mode & 0o777);
      } catch {
        /* best effort (Windows ignores POSIX modes) */
      }
      copied += 1;
    }
    // Symlinks/junctions are skipped so moving data cannot copy a path outside the data folder.
  }
  return copied;
}

async function migrateIfEmpty(
  from: string,
  to: string,
): Promise<{ migrated: boolean; copiedFiles: number; destinationHadData: boolean }> {
  if (path.resolve(from) === path.resolve(to)) {
    return { migrated: false, copiedFiles: 0, destinationHadData: false };
  }
  let stat: Awaited<ReturnType<typeof fsp.stat>> | null = null;
  try {
    stat = await fsp.stat(to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (stat !== null && !stat.isDirectory()) throw new Error("The data path is not a folder: " + to);
  if (stat !== null) {
    if (await directoryHasEntries(to)) {
      return { migrated: false, copiedFiles: 0, destinationHadData: true };
    }
  } else {
    await fsp.mkdir(to, { recursive: true, mode: 0o700 });
  }
  const copiedFiles = await copyTreeContents(from, to);
  return { migrated: copiedFiles > 0, copiedFiles, destinationHadData: false };
}

export interface DataHomeOptions {
  env?: NodeJS.ProcessEnv;
  userHome?: string;
  cwd?: string;
}

function assertCanChangeDataHome(env: NodeJS.ProcessEnv): void {
  if (isHermeticTest(env)) {
    throw new Error("Cannot change the saved data folder while SHEYNA_TEST/NODE_ENV=test is set.");
  }
  const override = envVar(env, "HOME")?.trim();
  if (override !== undefined && override.length > 0) {
    throw new Error("SHEYNA_HOME is set; unset it before changing the saved data folder.");
  }
}

/**
 * Save a custom data folder. When the destination is new or empty, existing data
 * from the current folder is copied into it before the pointer is updated.
 */
export async function setDataHome(rawPath: string, opts: DataHomeOptions = {}): Promise<DataHomeChangeResult> {
  const env = opts.env ?? process.env;
  const userHome = opts.userHome ?? os.homedir();
  assertCanChangeDataHome(env);
  const target = validateDataHomePath(rawPath, userHome, opts.cwd ?? process.cwd());
  const previous = getConfigPaths(env, userHome);
  let stat: Awaited<ReturnType<typeof fsp.stat>> | null = null;
  try {
    stat = await fsp.stat(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (stat !== null && !stat.isDirectory()) {
    throw new Error("The data path is not a folder: " + target);
  }
  const move = await migrateIfEmpty(previous.home, target);
  const settings = readLocationSettings(userHome);
  if (path.resolve(target) === path.resolve(previous.defaultHome)) delete settings.home;
  else settings.home = target;
  await writeLocationSettings(userHome, settings);
  const next = getConfigPaths(env, userHome);
  return {
    home: next.home,
    previousHome: previous.home,
    source: next.source,
    migrated: move.migrated,
    copiedFiles: move.copiedFiles,
    destinationHadData: move.destinationHadData,
    configFile: next.file,
    locationFile: next.locationFile,
    defaultHome: next.defaultHome,
  };
}

/** Remove the custom data folder pointer, copying data back to the default folder if it is empty. */
export async function resetDataHome(opts: DataHomeOptions = {}): Promise<DataHomeChangeResult> {
  const env = opts.env ?? process.env;
  const userHome = opts.userHome ?? os.homedir();
  assertCanChangeDataHome(env);
  const previous = getConfigPaths(env, userHome);
  const target = previous.defaultHome;
  const move = previous.source === "custom" ? await migrateIfEmpty(previous.home, target) : { migrated: false, copiedFiles: 0, destinationHadData: false };
  const settings = readLocationSettings(userHome);
  delete settings.home;
  await writeLocationSettings(userHome, settings);
  const next = getConfigPaths(env, userHome);
  return {
    home: next.home,
    previousHome: previous.home,
    source: next.source,
    migrated: move.migrated,
    copiedFiles: move.copiedFiles,
    destinationHadData: move.destinationHadData,
    configFile: next.file,
    locationFile: next.locationFile,
    defaultHome: next.defaultHome,
  };
}

export interface LocationPathUpdate {
  cliPath?: string | null;
  nodePath?: string | null;
}

/** Save or clear the desktop CLI / Node executable paths in the bootstrap location file. */
export async function saveLocationPaths(
  update: LocationPathUpdate,
  opts: { userHome?: string; cwd?: string } = {},
): Promise<LocationSettings> {
  const userHome = opts.userHome ?? os.homedir();
  const settings = readLocationSettings(userHome);
  const fields: Array<{ key: "cliPath" | "nodePath"; value: string | null | undefined; label: string }> = [
    { key: "cliPath", value: update.cliPath, label: "CLI path" },
    { key: "nodePath", value: update.nodePath, label: "Node executable path" },
  ];
  for (const field of fields) {
    if (field.value === undefined) continue;
    if (field.value === null || field.value.trim().length === 0) {
      delete settings[field.key];
      continue;
    }
    if (field.value.includes("\0")) throw new Error(`The ${field.label} is not valid.`);
    const resolved = expandUserPath(field.value, userHome, opts.cwd ?? process.cwd());
    if (isFilesystemRoot(resolved)) throw new Error(`The ${field.label} cannot be the root of the drive or filesystem.`);
    let stat: Awaited<ReturnType<typeof fsp.stat>>;
    try {
      stat = await fsp.stat(resolved);
    } catch {
      throw new Error(`The ${field.label} was not found: ${resolved}`);
    }
    if (!stat.isFile()) throw new Error(`The ${field.label} is not a file: ${resolved}`);
    settings[field.key] = resolved;
  }
  await writeLocationSettings(userHome, settings);
  return settings;
}

/** A provider connection chosen for this run, from the environment or config.json. */
export interface ResolvedProvider {
  /** Display/profile name; "environment" for env-only endpoints. */
  name: string;
  /** Profile key in config.json, when the provider belongs to a saved profile. */
  savedName: string | null;
  kind: ProviderKind;
  baseUrl: string;
  apiKey: string;
  models: string[];
  model?: string;
  maxTokens?: number;
  source: "env" | "config";
}

function fromProfile(profile: ProviderProfile, opts: { source: "env" | "config"; apiKey?: string; model?: string; maxTokens?: number }): ResolvedProvider {
  const model = opts.model ?? profile.model;
  const maxTokens = opts.maxTokens ?? profile.maxTokens;
  return {
    name: profile.name,
    savedName: profile.name,
    kind: profile.kind,
    baseUrl: profile.baseUrl,
    apiKey: opts.apiKey ?? activeKeyValue(profile),
    models: [...(profile.models ?? [])],
    ...(model !== undefined ? { model } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    source: opts.source,
  };
}

/**
 * Pick the provider for this run. Environment overrides win over the saved
 * active provider; with no saved provider, SARVAM_API_KEY or OPENAI_API_KEY is
 * picked up directly. Returns null when nothing is configured.
 */
export function resolveProvider(env: NodeJS.ProcessEnv = process.env, stored: StoredConfig | null = null): ResolvedProvider | null {
  const envBaseRaw = env.SHEYNA_BASE_URL?.trim() ?? "";
  const allowEnv = !isHermeticTest(env) || (envBaseRaw.length > 0 && isLoopbackUrl(envBaseRaw));
  const sarvamKey = allowEnv ? (env.SARVAM_API_KEY?.trim() ?? "") : "";
  const openaiKey = allowEnv ? (env.OPENAI_API_KEY?.trim() ?? "") : "";
  const genericKey = allowEnv ? (env.SHEYNA_API_KEY?.trim() ?? "") : "";
  const openaiBaseRaw = allowEnv ? (env.OPENAI_BASE_URL?.trim() || env.OPENAI_API_BASE?.trim() || "") : "";
  const envModel = env.SHEYNA_MODEL?.trim() || undefined;
  const envMaxRaw = envVar(env, "MAX_TOKENS")?.trim() ?? "";
  const envMax = /^\d+$/.test(envMaxRaw) && Number(envMaxRaw) > 0 ? Number(envMaxRaw) : undefined;
  const profiles = stored?.providers ?? {};

  if (envBaseRaw.length > 0) {
    const baseUrl = normalizeBaseUrl(envBaseRaw);
    const kind: ProviderKind = looksLikeSarvam(baseUrl) ? "sarvam" : "openai-compatible";
    const apiKey = genericKey || (kind === "sarvam" ? sarvamKey : openaiKey);
    return {
      name: "environment",
      savedName: null,
      kind,
      baseUrl,
      apiKey,
      models: envModel !== undefined ? [envModel] : [],
      ...(envModel !== undefined ? { model: envModel } : {}),
      ...(envMax !== undefined ? { maxTokens: envMax } : {}),
      source: "env",
    };
  }

  const wantedName = allowEnv ? env.SHEYNA_PROVIDER?.trim() ?? "" : "";
  if (wantedName.length > 0) {
    const match = Object.values(profiles).find((p) => p.name.toLowerCase() === wantedName.toLowerCase());
    if (match !== undefined) {
      const kindKey = match.kind === "sarvam" ? sarvamKey : openaiKey;
      return fromProfile(match, {
        source: "config",
        ...(kindKey || genericKey ? { apiKey: kindKey || genericKey } : {}),
        ...(envModel !== undefined ? { model: envModel } : {}),
        ...(envMax !== undefined ? { maxTokens: envMax } : {}),
      });
    }
    const kind = parseProviderKind(wantedName);
    if (kind !== null) {
      const preset = PROVIDER_PRESETS[kind];
      const apiKey = genericKey || (kind === "sarvam" ? sarvamKey : openaiKey);
      return {
        name: kind === "sarvam" ? "sarvam" : "openai",
        savedName: null,
        kind,
        baseUrl: preset.defaultBaseUrl,
        apiKey,
        models: envModel !== undefined ? [envModel] : [],
        ...(envModel !== undefined ? { model: envModel } : {}),
        ...(envMax !== undefined ? { maxTokens: envMax } : {}),
        source: "env",
      };
    }
  }

  // The last used model picks the provider. Legacy configs only have activeProvider.
  const wantedProfile = stored?.defaultModel?.provider ?? stored?.activeProvider;
  if (typeof wantedProfile === "string" && Object.hasOwn(profiles, wantedProfile)) {
    const profile = profiles[wantedProfile] as ProviderProfile;
    const kindKey = profile.kind === "sarvam" ? sarvamKey : openaiKey;
    const savedKey = activeKeyValue(profile);
    const storedModel = stored?.defaultModel?.provider === wantedProfile ? stored.defaultModel.model : undefined;
    return fromProfile(profile, {
      source: "config",
      // A saved profile's own key wins over ambient OPENAI_API_KEY / SARVAM_API_KEY,
      // which often belong to another tool or account. Environment keys only fill
      // in when the profile has no saved key.
      ...(savedKey.length === 0 && (kindKey || genericKey) ? { apiKey: kindKey || genericKey } : {}),
      ...(envModel !== undefined ? { model: envModel } : storedModel !== undefined ? { model: storedModel } : {}),
      ...(envMax !== undefined ? { maxTokens: envMax } : {}),
    });
  }

  if (sarvamKey.length > 0) {
    return {
      name: "sarvam",
      savedName: null,
      kind: "sarvam",
      baseUrl: SARVAM_BASE_URL,
      apiKey: genericKey || sarvamKey,
      models: envModel !== undefined ? [envModel] : [],
      ...(envModel !== undefined ? { model: envModel } : {}),
      ...(envMax !== undefined ? { maxTokens: envMax } : {}),
      source: "env",
    };
  }
  if (openaiKey.length > 0 || genericKey.length > 0) {
    const baseUrl = openaiBaseRaw.length > 0 ? normalizeBaseUrl(openaiBaseRaw) : OPENAI_BASE_URL;
    const kind: ProviderKind = looksLikeSarvam(baseUrl) ? "sarvam" : "openai-compatible";
    return {
      name: kind === "sarvam" ? "sarvam" : "openai",
      savedName: null,
      kind,
      baseUrl,
      apiKey: genericKey || openaiKey,
      models: envModel !== undefined ? [envModel] : [],
      ...(envModel !== undefined ? { model: envModel } : {}),
      ...(envMax !== undefined ? { maxTokens: envMax } : {}),
      source: "env",
    };
  }
  return null;
}

function parseStored(raw: string): StoredConfig | null {
  try {
    const json: unknown = JSON.parse(raw);
    if (json === null || typeof json !== "object" || Array.isArray(json)) return null;
    return parseStoredObject(json as Record<string, unknown>);
  } catch {
    return null;
  }
}

function parseSelection(raw: unknown, providers: Record<string, ProviderProfile> | null): ModelSelection | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const provider = nonEmptyString(o["provider"]);
  const model = nonEmptyString(o["model"]);
  if (provider === undefined || model === undefined) return null;
  // A saved default that points at a provider which no longer exists is dropped.
  if (providers !== null && !Object.hasOwn(providers, provider)) return null;
  return { provider, model };
}

function parseStoredObject(obj: Record<string, unknown>): StoredConfig | null {
  const out: StoredConfig = {};
  const providers = parseProviders(obj["providers"]);
  if (providers !== null) out.providers = providers;
  const active = obj["activeProvider"];
  if (typeof active === "string" && providers !== null && Object.hasOwn(providers, active)) out.activeProvider = active;
  const defaultModel = parseSelection(obj["defaultModel"], providers);
  if (defaultModel !== null) out.defaultModel = defaultModel;
  const updateUrl = nonEmptyString(obj["updateUrl"]);
  if (updateUrl !== undefined) out.updateUrl = updateUrl;
  const sessionSettings = parseSessionSettings(obj["sessionSettings"]);
  if (sessionSettings !== null) out.sessionSettings = sessionSettings;
  const voice = parseVoiceSettings(obj["voice"]);
  if (voice !== null) out.voice = voice;
  return out.providers !== undefined || out.updateUrl !== undefined || out.sessionSettings !== undefined || out.voice !== undefined
    ? out
    : null;
}

function parseVoiceSettings(raw: unknown): VoiceSettings | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const out: VoiceSettings = {};
  if (isLang(o["lang"]) || o["lang"] === "auto") out.lang = o["lang"];
  if (o["teachLevel"] === "beginner" || o["teachLevel"] === "intermediate") out.teachLevel = o["teachLevel"];
  const routesRaw = o["routes"];
  if (routesRaw !== null && typeof routesRaw === "object" && !Array.isArray(routesRaw)) {
    const routes: Record<string, ModelProfile["input"]> = {};
    for (const [key, value] of Object.entries(routesRaw as Record<string, unknown>)) {
      if (VOICE_ROUTE_KEY_RE.test(key) && (value === "native" || value === "english")) routes[key] = value;
    }
    if (Object.keys(routes).length > 0) out.routes = routes;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function parseSessionSettings(raw: unknown): SessionSettings | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = (raw as Record<string, unknown>)["autoSettleDays"];
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return { autoSettleDays: Math.min(MAX_AUTO_SETTLE_DAYS, Math.floor(value)) };
}

/** Settling settings with defaults when the config file is missing or has no values yet. */
export async function loadSessionSettings(paths: ConfigPaths): Promise<SessionSettings> {
  const config = await loadConfig(paths);
  return config?.sessionSettings ?? { autoSettleDays: DEFAULT_AUTO_SETTLE_DAYS };
}

/** Save settling settings without disturbing providers or other settings. */
export async function saveSessionSettings(paths: ConfigPaths, settings: SessionSettings): Promise<SessionSettings> {
  const days = settings.autoSettleDays;
  if (typeof days !== "number" || !Number.isFinite(days) || days < 0 || days > MAX_AUTO_SETTLE_DAYS) {
    throw new Error(`Auto-settle days must be a whole number from 0 to ${MAX_AUTO_SETTLE_DAYS} (0 turns it off).`);
  }
  const normalized: SessionSettings = { autoSettleDays: Math.floor(days) };
  await withConfigLock(paths, async () => {
    const raw = await readRawConfig(paths);
    raw["sessionSettings"] = normalized;
    await writeRawConfig(paths, raw);
  });
  return normalized;
}

/** Read `config.json`. Missing or unreadable files are treated as "no config". */
export async function loadConfig(paths: ConfigPaths): Promise<StoredConfig | null> {
  let raw: string;
  try {
    raw = await fsp.readFile(paths.file, "utf8");
  } catch {
    return null;
  }
  return parseStored(raw);
}

/** Delete the saved config file. Returns true when a file was removed. */
export async function clearConfig(paths: ConfigPaths): Promise<boolean> {
  try {
    await fsp.unlink(paths.file);
    return true;
  } catch (err) {
    if (typeof err === "object" && err !== null && (err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

const HISTORY_LIMIT = 500;

/**
 * Read persistent REPL history (oldest first). Each line of the file is one
 * JSON-encoded entry, so multi-line entries survive a round-trip. Missing or
 * corrupt files simply yield fewer (or no) entries.
 */
export async function loadHistory(paths: ConfigPaths, limit = HISTORY_LIMIT): Promise<string[]> {
  let raw: string;
  try {
    raw = await fsp.readFile(paths.historyFile, "utf8");
  } catch {
    return [];
  }
  const entries: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.length === 0) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === "string" && parsed.length > 0) entries.push(parsed);
    } catch {
      // Tolerate a plain-text history file (one entry per line).
      entries.push(line);
    }
  }
  return entries.slice(-limit);
}

/** Save REPL history (oldest first), keeping only the newest entries. */
export async function saveHistory(paths: ConfigPaths, entries: string[], limit = HISTORY_LIMIT): Promise<void> {
  const kept = entries.filter((entry) => entry.length > 0).slice(-limit);
  if (kept.length === 0) return;
  await fsp.mkdir(paths.home, { recursive: true, mode: 0o700 });
  const body = `${kept.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
  await fsp.writeFile(paths.historyFile, body, { encoding: "utf8", mode: 0o600 });
  try {
    await fsp.chmod(paths.historyFile, 0o600);
  } catch {
    /* best effort (Windows ignores POSIX modes) */
  }
}

async function readRawConfigUnlocked(paths: ConfigPaths): Promise<Record<string, unknown>> {
  try {
    const json: unknown = JSON.parse(await fsp.readFile(paths.file, "utf8"));
    return json !== null && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Drop fields from the old cookie-account format whenever config.json is rewritten. */
function stripLegacyFields(raw: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...raw };
  delete next["accounts"];
  delete next["activeAccount"];
  delete next["sessionKey"];
  delete next["cookie"];
  return next;
}

async function readRawConfig(paths: ConfigPaths): Promise<Record<string, unknown>> {
  return stripLegacyFields(await readRawConfigUnlocked(paths));
}

const CONFIG_LOCK_RETRY_MS = 15;
const CONFIG_LOCK_TIMEOUT_MS = 15_000;
const CONFIG_LOCK_STALE_MS = 60_000;

/**
 * Serialize config changes across processes (parallel desktop sessions share
 * one config.json). The lock is an exclusively created sibling file; a stale
 * one left by a crashed process is cleared after a minute.
 */
export async function withConfigLock<T>(paths: ConfigPaths, fn: () => Promise<T>): Promise<T> {
  await fsp.mkdir(paths.home, { recursive: true, mode: 0o700 });
  const lockFile = `${paths.file}.lock`;
  const started = Date.now();
  for (;;) {
    let handle: Awaited<ReturnType<typeof fsp.open>>;
    try {
      handle = await fsp.open(lockFile, "wx", 0o600);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // Windows reports EPERM, not EEXIST, while a released lock is still being deleted.
      const deleting = code === "EPERM" && process.platform === "win32";
      if (code !== "EEXIST" && !deleting) throw err;
      // Checked before the stat so that a lasting EPERM (no lock file to stat) still ends.
      if (Date.now() - started > CONFIG_LOCK_TIMEOUT_MS) {
        if (deleting) throw err;
        throw new Error(`Timed out waiting for ${lockFile}.`);
      }
      try {
        const info = await fsp.stat(lockFile);
        if (Date.now() - info.mtimeMs > CONFIG_LOCK_STALE_MS) {
          await fsp.rm(lockFile, { force: true }).catch(() => {});
          continue;
        }
      } catch {
        // Released between our open and stat: retry after the usual short wait.
      }
      await new Promise((resolve) => setTimeout(resolve, CONFIG_LOCK_RETRY_MS + Math.random() * 20));
      continue;
    }
    try {
      await handle.writeFile(`${process.pid}\n${Date.now()}\n`, "utf8").catch(() => {});
      return await fn();
    } finally {
      await handle.close().catch(() => {});
      await fsp.rm(lockFile, { force: true }).catch(() => {});
    }
  }
}

async function writeTextAtomic(paths: ConfigPaths, file: string, body: string): Promise<void> {
  await fsp.mkdir(paths.home, { recursive: true, mode: 0o700 });
  // Write a sibling temp file and rename it over the target so a reader in
  // another parallel session never observes a half-written file.
  const temp = `${file}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await fsp.writeFile(temp, body, { encoding: "utf8", mode: 0o600 });
    try {
      await fsp.chmod(temp, 0o600);
    } catch {
      /* best effort (Windows ignores POSIX modes) */
    }
    try {
      await fsp.rename(temp, file);
    } catch {
      // Windows can refuse to replace a file another process is reading.
      await fsp.writeFile(file, body, { encoding: "utf8", mode: 0o600 });
      await fsp.rm(temp, { force: true }).catch(() => {});
    }
  } catch (err) {
    await fsp.rm(temp, { force: true }).catch(() => {});
    throw err;
  }
  try {
    await fsp.chmod(file, 0o600);
  } catch {
    /* best effort (Windows ignores POSIX modes) */
  }
}

async function writeRawConfig(paths: ConfigPaths, value: Record<string, unknown>): Promise<void> {
  await writeTextAtomic(paths, paths.file, `${JSON.stringify(value, null, 2)}\n`);
}

function withoutUndefined<T extends Record<string, unknown>>(obj: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) if (value !== undefined) out[key] = value;
  return out;
}

/** Save (or replace) a named provider profile. */
export async function saveProvider(paths: ConfigPaths, profile: ProviderProfile): Promise<void> {
  if (!isValidProfileName(profile.name)) {
    throw new Error('Provider names use letters, digits, ".", "_" or "-" (max 32 characters, not "default").');
  }
  if (profile.kind !== "sarvam" && profile.kind !== "openai-compatible") throw new Error("Unknown provider kind: " + String(profile.kind));
  const clean = parseProviderProfile(profile.name, profile);
  if (clean === null) throw new Error("The provider settings are not valid.");
  await withConfigLock(paths, async () => {
    const raw = await readRawConfig(paths);
    const providers = parseProviders(raw["providers"]) ?? {};
    providers[clean.name] = clean;
    raw["providers"] = providers;
    await writeRawConfig(paths, raw);
  });
}

/** Forget a named provider profile. Returns true when it existed. */
export async function removeProvider(paths: ConfigPaths, name: string): Promise<boolean> {
  return withConfigLock(paths, async () => {
    const raw = await readRawConfig(paths);
    const providers = parseProviders(raw["providers"]);
    if (providers === null || providers[name] === undefined) return false;
    delete providers[name];
    const next: Record<string, unknown> = { ...raw };
    if (Object.keys(providers).length > 0) next["providers"] = providers;
    else delete next["providers"];
    const active = raw["activeProvider"];
    if (typeof active === "string" && Object.hasOwn(providers, active)) next["activeProvider"] = active;
    else delete next["activeProvider"];
    await writeRawConfig(paths, next);
    return true;
  });
}

/** Save or clear the update manifest URL without disturbing providers. */
export async function saveUpdateUrl(paths: ConfigPaths, url: string | null): Promise<void> {
  await withConfigLock(paths, async () => {
    const raw = await readRawConfig(paths);
    const next: Record<string, unknown> = { ...raw };
    if (url === null || url.trim().length === 0) delete next.updateUrl;
    else next.updateUrl = url.trim();
    await writeRawConfig(paths, next);
  });
}

/**
 * @deprecated The active-provider concept is gone; selection is per session and
 * the last used model is saved with saveDefaultModel. Kept as a no-op wrapper
 * for older callers.
 */
export async function saveActiveProvider(paths: ConfigPaths, name: string | null): Promise<void> {
  await withConfigLock(paths, async () => {
    const raw = await readRawConfig(paths);
    if (name === null) {
      if (!Object.hasOwn(raw, "activeProvider")) return;
      delete raw["activeProvider"];
    } else {
      if (!Object.hasOwn(parseProviders(raw["providers"]) ?? {}, name)) return;
      raw["activeProvider"] = name;
    }
    await writeRawConfig(paths, raw);
  });
}

/** Remember the model that was used last, as the default for new conversations. */
export async function saveDefaultModel(paths: ConfigPaths, selection: ModelSelection | null): Promise<void> {
  await withConfigLock(paths, async () => {
    const raw = await readRawConfig(paths);
    if (selection === null) {
      if (!Object.hasOwn(raw, "defaultModel")) return;
      delete raw["defaultModel"];
    } else {
      raw["defaultModel"] = { provider: selection.provider, model: selection.model };
    }
    // The legacy active-provider field is no longer written once a default model exists.
    if (selection !== null) delete raw["activeProvider"];
    await writeRawConfig(paths, raw);
  });
}

/** Load voice harness settings; defaults to no language hint, no route overrides and beginner level. */
export async function loadVoiceSettings(paths: ConfigPaths): Promise<VoiceSettings> {
  const config = await loadConfig(paths);
  return config?.voice ?? {};
}

/** Replace the saved voice harness settings. */
export async function saveVoiceSettings(paths: ConfigPaths, settings: VoiceSettings): Promise<VoiceSettings> {
  const clean = parseVoiceSettings(settings) ?? {};
  await withConfigLock(paths, async () => {
    const raw = await readRawConfig(paths);
    if (Object.keys(clean).length === 0) delete raw["voice"];
    else raw["voice"] = clean;
    await writeRawConfig(paths, raw);
  });
  return clean;
}

/** Add or replace a key on a saved profile, returning the updated profile. */
export async function addProviderKey(
  paths: ConfigPaths,
  name: string,
  key: { id: string; apiKey: string; label?: string },
): Promise<ProviderProfile | null> {
  let updated: ProviderProfile | null = null;
  await withConfigLock(paths, async () => {
    const raw = await readRawConfig(paths);
    const providers = parseProviders(raw["providers"]) ?? {};
    const existing = providers[name];
    if (existing === undefined) return;
    const keys = [...(existing.keys ?? [])];
    const at = keys.findIndex((k) => k.id.toLowerCase() === key.id.toLowerCase());
    const nextKey: ProviderKey = {
      id: key.id,
      ...(key.label !== undefined && key.label.length > 0 ? { label: key.label } : {}),
      apiKey: key.apiKey,
    };
    if (at >= 0) keys[at] = { ...keys[at]!, ...nextKey };
    else keys.push(nextKey);
    const next: ProviderProfile = { ...existing, keys, activeKeyId: existing.activeKeyId ?? keys[0]!.id };
    const clean = parseProviderProfile(name, next);
    if (clean === null) return;
    providers[name] = clean;
    raw["providers"] = providers;
    await writeRawConfig(paths, raw);
    updated = clean;
  });
  return updated;
}

/** Select which key a profile uses for requests. Returns the updated profile, or null when missing. */
export async function setActiveProviderKey(paths: ConfigPaths, name: string, keyId: string): Promise<ProviderProfile | null> {
  let updated: ProviderProfile | null = null;
  await withConfigLock(paths, async () => {
    const raw = await readRawConfig(paths);
    const providers = parseProviders(raw["providers"]) ?? {};
    const existing = providers[name];
    if (existing === undefined) return;
    const keys = existing.keys ?? [];
    if (!keys.some((k) => k.id === keyId)) return;
    const next: ProviderProfile = { ...existing, activeKeyId: keyId };
    const clean = parseProviderProfile(name, next);
    if (clean === null) return;
    providers[name] = clean;
    raw["providers"] = providers;
    await writeRawConfig(paths, raw);
    updated = clean;
  });
  return updated;
}

/** Remove one key from a profile. Refuses to remove the last key. Returns the updated profile. */
export async function removeProviderKey(paths: ConfigPaths, name: string, keyId: string): Promise<ProviderProfile | null> {
  let updated: ProviderProfile | null = null;
  await withConfigLock(paths, async () => {
    const raw = await readRawConfig(paths);
    const providers = parseProviders(raw["providers"]) ?? {};
    const existing = providers[name];
    if (existing === undefined) return;
    const keys = existing.keys ?? [];
    const remaining = keys.filter((k) => k.id !== keyId);
    if (remaining.length === keys.length || remaining.length === 0) return;
    const next: ProviderProfile = {
      ...existing,
      keys: remaining,
      ...(existing.activeKeyId !== undefined && existing.activeKeyId !== keyId
        ? { activeKeyId: existing.activeKeyId }
        : { activeKeyId: remaining[0]!.id }),
    };
    const clean = parseProviderProfile(name, next);
    if (clean === null) return;
    providers[name] = clean;
    raw["providers"] = providers;
    await writeRawConfig(paths, raw);
    updated = clean;
  });
  return updated;
}

/** Record when a key was last used. Missing profiles and keys are ignored. */
export async function touchProviderKey(paths: ConfigPaths, name: string, keyId: string, now: number = Date.now()): Promise<void> {
  await withConfigLock(paths, async () => {
    const raw = await readRawConfig(paths);
    const providers = parseProviders(raw["providers"]) ?? {};
    const existing = providers[name];
    if (existing === undefined) return;
    const keys = existing.keys ?? [];
    const at = keys.findIndex((k) => k.id === keyId);
    if (at < 0) return;
    keys[at] = { ...keys[at]!, lastUsedAt: now };
    providers[name] = { ...existing, keys };
    raw["providers"] = providers;
    await writeRawConfig(paths, raw);
  });
}

/** Serialise a profile without undefined fields (used by exports). */
export function profileToJson(profile: ProviderProfile): Record<string, unknown> {
  return withoutUndefined({
    kind: profile.kind,
    baseUrl: profile.baseUrl,
    apiKey: activeKeyValue(profile) || undefined,
    keys: profile.keys,
    activeKeyId: profile.activeKeyId,
    models: profile.models,
    model: profile.model,
    maxTokens: profile.maxTokens,
  });
}
