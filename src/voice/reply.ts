/**
 * Detect when the student says how they want the reply written ("reply in
 * English", "Hinglish me batao", "मराठीत सांगा") while speaking or typing in
 * any supported language. The input language stays whatever the student spoke;
 * only the reply style changes.
 */
import type { Lang, ReplyLang } from "./types.js";

const HINGLISH_RE = /\bhinglish\b|हिंग्लिश|हिंग्लीश|हिंग्लिशात/i;
const ENGLISH_PATTERNS: readonly RegExp[] = [
  /\b(?:reply|respond|answer|explain|write|talk|speak|batao|samjhao|bolo)\b[^\n.!?]{0,40}\benglish\b/i,
  /\benglish\s*(?:me|mein|main|madhe|में|मध्ये)\b/i,
  /(?:इंग्लिश|इंग्रजी|अंग्रेजी|अंग्रेज़ी)\s*(?:में|मध्ये|मे)|इंग्रजीत|इंग्लिशात/,
];
const HINDI_PATTERNS: readonly RegExp[] = [
  /\b(?:reply|respond|answer|explain|write|batao|samjhao|bolo)\b[^\n.!?]{0,30}\bhindi\b/i,
  /\bhindi\s*(?:me|mein)\b/i,
  /(?:हिंदी|हिन्दी)\s*(?:में|मे)|हिंदी\s*में\s*(?:जवाब|बताओ|समझाओ|बोलो|उत्तर)/,
];
const MARATHI_PATTERNS: readonly RegExp[] = [
  /\b(?:reply|respond|answer|explain|write|batao|samjhao|bolo)\b[^\n.!?]{0,30}\bmarathi\b/i,
  /\bmarathi\s*(?:me|mein|madhe)\b/i,
  /मराठी(?:त|\s*मध्ये|\s*में)|मराठीत\s*(?:उत्तर|सांगा|बोला|बोल)/,
];

function firstIndex(patterns: readonly RegExp[], text: string): number {
  let best = -1;
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match !== null && (best < 0 || match.index < best)) best = match.index;
  }
  return best;
}

/**
 * The reply language the student asked for in this message, or undefined when
 * they did not mention one. The earliest mention wins when several appear.
 */
export function detectReplyPreference(text: string): ReplyLang | undefined {
  const t = text.trim();
  if (t.length === 0) return undefined;
  const found: Array<{ reply: ReplyLang; index: number }> = [];
  const hinglish = HINGLISH_RE.exec(t);
  if (hinglish !== null) found.push({ reply: "hinglish", index: hinglish.index });
  const english = firstIndex(ENGLISH_PATTERNS, t);
  if (english >= 0) found.push({ reply: "en-IN", index: english });
  const hindi = firstIndex(HINDI_PATTERNS, t);
  if (hindi >= 0) found.push({ reply: "hi-IN", index: hindi });
  const marathi = firstIndex(MARATHI_PATTERNS, t);
  if (marathi >= 0) found.push({ reply: "mr-IN", index: marathi });
  if (found.length === 0) return undefined;
  found.sort((a, b) => a.index - b.index);
  return found[0]!.reply;
}

/**
 * Pick the reply language for this turn and what to remember for later turns.
 * A preference stated in the message wins and is remembered for the session;
 * otherwise the remembered preference applies; otherwise reply in the input language.
 */
export function chooseReplyLanguage(
  detected: ReplyLang | undefined,
  remembered: ReplyLang | null,
  inputLang: Lang,
): { reply: ReplyLang; remembered: ReplyLang | null } {
  if (detected !== undefined) return { reply: detected, remembered: detected };
  return { reply: remembered ?? inputLang, remembered };
}
