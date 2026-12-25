/**
 * Identify code, paths, commands, error text and repo terms in spoken input.
 * The term resolver keeps these spans intact.
 */

const CODE_FENCE = /```[\s\S]*?```/g;
const INLINE_CODE = /`[^`\n]+`/g;
const FILE_PATH =
  /\b(?:[\w.-]+[\\/])*[\w.-]+\.[A-Za-z][A-Za-z0-9]{0,11}\b/g;
const COMMAND =
  /\b(?:npm|pnpm|yarn|npx|bun|git|node|deno|tsc|vitest|jest|pytest|python|pip|cargo|go|dotnet|mvn|gradle|make)\s+(?:run\s+|test\s+|install\s+|add\s+|exec\s+)?[A-Za-z0-9_./:@-]+(?:\s+--?[A-Za-z0-9_-]+)*/g;
const ERROR_LINE = /\b[A-Za-z_$][\w$]*(?:Error|Exception):[^\n]*/g;

const SPAN_PATTERNS: readonly RegExp[] = [CODE_FENCE, INLINE_CODE, FILE_PATH, COMMAND, ERROR_LINE];

export function placeholderFor(index: number): string {
  return `__SHEYNA_TERM_${index}__`;
}

interface Span {
  start: number;
  end: number;
  text: string;
}

export interface ProtectedText {
  /** Text with protected spans replaced by placeholders. */
  masked: string;
  /** The protected spans in order. */
  tokens: string[];
}

/** Replace protected spans with placeholders. */
export function protectText(text: string, terms: readonly string[] = []): ProtectedText {
  const spans: Span[] = [];
  const consider = (re: RegExp, source: string): void => {
    const copy = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
    let m: RegExpExecArray | null;
    while ((m = copy.exec(source)) !== null) {
      if (m[0].length === 0) {
        copy.lastIndex++;
        continue;
      }
      spans.push({ start: m.index, end: m.index + m[0].length, text: m[0] });
    }
  };
  for (const re of SPAN_PATTERNS) consider(re, text);
  const seenTerms = [...new Set(terms.map((t) => t.trim()).filter((t) => t.length > 0))].sort((a, b) => b.length - a.length);
  for (const term of seenTerms) {
    let at = text.indexOf(term);
    while (at >= 0) {
      spans.push({ start: at, end: at + term.length, text: term });
      at = text.indexOf(term, at + term.length);
    }
  }
  spans.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start));

  // Greedy non-overlapping selection: earliest start, then longest.
  const chosen: Span[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start < cursor) continue;
    chosen.push(span);
    cursor = span.end;
  }

  if (chosen.length === 0) return { masked: text, tokens: [] };
  let out = "";
  let last = 0;
  const tokens: string[] = [];
  chosen.forEach((span, index) => {
    out += text.slice(last, span.start) + placeholderFor(index);
    tokens.push(span.text);
    last = span.end;
  });
  out += text.slice(last);
  return { masked: out, tokens };
}


