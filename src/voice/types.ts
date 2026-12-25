/**
 * Shared voice harness types. See docs/SURVEY.md for how the voice core fits
 * the rest of sheyna.
 */

/** The three languages the voice harness supports. */
export type Lang = "hi-IN" | "mr-IN" | "en-IN";

export const LANGS: readonly Lang[] = ["hi-IN", "mr-IN", "en-IN"];

export function isLang(value: unknown): value is Lang {
  return value === "hi-IN" || value === "mr-IN" || value === "en-IN";
}

/** English name of a supported language, for prompts. */
export function languageName(lang: Lang): string {
  return lang === "hi-IN" ? "Hindi" : lang === "mr-IN" ? "Marathi" : "English";
}

/** A student's utterance after the term resolver ran over it. */
export interface Utterance {
  /** What was said or typed, untouched. */
  original: string;
  lang: Lang;
  /** Original text with repo terms replaced by their canonical names. */
  resolved: string;
  /** Spans that must survive translation unchanged (terms, paths, code, errors). */
  protected: string[];
}

/** Which input form a provider/model wants. Set per model, never as scattered conditionals. */
export interface ModelProfile {
  provider: string;
  model: string;
  input: "native" | "english";
}

/** What the student asked for, confirmed before any file changes. */
export interface Intent {
  kind: "edit" | "explain";
  /** Restated plan in the student's language, naming the files. */
  summary: string;
  /** Workspace-relative paths the edit is allowed to touch. */
  files: string[];
}
