/**
 * Prepare completed assistant replies for text-to-speech. Code blocks, Markdown
 * syntax and excess length are removed before the text reaches Sarvam.
 */
import { SARVAM_TTS_MAX_CHARS } from "./sarvam-speech.js";
import type { Lang } from "./types.js";

/** Plain spoken form of a reply, capped at the Sarvam TTS limit. */
export function formatReplyForSpeech(text: string, maxChars = SARVAM_TTS_MAX_CHARS): string {
  let out = text.replace(/\r\n?/g, "\n");
  out = out.replace(/```[\s\S]*?```/g, " ");
  out = out.replace(/~~~[\s\S]*?~~~/g, " ");
  out = out.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  out = out.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  out = out.replace(/`([^`\n]+)`/g, "$1");
  out = out
    .split("\n")
    .map((line) => line.replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|(?:[-*+]|\d+[.)])\s+)/, ""))
    .join("\n");
  out = out.replace(/\*\*([^*]+)\*\*/g, "$1");
  out = out.replace(/__([^_]+)__/g, "$1");
  out = out.replace(/(^|[^\w])[*_]([^*_\n]+)[*_](?=$|[^\w])/g, "$1$2");
  out = out
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (out.length <= maxChars) return out;
  const slice = out.slice(0, maxChars);
  const boundary = Math.max(
    slice.lastIndexOf(". "),
    slice.lastIndexOf("। "),
    slice.lastIndexOf("? "),
    slice.lastIndexOf("! "),
    slice.lastIndexOf("\n"),
  );
  if (boundary > maxChars * 0.2) return slice.slice(0, boundary + 1).trim();
  return slice.trimEnd();
}

/** Pick a Sarvam voice language for reply text from a saved setting or script. */
export function speechLangForText(text: string, setting?: string): Lang {
  if (setting === "hi-IN" || setting === "mr-IN" || setting === "en-IN") return setting;
  if (setting === "hinglish") return "hi-IN";
  if (/[\u0900-\u097F]/.test(text)) return "hi-IN";
  if (setting === "auto") return "en-IN";
  return /[\u0900-\u097F]/.test(text) ? "hi-IN" : "en-IN";
}
