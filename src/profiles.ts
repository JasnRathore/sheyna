import { ApiError, ChatClient, describeApiError } from "./openai-compat.js";
import {
  isValidProfileName,
  loadConfig,
  parseProviderProfile,
  saveActiveProvider,
  saveDefaultModel,
  saveProvider,
  type ConfigPaths,
} from "./config.js";
import { activeKeyOf, presetFor, type ProviderKind, type ProviderProfile } from "./providers.js";

export interface ExportedProvidersBundle {
  version: 1;
  exportedAt: string;
  /** Last used model, carried with the profiles. */
  defaultModel?: { provider: string; model: string } | null;
  /** @deprecated Legacy field; kept for older importers. */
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
    defaultModel: cfg?.defaultModel ?? null,
    activeProvider: cfg?.defaultModel?.provider ?? cfg?.activeProvider ?? null,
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
  const defaultModelRaw = obj["defaultModel"];
  const importedDefault =
    defaultModelRaw !== null && typeof defaultModelRaw === "object" && !Array.isArray(defaultModelRaw)
      ? (defaultModelRaw as Record<string, unknown>)
      : null;
  if (rawProviders === obj["providers"]) {
    const after = await loadConfig(paths);
    if (after?.defaultModel === undefined && after?.providers !== undefined) {
      const providerName =
        importedDefault !== null && typeof importedDefault["provider"] === "string"
          ? importedDefault["provider"]
          : typeof active === "string"
            ? active
            : null;
      const modelId = importedDefault !== null && typeof importedDefault["model"] === "string" ? importedDefault["model"] : undefined;
      if (providerName !== null && Object.hasOwn(after.providers, providerName)) {
        const profile = after.providers[providerName]!;
        const fallback = profile.model ?? (modelId !== undefined && modelId.length > 0 ? modelId : undefined);
        if (fallback !== undefined) await saveDefaultModel(paths, { provider: providerName, model: fallback });
        else if (typeof active === "string") await saveActiveProvider(paths, active);
      } else if (typeof active === "string" && Object.hasOwn(after.providers, active)) {
        await saveActiveProvider(paths, active);
      }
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

export interface ProviderKeyCheck {
  keyId: string;
  label?: string;
  status: "valid" | "invalid" | "missing" | "error";
  modelCount?: number;
  models?: string[];
  error?: string;
}

export interface ProviderCheckResult {
  name: string;
  status: "valid" | "invalid" | "missing" | "error";
  kind: ProviderKind;
  baseUrl: string;
  /** Per-key results when the profile has keys. */
  keys?: ProviderKeyCheck[];
  modelCount?: number;
  models?: string[];
  error?: string;
  checkedAt: number;
}

/** Verify one provider profile by listing its models with its active key (and every saved key). */
export async function checkProviderStatus(
  name: string,
  profile: ProviderProfile,
  opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<ProviderCheckResult> {
  const checkedAt = Date.now();
  const preset = presetFor(profile.kind);
  const keys = profile.keys ?? [];
  const keyChecks: ProviderKeyCheck[] = [];
  const targets = keys.length > 0 ? keys : [{ id: "default", apiKey: profile.apiKey ?? "" }];
  for (const key of targets) {
    const label = key.label !== undefined && key.label.length > 0 ? key.label : undefined;
    if (!preset.keyOptional && key.apiKey.trim().length === 0) {
      keyChecks.push({ keyId: key.id, ...(label !== undefined ? { label } : {}), status: "missing", error: "No API key saved." });
      continue;
    }
    try {
      const client = new ChatClient({
        baseUrl: profile.baseUrl,
        kind: profile.kind,
        ...(key.apiKey ? { apiKey: key.apiKey } : {}),
        ...(opts.env ? { env: opts.env } : {}),
      });
      const models = await client.listModels(AbortSignal.timeout(opts.timeoutMs ?? 12_000));
      keyChecks.push({
        keyId: key.id,
        ...(label !== undefined ? { label } : {}),
        status: "valid",
        modelCount: models.length,
        models: models.map((m) => m.id),
      });
    } catch (err) {
      if (err instanceof ApiError && err.kind === "auth") {
        keyChecks.push({ keyId: key.id, ...(label !== undefined ? { label } : {}), status: "invalid", error: err.message });
      } else {
        keyChecks.push({
          keyId: key.id,
          ...(label !== undefined ? { label } : {}),
          status: "error",
          error: describeApiError(err).split("\n")[0] ?? (err instanceof Error ? err.message : String(err)),
        });
      }
    }
  }
  const rank = (s: ProviderKeyCheck["status"]): number => (s === "valid" ? 0 : s === "error" ? 1 : s === "missing" ? 2 : 3);
  const worst = [...keyChecks].sort((a, b) => rank(b.status) - rank(a.status))[0];
  const active = activeKeyOf(profile);
  const activeCheck = keyChecks.find((k) => k.keyId === (active?.id ?? "default")) ?? worst;
  const status = activeCheck?.status ?? "missing";
  return {
    name,
    status,
    kind: profile.kind,
    baseUrl: profile.baseUrl,
    ...(keyChecks.length > 0 ? { keys: keyChecks } : {}),
    ...(activeCheck?.modelCount !== undefined ? { modelCount: activeCheck.modelCount } : {}),
    ...(activeCheck?.models !== undefined ? { models: activeCheck.models } : {}),
    ...(activeCheck?.error !== undefined ? { error: activeCheck.error } : {}),
    checkedAt,
  };
}

/** Shared status line for undelivered exec results kept across turns. */
export function formatPendingExecNotice(count: number): string {
  return `${count} exec result${count === 1 ? "" : "s"} kept - send any message or /continue to hand ${count === 1 ? "it" : "them"} back to the model.`;
}
