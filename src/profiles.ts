import { ApiError, ChatClient, describeApiError } from "./openai-compat.js";
import {
  isValidProfileName,
  loadConfig,
  parseProviderProfile,
  saveActiveProvider,
  saveProvider,
  type ConfigPaths,
} from "./config.js";
import { presetFor, type ProviderKind, type ProviderProfile } from "./providers.js";

export interface ExportedProvidersBundle {
  version: 1;
  exportedAt: string;
  activeProvider: string | null;
  providers: Record<string, ProviderProfile>;
}

export interface ImportProvidersResult {
  imported: number;
  updated: number;
  skipped: number;
  invalid: string[];
  providers: string[];
}

/** Build a portable JSON snapshot of saved provider profiles. */
export async function exportProvidersBundle(paths: ConfigPaths): Promise<ExportedProvidersBundle> {
  const cfg = await loadConfig(paths);
  const providers: Record<string, ProviderProfile> = {};
  for (const [name, profile] of Object.entries(cfg?.providers ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (isValidProfileName(name)) providers[name] = profile;
  }
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    activeProvider: cfg?.activeProvider ?? null,
    providers,
  };
}

/** Validate and import providers from an exported bundle or a plain `{ name: profile }` object. */
export async function importProvidersBundle(
  paths: ConfigPaths,
  input: unknown,
  opts: { overwrite?: boolean } = {},
): Promise<ImportProvidersResult> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Expected a JSON object containing provider profiles.");
  }
  const obj = input as Record<string, unknown>;
  const rawProviders =
    obj["providers"] !== null && typeof obj["providers"] === "object" && !Array.isArray(obj["providers"])
      ? (obj["providers"] as Record<string, unknown>)
      : obj;

  const existing = await loadConfig(paths);
  const existingProviders = existing?.providers ?? {};
  const overwrite = opts.overwrite !== false;
  let imported = 0;
  let updated = 0;
  let skipped = 0;
  const invalid: string[] = [];

  for (const [name, rawVal] of Object.entries(rawProviders)) {
    if (rawProviders === obj && ["version", "exportedAt", "activeProvider", "providers"].includes(name)) continue;
    if (!isValidProfileName(name)) {
      invalid.push(name);
      continue;
    }
    const profile = parseProviderProfile(name, rawVal);
    if (profile === null) {
      invalid.push(name);
      continue;
    }
    const has = Object.hasOwn(existingProviders, name);
    if (has && !overwrite) {
      skipped += 1;
      continue;
    }
    await saveProvider(paths, profile);
    if (has) updated += 1;
    else imported += 1;
  }

  const active = obj["activeProvider"];
  if (typeof active === "string" && rawProviders === obj["providers"] && Object.hasOwn(rawProviders, active)) {
    const after = await loadConfig(paths);
    if (after?.activeProvider === undefined && after?.providers !== undefined && Object.hasOwn(after.providers, active)) {
      await saveActiveProvider(paths, active);
    }
  }

  const after = await loadConfig(paths);
  return {
    imported,
    updated,
    skipped,
    invalid,
    providers: Object.keys(after?.providers ?? {}).sort((a, b) => a.localeCompare(b)),
  };
}

export interface ProviderCheckResult {
  name: string;
  status: "valid" | "invalid" | "missing" | "error";
  kind: ProviderKind;
  baseUrl: string;
  modelCount?: number;
  models?: string[];
  error?: string;
  checkedAt: number;
}

/** Verify one provider profile by listing its models with the saved key. */
export async function checkProviderStatus(
  name: string,
  profile: ProviderProfile,
  opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<ProviderCheckResult> {
  const checkedAt = Date.now();
  const preset = presetFor(profile.kind);
  if (!preset.keyOptional && (profile.apiKey ?? "").trim().length === 0) {
    return { name, status: "missing", kind: profile.kind, baseUrl: profile.baseUrl, error: "No API key saved.", checkedAt };
  }
  try {
    const client = new ChatClient({
      baseUrl: profile.baseUrl,
      kind: profile.kind,
      ...(profile.apiKey ? { apiKey: profile.apiKey } : {}),
      ...(opts.env ? { env: opts.env } : {}),
    });
    const models = await client.listModels(AbortSignal.timeout(opts.timeoutMs ?? 12_000));
    return {
      name,
      status: "valid",
      kind: profile.kind,
      baseUrl: profile.baseUrl,
      modelCount: models.length,
      models: models.map((m) => m.id),
      checkedAt,
    };
  } catch (err) {
    if (err instanceof ApiError && err.kind === "auth") {
      return { name, status: "invalid", kind: profile.kind, baseUrl: profile.baseUrl, error: err.message, checkedAt };
    }
    return {
      name,
      status: "error",
      kind: profile.kind,
      baseUrl: profile.baseUrl,
      error: describeApiError(err).split("\n")[0] ?? (err instanceof Error ? err.message : String(err)),
      checkedAt,
    };
  }
}

/** Shared status line for undelivered exec results kept across turns. */
export function formatPendingExecNotice(count: number): string {
  return `${count} exec result${count === 1 ? "" : "s"} kept - send any message or /continue to hand ${count === 1 ? "it" : "them"} back to the model.`;
}
