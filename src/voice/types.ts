/** Shared voice input types. */

/** The three languages speech input supports. */
export type Lang = "hi-IN" | "mr-IN" | "en-IN";

export const LANGS: readonly Lang[] = ["hi-IN", "mr-IN", "en-IN"];

export function isLang(value: unknown): value is Lang {
  return value === "hi-IN" || value === "mr-IN" || value === "en-IN";
}

/** English name of a supported language, for prompts. */
export function languageName(lang: Lang): string {
  return lang === "hi-IN" ? "Hindi" : lang === "mr-IN" ? "Marathi" : "English";
}

/**
 * The language a reply is written and spoken in. `hinglish` is Hindi in
 * Devanagari mixed naturally with English words, read with Sarvam's hi-IN voice.
 */
export type ReplyLang = Lang | "hinglish";

export function isReplyLang(value: unknown): value is ReplyLang {
  return isLang(value) || value === "hinglish";
}

export function replyLanguageName(reply: ReplyLang): string {
  return reply === "hinglish" ? "Hinglish" : languageName(reply);
}

/** One-sentence instruction telling the model how to write its reply. */
export function replyInstruction(reply: ReplyLang): string {
  if (reply === "hinglish") {
    return 'Write in Hinglish: Hindi in Devanagari mixed naturally with English words (for example "login check ठीक कर दिया है, अब test pass होता है"). Keep identifiers, file paths and programming terms in English.';
  }
  return `Write in ${languageName(reply)} (${reply}). Keep identifiers, file paths and programming terms in English.`;
}

/** A spoken utterance after the term resolver ran over it. */
export interface Utterance {
  /** What was said, untouched. */
  original: string;
  lang: Lang;
  /** Original text with repo terms replaced by their canonical names. */
  resolved: string;
  /** Spans that must survive rewriting unchanged (terms, paths, code, errors). */
  protected: string[];
}
