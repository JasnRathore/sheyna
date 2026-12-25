/**
 * Provider presets and known model metadata.
 *
 * Every provider sheyna talks to speaks the OpenAI Chat Completions protocol.
 * Sarvam is a first-class preset (base URL, auth headers, model catalogue,
 * reasoning levels, context windows); any other OpenAI-compatible endpoint is
 * configured with its own base URL and optional API key.
 */

export type ProviderKind = "sarvam" | "openai-compatible";

export interface ProviderPreset {
  kind: ProviderKind;
  label: string;
  defaultBaseUrl: string;
  /** Environment variable that supplies the API key for this preset. */
  envKey: string;
  /** API key is optional (local servers often run without one). */
  keyOptional: boolean;
  keyUrl: string;
}

export const SARVAM_BASE_URL = "https://api.sarvam.ai/v2";
export const OPENAI_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_SARVAM_MODEL = "sarvam-105b";

export const PROVIDER_PRESETS: Record<ProviderKind, ProviderPreset> = {
  sarvam: {
    kind: "sarvam",
    label: "Sarvam AI",
    defaultBaseUrl: SARVAM_BASE_URL,
    envKey: "SARVAM_API_KEY",
    keyOptional: false,
    keyUrl: "https://dashboard.sarvam.ai/",
  },
  "openai-compatible": {
    kind: "openai-compatible",
    label: "OpenAI-compatible API",
    defaultBaseUrl: OPENAI_BASE_URL,
    envKey: "OPENAI_API_KEY",
    keyOptional: true,
    keyUrl: "https://platform.openai.com/api-keys",
  },
};

/** One saved API key for a provider. A provider may hold several (work, personal, ...). */
export interface ProviderKey {
  /** Stable id, unique within the provider profile. */
  id: string;
  /** Optional human label ("work", "free tier", ...). */
  label?: string;
  apiKey: string;
  /** Epoch ms of the last request that used this key, when known. */
  lastUsedAt?: number;
}

/** A named provider connection saved in config.json. */
export interface ProviderProfile {
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  /**
   * All saved keys for this provider. The first key is the default; `activeKeyId`
   * picks another. Legacy configs with a single `apiKey` are read as one key
   * with id `"default"`, and `apiKey` is kept in sync with the active key on write.
   */
  keys?: ProviderKey[];
  /** Key used for requests from this provider. Absent means the first key. */
  activeKeyId?: string;
  /** Legacy single-key field; mirrors the active key. Read when `keys` is absent. */
  apiKey?: string;
  /** Extra model ids to offer when /models is unavailable or incomplete. */
  models?: string[];
  /** Preferred model for this provider (the default for a fresh selection). */
  model?: string;
  /** Output token budget sent as `max_tokens`. */
  maxTokens?: number;
}

/** The key a request to `profile` uses: the active key, else the first one. */
export function activeKeyOf(profile: ProviderProfile): ProviderKey | undefined {
  const keys = profile.keys ?? [];
  if (keys.length === 0) return undefined;
  if (profile.activeKeyId !== undefined) {
    const active = keys.find((k) => k.id === profile.activeKeyId);
    if (active !== undefined) return active;
  }
  return keys[0];
}

/** The API key string a request to `profile` uses (empty when none is saved). */
export function activeKeyValue(profile: ProviderProfile): string {
  return activeKeyOf(profile)?.apiKey ?? profile.apiKey ?? "";
}

export interface ModelReasoning {
  /** Values accepted by `reasoning_effort` for this model, in the provider's order. */
  efforts: readonly string[];
  defaultEffort?: string;
}

export interface ModelSpec {
  id: string;
  name: string;
  contextWindow?: number;
  supportsImages: boolean;
  reasoning?: ModelReasoning;
  /** Output token budget sent as `max_tokens` unless the user overrides it. */
  maxTokens?: number;
}

/** Models served by Sarvam's Token Factory V2 endpoint (GET https://api.sarvam.ai/v2/models). */
export const SARVAM_MODELS: readonly ModelSpec[] = [
  {
    id: "sarvam-105b",
    name: "Sarvam 105B",
    contextWindow: 128_000,
    supportsImages: false,
    reasoning: { efforts: ["low", "medium", "high"], defaultEffort: "low" },
    maxTokens: 16_384,
  },
  {
    id: "sarvam-105b-conversations",
    name: "Sarvam 105B Conversations",
    contextWindow: 32_000,
    supportsImages: false,
    maxTokens: 8_192,
  },
  {
    id: "glm5.3",
    name: "GLM 5.3",
    contextWindow: 1_048_576,
    supportsImages: false,
    reasoning: { efforts: ["low", "high", "max"], defaultEffort: "max" },
    maxTokens: 32_768,
  },
  {
    id: "glm5.3-flash",
    name: "GLM 5.3 Flash",
    contextWindow: 1_048_576,
    supportsImages: true,
    reasoning: { efforts: ["low", "high", "max"], defaultEffort: "high" },
    maxTokens: 32_768,
  },
  {
    id: "gemma4",
    name: "Gemma 4 31B",
    contextWindow: 262_144,
    supportsImages: true,
    reasoning: { efforts: ["low", "high", "max"] },
    maxTokens: 8_192,
  },
  {
    id: "deepseekv4.1-flash-1017",
    name: "DeepSeek V4.1 Flash 1017",
    contextWindow: 1_048_576,
    supportsImages: true,
    reasoning: { efforts: ["low", "high", "max"], defaultEffort: "high" },
    maxTokens: 32_768,
  },
  {
    id: "deepseekv4.1-flash-1017-interactive",
    name: "DeepSeek V4.1 Flash 1017 Interactive",
    contextWindow: 1_048_576,
    supportsImages: true,
    reasoning: { efforts: ["low", "high", "max"], defaultEffort: "high" },
    maxTokens: 32_768,
  },
  {
    id: "deepseekv4.1-flash-1214",
    name: "DeepSeek V4.1 Flash 1214",
    contextWindow: 1_048_576,
    supportsImages: true,
    reasoning: { efforts: ["low", "high", "max"], defaultEffort: "high" },
    maxTokens: 32_768,
  },
  {
    id: "deepseekv4-pro",
    name: "DeepSeek V4 Pro",
    contextWindow: 1_000_000,
    supportsImages: false,
    reasoning: { efforts: ["low", "high", "max"], defaultEffort: "high" },
    maxTokens: 32_768,
  },
  {
    id: "kimi-k3.1-pro",
    name: "Kimi K3.1 Pro",
    contextWindow: 1_048_576,
    supportsImages: true,
    reasoning: { efforts: ["low", "medium", "high", "max"], defaultEffort: "max" },
    maxTokens: 32_768,
  },
  {
    id: "qwen38-27b",
    name: "Qwen 3.8 27B",
    contextWindow: 262_144,
    supportsImages: true,
    reasoning: { efforts: ["low", "high", "max"] },
  },
];

export function presetFor(kind: ProviderKind): ProviderPreset {
  return PROVIDER_PRESETS[kind];
}

export function parseProviderKind(raw: string): ProviderKind | null {
  const value = raw.trim().toLowerCase();
  if (value === "sarvam") return "sarvam";
  if (value === "openai" || value === "openai-compatible" || value === "compatible" || value === "custom") return "openai-compatible";
  return null;
}

/** True when the URL points at Sarvam's API, whichever endpoint path it carries. */
export function looksLikeSarvam(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname.toLowerCase() === "api.sarvam.ai";
  } catch {
    return false;
  }
}

/** Normalise a base URL: trim, drop trailing slashes, require http(s). */
export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (trimmed.length === 0) throw new Error("The base URL is empty.");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("The base URL is not a valid URL: " + raw);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("The base URL must start with http:// or https://.");
  }
  return trimmed;
}

export function sarvamModelSpec(id: string): ModelSpec | undefined {
  return SARVAM_MODELS.find((m) => m.id === id);
}

export interface ModelInfo {
  id: string;
  name: string;
  contextWindow?: number;
  supportsImages: boolean;
  reasoning?: ModelReasoning;
  maxTokens?: number;
}


/** Fill in what the provider's /models response left out from the built-in Sarvam catalogue. */
export function enrichModel(kind: ProviderKind, raw: { id: string; name?: string; contextWindow?: number }): ModelInfo {
  const spec = kind === "sarvam" ? sarvamModelSpec(raw.id) : undefined;
  if (spec === undefined) {
    return {
      id: raw.id,
      name: raw.name && raw.name.length > 0 ? raw.name : raw.id,
      ...(raw.contextWindow !== undefined ? { contextWindow: raw.contextWindow } : {}),
      supportsImages: true,
    };
  }
  return {
    id: spec.id,
    name: raw.name && raw.name.length > 0 ? raw.name : spec.name,
    ...(raw.contextWindow !== undefined ? { contextWindow: raw.contextWindow } : spec.contextWindow !== undefined ? { contextWindow: spec.contextWindow } : {}),
    supportsImages: spec.supportsImages,
    ...(spec.reasoning !== undefined ? { reasoning: spec.reasoning } : {}),
    ...(spec.maxTokens !== undefined ? { maxTokens: spec.maxTokens } : {}),
  };
}

/** Build the model list for a provider from fetched models, the built-in catalogue and manual ids. */
export function buildModelCatalog(
  kind: ProviderKind,
  fetched: readonly { id: string; name?: string; contextWindow?: number }[],
  manualIds: readonly string[] = [],
): ModelInfo[] {
  const out: ModelInfo[] = [];
  const seen = new Set<string>();
  const add = (id: string, name?: string, contextWindow?: number): void => {
    if (id.length === 0 || seen.has(id)) return;
    seen.add(id);
    out.push(enrichModel(kind, { id, ...(name !== undefined ? { name } : {}), ...(contextWindow !== undefined ? { contextWindow } : {}) }));
  };
  for (const item of fetched) add(item.id, item.name, item.contextWindow);
  if (kind === "sarvam" && out.length === 0) {
    for (const spec of SARVAM_MODELS) add(spec.id);
  }
  for (const id of manualIds) add(id.trim());
  return out;
}

/** The model a provider should start with when the user did not pick one. */
export function pickDefaultModel(kind: ProviderKind, models: readonly { id: string }[]): string | undefined {
  const has = (id: string): boolean => models.some((m) => m.id === id);
  if (kind === "sarvam" && has(DEFAULT_SARVAM_MODEL)) return DEFAULT_SARVAM_MODEL;
  return models[0]?.id;
}

/**
 * Map sheyna's effort level to a value the model accepts. Models with a
 * declared set of reasoning efforts get the closest supported level; generic
 * OpenAI-compatible models receive the level unchanged.
 */
export function effortForModel(effort: string, model: ModelInfo | undefined): string | undefined {
  const reasoning = model?.reasoning;
  if (reasoning === undefined) return effort;
  if (reasoning.efforts.length === 0) return undefined;
  if (reasoning.efforts.includes(effort)) return effort;
  const wants = effort === "low" ? ["low", "min", "medium"] : effort === "high" ? ["high", "max", "medium"] : ["medium", "high", "low"];
  for (const candidate of wants) if (reasoning.efforts.includes(candidate)) return candidate;
  return reasoning.defaultEffort ?? reasoning.efforts[0];
}

/** Model metadata lookup used by the CLI and doctor. */
export function modelInfoOf(models: readonly ModelInfo[], id: string): ModelInfo | undefined {
  return models.find((m) => m.id === id);
}
