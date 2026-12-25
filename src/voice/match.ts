/**
 * Term resolver: turns a student's spoken/typed utterance into an Utterance
 * with repo terms replaced by their canonical names.
 *
 * - Spoken phrases like "user service chi file" match glossary aliases built
 *   from camelCase / snake_case / kebab-case splits.
 * - Devanagari words are compared by a rough phonetic skeleton, so "फाइल"
 *   can still point at `file`.
 * - When two glossary entries are equally close, the phrase is reported as
 *   ambiguous and never resolved silently; the caller asks the student.
 */
import type { Glossary, GlossaryEntry, GlossaryKind } from "./glossary.js";
import { protectText } from "./protect.js";
import type { Lang, Utterance } from "./types.js";

export interface MatchCandidate {
  term: string;
  kind: GlossaryKind;
  path?: string;
  score: number;
  matched: string;
}

export interface AmbiguousPhrase {
  /** Key the caller echoes back in `choices` once the student picks. */
  key: string;
  /** The phrase as it appeared in the utterance. */
  phrase: string;
  candidates: MatchCandidate[];
}

export interface ResolveResult {
  utterance: Utterance;
  /** Phrases that need a question before they can be resolved. */
  ambiguous: AmbiguousPhrase[];
  /** Terms that were resolved (canonical glossary terms). */
  matched: MatchCandidate[];
}

export interface ResolveOptions {
  /** The language chosen for the session; helps separate Hindi and Marathi. */
  langHint?: Lang;
  /** Answers to earlier ambiguity questions: phrase key (or lower-case phrase) -> chosen canonical term, or "" to keep the words as said. */
  choices?: Readonly<Record<string, string>>;
}

const KIND_WEIGHT: Record<GlossaryKind, number> = { symbol: 8, file: 7, script: 5, package: 4, dir: 3 };
const AMBIGUITY_MARGIN = 8;
const MIN_SCORE = 55;

// ---------- tokenizing ----------

// \p{M} keeps Devanagari vowel signs (marks) inside their word.
const TOKEN_RE = /[\p{L}\p{M}\p{N}_]+(?:[._\-/\\][\p{L}\p{M}\p{N}_]+)*/gu;

export interface Token {
  text: string;
  lower: string;
  start: number;
  end: number;
}

function tokenize(text: string): Token[] {
  const out: Token[] = [];
  for (const m of text.matchAll(TOKEN_RE)) {
    const raw = m[0];
    out.push({ text: raw, lower: raw.toLowerCase(), start: m.index, end: m.index + raw.length });
  }
  return out;
}

function aliasKey(text: string): string {
  return tokenize(text)
    .map((t) => t.lower)
    .join(" ");
}

// ---------- Devanagari transliteration + phonetic skeleton ----------

const DEV_VOWELS: Record<string, string> = {
  अ: "a", आ: "aa", इ: "i", ई: "ee", उ: "u", ऊ: "oo", ऋ: "ri", ए: "e", ऐ: "ai", ओ: "o", औ: "au",
};
const DEV_MATRAS: Record<string, string> = {
  "\u093E": "aa", "\u093F": "i", "\u0940": "ee", "\u0941": "u", "\u0942": "oo", "\u0943": "ri",
  "\u0947": "e", "\u0948": "ai", "\u094B": "o", "\u094C": "au", "\u0902": "n", "\u0901": "n", "\u0903": "h",
};
const DEV_CONSONANTS: Record<string, string> = {
  क: "k", ख: "kh", ग: "g", घ: "gh", ङ: "ng",
  च: "ch", छ: "chh", ज: "j", झ: "jh", ञ: "ny",
  ट: "t", ठ: "th", ड: "d", ढ: "dh", ण: "n",
  त: "t", थ: "th", द: "d", ध: "dh", न: "n",
  प: "p", फ: "f", ब: "b", भ: "bh", म: "m",
  य: "y", र: "r", ल: "l", ळ: "l", व: "v",
  श: "sh", ष: "sh", स: "s", ह: "h",
  ज़: "z", फ़: "f", ख़: "kh", ग़: "g", ड़: "r", ढ़: "rh",
};
const VIRAMA = "\u094D";

/** Rough Devanagari-to-Latin transliteration, good enough for phonetic comparison. */
export function transliterateDevanagari(word: string): string {
  let out = "";
  for (let i = 0; i < word.length; i++) {
    const ch = word[i]!;
    if (ch in DEV_CONSONANTS) {
      out += DEV_CONSONANTS[ch];
      const next = word[i + 1];
      if (next === VIRAMA) {
        i++;
      } else if (next !== undefined && next in DEV_MATRAS) {
        out += DEV_MATRAS[next];
        i++;
        if (next === "\u0902" || next === "\u0901") {
          // anusvara after a consonant: no inherent vowel
        }
      } else {
        out += "a";
      }
    } else if (ch in DEV_VOWELS) {
      out += DEV_VOWELS[ch];
    } else if (ch in DEV_MATRAS) {
      out += DEV_MATRAS[ch];
    } else if (ch === VIRAMA) {
      // stray virama
    } else if (/\s/.test(ch)) {
      out += " ";
    }
  }
  return out;
}

/** Consonant skeleton used for approximate phonetic matching (file ~ फाइल, service ~ सर्विस). */
export function phoneticSkeleton(word: string): string {
  let w = (DEVANAGARI_RE.test(word) ? transliterateDevanagari(word) : word).toLowerCase();
  w = w
    .replace(/ph/g, "f")
    .replace(/bh/g, "b")
    .replace(/dh/g, "d")
    .replace(/th/g, "t")
    .replace(/kh/g, "k")
    .replace(/gh/g, "g")
    .replace(/chh/g, "c")
    .replace(/ch/g, "c")
    .replace(/sh/g, "s")
    .replace(/ksh/g, "x")
    .replace(/gy/g, "g")
    .replace(/z/g, "j");
  w = w.replace(/c(?=[eiy])/g, "s");
  w = w.replace(/[aeiouy]/g, "");
  w = w.replace(/(.)\1+/g, "$1");
  return w;
}

const DEVANAGARI_RE = /[\u0900-\u097F]/;

/**
 * Common Hindi/Marathi function words and verbs. They are never repo terms, and
 * phonetic matching on them collides with short Latin names (मैं ~ menu/mono/main).
 */
const PHONETIC_STOPWORDS = new Set([
  "मैं", "मुझे", "मेरा", "मेरी", "मेरे", "मुझको", "तुम", "तुम्हारा", "तुम्हारी", "तुम्हारे", "आप", "आपका", "आपकी", "आपके",
  "हम", "हमें", "हमारा", "हमारी", "हमारे", "यह", "यहाँ", "वह", "वहाँ", "ये", "वो", "वे", "एक", "कोई", "कुछ", "सब", "सभी",
  "और", "या", "लेकिन", "पर", "पण", "का", "की", "के", "को", "से", "में", "तक", "लिए", "लिये", "साथ", "बिना", "है", "हैं",
  "हो", "हूँ", "हूं", "था", "थी", "थे", "हुआ", "हुई", "हुए", "करो", "करें", "कर", "करा", "करूँ", "करूं", "करू", "करतो",
  "करते", "करता", "करून", "आहे", "आहेत", "होता", "होती", "होते", "नाही", "नको", "नका", "मला", "आम्ही", "तुम्ही",
  "त्यांना", "त्याला", "तिचा", "त्याचा", "माझा", "माझी", "माझे", "तुझा", "तुझी", "तुझे", "चा", "ची", "चे", "च्या",
  "मध्ये", "साठी", "सोबत", "वर", "खाली", "आता", "नंतर", "कारण", "म्हणून", "जर", "तर", "आणि", "किंवा", "हे", "ही", "हा",
  "ते", "ती", "तो", "त्या", "असे", "असा", "अशी", "काय", "कसे", "कसा", "कशी", "कुठे", "कधी", "बदल", "बदलो", "बदला",
  "बदलायचा", "बदलायची", "बदलायचे", "ठीक", "द्या", "दो", "सांगा", "बताओ", "समजाओ", "समझाओ", "लिखो", "लिखा", "दिखाओ",
  "दाखवा", "वापर", "वापरा", "कृपया", "जरा", "थोड", "थोडा", "थोडे", "आणखी", "पुन्हा", "सध्या", "आज", "उद्या", "नंतर",
]);

// ---------- language detection ----------

const MARATHI_MARKERS = [
  "आहे", "आहेत", "नाही", "करा", "करतो", "करते", "मला", "माझा", "माझी", "माझे", "तुम्ही", "आणि", "मध्ये",
  "साठी", "ची", "चा", "चे", "च्या", "होत", "नको", "पण", "करून", "द्या", "सांगा", "पाहिजे", "कशी", "कसा",
  "काय", "कुठे", "आता", "थोड", "हव", "वापर", "बघ", "झाल", "गेल",
];
const HINDI_MARKERS = [
  "है", "हैं", "नहीं", "करो", "करें", "मुझे", "मेरा", "मेरी", "आप", "और", "में", "के", "की", "का", "को", "से",
  "चाहिए", "बताओ", "समझाओ", "क्या", "क्यों", "कहाँ", "अब", "लेकिन", "इसे", "उसे", "यह", "वह", "होता", "गया",
  "गई", "दो", "कर", "दिखाओ", "ठीक",
];
const ROMAN_MARATHI = [
  "aahe", "ahe", "aahet", "ahet", "nahi", "nay", "mala", "tula", "tyala", "aani", "ani", "madhe", "sathi", "karto",
  "karte", "karta", "karaycha", "karaychi", "karayche", "kara", "karun", "pahije", "havi", "havo", "bagh", "bagha",
  "kay", "kaay", "kasa", "kashi", "kuthe", "zala", "zali", "zale", "hoil", "hota", "hoti", "hote", "aata", "sanga",
  "dakhva", "badla", "badli", "theek", "thik",
];
const ROMAN_HINDI = [
  "hai", "hain", "nahin", "nahi", "karo", "karen", "karna", "karni", "karne", "karunga", "kardo", "kar", "mujhe",
  "muje", "mera", "meri", "mere", "aap", "aur", "mein", "chahiye", "chaiye", "batao", "samjhao", "kya", "kyun", "kyon",
  "dikhao", "dikhana", "banao", "banana", "chalao", "chala", "lagao", "lagana", "theek", "thik", "acha", "accha",
  "kuch", "sab", "kyunki", "phir", "abhi", "baad", "pehle", "yaar", "bhai", "thoda", "zara", "matlab", "samajh",
];

function markerScore(words: readonly string[], markers: readonly string[]): number {
  let score = 0;
  for (const w of words) {
    for (const marker of markers) {
      // Prefix matching only for longer markers so short words like "kar" do not swallow Marathi "kara"/"karta".
      if (w === marker || (marker.length >= 4 && w.startsWith(marker))) {
        score++;
        break;
      }
    }
  }
  return score;
}

/** Raw language signals behind detectLang (useful in tests and debugging). */
export function languageSignals(text: string): { devanagari: boolean; mr: number; hi: number; words: string[] } {
  const lowerWords = tokenize(text).map((t) => t.lower);
  return {
    devanagari: DEVANAGARI_RE.test(text),
    mr: markerScore(lowerWords, MARATHI_MARKERS) + markerScore(lowerWords, ROMAN_MARATHI),
    hi: markerScore(lowerWords, HINDI_MARKERS) + markerScore(lowerWords, ROMAN_HINDI),
    words: lowerWords,
  };
}

/** Guess the utterance language from script and common words; the session hint wins over weak evidence. */
export function detectLang(text: string, hint?: Lang): Lang {
  const { devanagari: hasDevanagari, mr, hi } = languageSignals(text);
  if (hint !== undefined && hint !== "en-IN" && (hasDevanagari || mr > 0 || hi > 0)) return hint;
  if (hasDevanagari) {
    if (mr > hi) return "mr-IN";
    if (hi > mr) return "hi-IN";
    return hint ?? "hi-IN";
  }
  if (mr > hi) return "mr-IN";
  if (hi > mr) return "hi-IN";
  return hint ?? "en-IN";
}

// ---------- matching ----------

interface AliasTarget {
  entry: GlossaryEntry;
  /** How many words the alias has; longer aliases score higher. */
  words: number;
  /** True when the alias is the exact term or path. */
  exact: boolean;
}

interface MatchIndex {
  aliases: Map<string, AliasTarget[]>;
  skeletons: Map<string, AliasTarget[]>;
  exactTerms: Array<{ lower: string; entry: GlossaryEntry }>;
}

const indexCache = new WeakMap<Glossary, MatchIndex>();

function skeletonAliases(aliases: readonly string[]): string[] {
  const out: string[] = [];
  for (const alias of aliases) {
    for (const tok of tokenize(alias)) {
      if (tok.lower.length >= 3 && !DEVANAGARI_RE.test(tok.lower)) {
        const sk = phoneticSkeleton(tok.lower);
        if (sk.length >= 2) out.push(sk);
      }
    }
  }
  return out;
}

function indexFor(glossary: Glossary): MatchIndex {
  const cached = indexCache.get(glossary);
  if (cached !== undefined) return cached;
  const aliases = new Map<string, AliasTarget[]>();
  const skeletons = new Map<string, AliasTarget[]>();
  const exactTerms: Array<{ lower: string; entry: GlossaryEntry }> = [];
  const addAlias = (map: Map<string, AliasTarget[]>, key: string, target: AliasTarget): void => {
    if (key.length === 0) return;
    const list = map.get(key);
    if (list === undefined) map.set(key, [target]);
    else if (!list.some((t) => t.entry.term === target.entry.term)) list.push(target);
  };
  for (const entry of glossary.entries) {
    const lowerTerm = entry.term.toLowerCase();
    if (lowerTerm.length >= 3) exactTerms.push({ lower: lowerTerm, entry });
    const forms = [...new Set<string>([entry.term, ...entry.aliases])];
    for (const form of forms) {
      const key = aliasKey(form);
      if (key.length === 0) continue;
      const words = key.split(" ").length;
      const target: AliasTarget = { entry, words, exact: form.toLowerCase() === lowerTerm };
      addAlias(aliases, key, target);
      // Compound forms without a space ("userservice") help when speech merges words.
      const compact = key.replace(/ /g, "");
      if (compact !== key && words > 1) addAlias(aliases, compact, target);
    }
    for (const sk of skeletonAliases(forms)) {
      addAlias(skeletons, sk, { entry, words: 1, exact: false });
    }
  }
  const index: MatchIndex = { aliases, skeletons, exactTerms };
  indexCache.set(glossary, index);
  return index;
}

interface Group {
  key: string;
  phrase: string;
  start: number;
  end: number;
  candidates: Map<string, MatchCandidate>;
}

function addCandidate(groups: Map<string, Group>, key: string, phrase: string, start: number, end: number, candidate: MatchCandidate): void {
  let group = groups.get(key);
  if (group === undefined) {
    group = { key, phrase, start, end, candidates: new Map() };
    groups.set(key, group);
  }
  const existing = group.candidates.get(candidate.term);
  if (existing === undefined || candidate.score > existing.score) group.candidates.set(candidate.term, candidate);
  if (start < group.start) group.start = start;
  if (end > group.end) group.end = end;
}

function boundaryOk(text: string, start: number, end: number): boolean {
  const before = start > 0 ? text[start - 1]! : "";
  const after = end < text.length ? text[end]! : "";
  const edge = /[A-Za-z0-9_./\\-]/;
  return !edge.test(before) && !edge.test(after);
}

const FILE_CUES = new Set(["file", "files", "फाइल", "फाईल", "फ़ाइल"]);
const SYMBOL_CUES = new Set(["function", "functions", "फंक्शन", "फ़ंक्शन", "method", "function.", "helper", "class"]);

/** Context bonus: "user service ... file" favours a file, "... function" favours a symbol. */
function contextBonus(tokens: readonly Token[], afterIndex: number, kind: GlossaryKind): number {
  let bonus = 0;
  for (let k = afterIndex; k < Math.min(tokens.length, afterIndex + 3); k++) {
    const word = tokens[k]!.lower;
    if (FILE_CUES.has(word)) bonus = Math.max(bonus, kind === "file" ? 40 : 0);
    if (SYMBOL_CUES.has(word)) bonus = Math.max(bonus, kind === "symbol" ? 40 : 0);
  }
  return bonus;
}

function toCandidate(entry: GlossaryEntry, score: number, matched: string): MatchCandidate {
  return { term: entry.term, kind: entry.kind, ...(entry.path !== undefined ? { path: entry.path } : {}), score, matched };
}

/**
 * Resolve repo terms in an utterance. Returns the (partially) resolved
 * Utterance plus any phrases that need the student's choice.
 */
export function resolveUtterance(text: string, glossary: Glossary, opts: ResolveOptions = {}): ResolveResult {
  const index = indexFor(glossary);
  const groups = new Map<string, Group>();
  const tokens = tokenize(text);

  // 1. Whole terms and known aliases appearing verbatim (paths, symbols, file names).
  const lowerText = text.toLowerCase();
  for (const { lower, entry } of index.exactTerms) {
    let at = lowerText.indexOf(lower);
    while (at >= 0) {
      const end = at + lower.length;
      if (boundaryOk(text, at, end)) {
        const matched = text.slice(at, end);
        const key = aliasKey(matched);
        addCandidate(groups, key, matched, at, end, toCandidate(entry, 100 + KIND_WEIGHT[entry.kind], matched));
      }
      at = lowerText.indexOf(lower, at + lower.length);
    }
  }

  // 2. Token windows matched against glossary aliases ("user service" -> userService.ts).
  const maxWindow = 5;
  for (let i = 0; i < tokens.length; i++) {
    for (let size = 1; size <= maxWindow && i + size <= tokens.length; size++) {
      const slice = tokens.slice(i, i + size);
      const key = slice.map((t) => t.lower).join(" ");
      const start = slice[0]!.start;
      const end = slice[slice.length - 1]!.end;
      const phrase = text.slice(start, end);
      const targets = index.aliases.get(key);
      if (targets !== undefined) {
        for (const target of targets) {
          const kind = target.entry.kind;
          const score = 70 + (target.words - 1) * 4 + KIND_WEIGHT[kind] + contextBonus(tokens, i + size, kind);
          addCandidate(groups, key, phrase, start, end, toCandidate(target.entry, score, phrase));
        }
      }
      if (size === 1 && DEVANAGARI_RE.test(slice[0]!.text)) {
        const raw = slice[0]!.text;
        const translit = phoneticSkeleton(raw);
        // Skip common function words and only trust a phonetic match that points at
        // a small, discriminative set of entries (short skeletons collide with names like menu/mono/main).
        const discriminative = translit.length >= 3 ? (ph: AliasTarget[] | undefined) => ph !== undefined && ph.length <= 4 : (ph: AliasTarget[] | undefined) => ph !== undefined && ph.length === 1;
        // Very short words (मैं, में, है, क्या) are grammar, not repo terms; Indian words for repo
        // concepts (फाइल, सर्विस, लॉगिन) are at least four characters.
        const phonetic = [...raw].length < 4 || PHONETIC_STOPWORDS.has(raw.toLowerCase()) ? undefined : index.skeletons.get(translit);
        if (translit.length >= 2 && discriminative(phonetic)) {
          for (const target of phonetic!) {
            const kind = target.entry.kind;
            addCandidate(groups, key, phrase, start, end, toCandidate(target.entry, 60 + KIND_WEIGHT[kind] + contextBonus(tokens, i + 1, kind), phrase));
          }
        }
      }
    }
  }

  // 3. Decide each phrase: clear winner, student's earlier choice, or ambiguous.
  const ambiguous: AmbiguousPhrase[] = [];
  const chosen: Array<{ group: Group; candidate: MatchCandidate }> = [];
  const choices = opts.choices ?? {};
  for (const group of groups.values()) {
    const ranked = [...group.candidates.values()].sort((a, b) => b.score - a.score || a.term.localeCompare(b.term));
    const top = ranked[0];
    if (top === undefined || top.score < MIN_SCORE) continue;
    const forcedTerm = choices[group.key] ?? choices[group.phrase.toLowerCase()];
    if (forcedTerm === "") continue;
    if (forcedTerm !== undefined) {
      const picked = ranked.find((c) => c.term === forcedTerm);
      if (picked !== undefined) {
        chosen.push({ group, candidate: picked });
        continue;
      }
    }
    const second = ranked[1];
    if (second === undefined || top.score - second.score >= AMBIGUITY_MARGIN) {
      chosen.push({ group, candidate: top });
    } else {
      // Mobile and desktop UIs show a short list of choices; keep it to the closest five.
      const close = ranked.filter((c) => top.score - c.score < AMBIGUITY_MARGIN).slice(0, 5);
      ambiguous.push({ key: group.key, phrase: group.phrase, candidates: close });
    }
  }

  // 4. Apply non-overlapping replacements, strongest first.
  chosen.sort((a, b) => b.candidate.score - a.candidate.score || b.group.end - b.group.start - (a.group.end - a.group.start));
  const accepted: Array<{ group: Group; candidate: MatchCandidate }> = [];
  for (const item of chosen) {
    if (accepted.some((other) => item.group.start < other.group.end && other.group.start < item.group.end)) continue;
    accepted.push(item);
  }
  accepted.sort((a, b) => a.group.start - b.group.start);
  let resolved = "";
  let cursor = 0;
  const matched: MatchCandidate[] = [];
  for (const { group, candidate } of accepted) {
    resolved += text.slice(cursor, group.start) + candidate.term;
    cursor = group.end;
    matched.push(candidate);
  }
  resolved += text.slice(cursor);

  const terms = [...new Set(matched.map((m) => m.term))];
  const protectedSpans = protectText(text, terms).tokens;
  const utterance: Utterance = {
    original: text,
    lang: detectLang(text, opts.langHint),
    resolved,
    protected: [...new Set([...terms, ...protectedSpans])],
  };
  return { utterance, ambiguous, matched };
}

/** Merge ambiguity answers into a choices map keyed by phrase key. */
export function withChoice(
  choices: Readonly<Record<string, string>> | undefined,
  ambiguous: AmbiguousPhrase,
  term: string,
): Record<string, string> {
  return { ...(choices ?? {}), [ambiguous.key]: term };
}
