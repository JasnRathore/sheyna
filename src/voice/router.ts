/**
 * Language router: decides whether the coding model gets the resolved original
 * text (Sarvam models) or an English brief (everything else), and produces
 * that input. The explanation always comes back in the student's language.
 */
import { translateWithProtection } from "./protect.js";
import type { Lang, ModelProfile, Utterance } from "./types.js";

export type ModelInputKind = ModelProfile["input"];

export interface RouteOptions {
  provider: string;
  model: string;
  /** Provider kind ("sarvam" | "openai-compatible"); Sarvam defaults to native. */
  providerKind?: string;
  /** Saved overrides keyed by "provider/model". */
  routes?: Readonly<Record<string, ModelInputKind>>;
}

/** Default routing for a model when no override is saved. */
export function defaultModelInput(providerKind: string | undefined, model: string): ModelInputKind {
  if ((providerKind ?? "").toLowerCase() === "sarvam") return "native";
  if (/^sarvam/i.test(model)) return "native";
  return "english";
}

export function routeKey(provider: string, model: string): string {
  return `${provider}/${model}`;
}

/** Build the ModelProfile for a session's selected (provider, model). */
export function resolveModelProfile(opts: RouteOptions): ModelProfile {
  const override = opts.routes?.[routeKey(opts.provider, opts.model)];
  const input = override ?? defaultModelInput(opts.providerKind, opts.model);
  return { provider: opts.provider, model: opts.model, input };
}

export type TranslateFn = (text: string, opts: { from: Lang; to: Lang }) => Promise<string>;

export interface RoutedInput {
  profile: ModelProfile;
  /** What the coding model receives. */
  text: string;
  /** True when `text` is a translation (English route) rather than the resolved original. */
  translated: boolean;
  /** Why the English route fell back to the resolved original text, if it did. */
  fallback?: "translation_failed" | "placeholder_lost" | "unavailable";
}

/**
 * Produce the model input for an utterance. Native profiles get the resolved
 * original; English profiles get an English brief with protected spans kept
 * intact. Never throws: translation problems fall back to the resolved original.
 */
export async function routeUtterance(
  utterance: Utterance,
  profile: ModelProfile,
  translate?: TranslateFn,
  signal?: AbortSignal,
): Promise<RoutedInput> {
  if (profile.input === "native") return { profile, text: utterance.resolved, translated: false };
  if (translate === undefined) return { profile, text: utterance.resolved, translated: false, fallback: "unavailable" };
  const result = await translateWithProtection(utterance.resolved, {
    terms: utterance.protected,
    translate: (masked) => translate(masked, { from: utterance.lang, to: "en-IN" }),
  });
  void signal;
  if (result.usedOriginal) {
    return {
      profile,
      text: result.text,
      translated: false,
      fallback: result.reason === "placeholder_lost" ? "placeholder_lost" : "translation_failed",
    };
  }
  return { profile, text: result.text, translated: true };
}
