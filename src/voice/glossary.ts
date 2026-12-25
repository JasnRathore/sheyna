/**
 * Repo glossary for the voice term resolver.
 *
 * Collects the vocabulary of the open project — file names, folder names,
 * exported symbols, package names and script commands — and refreshes when the
 * file list changes or the cache goes stale.
 */
import { promises as fsp, readFileSync } from "node:fs";
import path from "node:path";
import { createFileIndex } from "../fileindex.js";

export type GlossaryKind = "file" | "dir" | "symbol" | "script" | "package";

export interface GlossaryEntry {
  /** Canonical text substituted into the resolved utterance. */
  term: string;
  kind: GlossaryKind;
  /** Other spoken/written forms that map to this entry (lower-case, space-split words, ...). */
  aliases: string[];
  /** Workspace-relative path for file/dir/symbol entries. */
  path?: string;
}

export interface Glossary {
  root: string;
  entries: GlossaryEntry[];
  builtAt: number;
}

export interface BuildGlossaryOptions {
  /** Extra folders (workspace-relative prefixes) to leave out. */
  exclude?: readonly string[];
  /** Maximum files to scan for exported symbols. Default 400. */
  maxSymbolFiles?: number;
  /** Maximum bytes read from one file while scanning symbols. Default 256 KB. */
  maxFileBytes?: number;
}

const EXCLUDED_PREFIXES = [
  "node_modules/",
  ".git/",
  "dist/",
  "build/",
  "coverage/",
  ".next/",
  ".nuxt/",
  "vendor/",
  ".sheyna/",
  ".agents/",
  ".claude/",
  "target/",
  ".venv/",
  "venv/",
  "__pycache__/",
];

const SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".swift",
  ".rb",
  ".php",
  ".cs",
  ".vue",
  ".svelte",
]);

const MAX_GLOSSARY_FILES = 5000;

/** Split an identifier or file name into lower-case words (camelCase, snake_case, kebab-case). */
export function splitIdentifier(raw: string): string[] {
  const stem = raw.replace(/^.*[\\/]/, "").replace(/\.[A-Za-z0-9]+$/, "");
  return stem
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9\u0900-\u097F]+/)
    .map((w) => w.trim().toLowerCase())
    .filter((w) => w.length > 0);
}

function isExcluded(rel: string, extra: readonly string[]): boolean {
  const lower = rel.toLowerCase();
  if (EXCLUDED_PREFIXES.some((p) => lower.startsWith(p) || lower.includes("/" + p))) return true;
  return extra.some((p) => lower.startsWith(p.toLowerCase()));
}

function unique(values: readonly string[]): string[] {
  const out: string[] = [];
  for (const v of values) {
    const value = v.trim();
    if (value.length === 0 || out.includes(value)) continue;
    out.push(value);
  }
  return out;
}

function fileAliases(rel: string): string[] {
  const base = rel.replace(/^.*\//, "");
  const words = splitIdentifier(base);
  return unique([rel, base, words.join(" "), ...(words.length > 1 ? [words.join("")] : [])]);
}

function symbolAliases(symbol: string): string[] {
  const words = splitIdentifier(symbol);
  return unique([symbol, words.join(" "), ...(words.length > 1 ? [words.join("")] : [])]);
}

const SYMBOL_PATTERNS: readonly RegExp[] = [
  /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm,
  /^\s*export\s*\{([^}]*)\}/gm,
  /^\s*(?:module\.exports\s*=\s*\{|exports\.([A-Za-z_$][\w$]*)\s*=)/gm,
  /^(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/gm,
  /^(?:func|type)\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/gm,
  /^(?:pub\s+)?(?:async\s+)?(?:fn|struct|enum|trait|type)\s+([A-Za-z_]\w*)/gm,
];

function extractSymbols(source: string, ext: string): string[] {
  const found: string[] = [];
  const applicable =
    ext === ".py"
      ? [SYMBOL_PATTERNS[3]!]
      : ext === ".go"
        ? [SYMBOL_PATTERNS[4]!]
        : ext === ".rs"
          ? [SYMBOL_PATTERNS[5]!]
          : [SYMBOL_PATTERNS[0]!, SYMBOL_PATTERNS[1]!, SYMBOL_PATTERNS[2]!];
  for (const re of applicable) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(source)) !== null) {
      if (m[1] !== undefined) {
        if (re === SYMBOL_PATTERNS[1]) {
          for (const part of m[1].split(",")) {
            const name = part.trim().split(/\s+as\s+/).pop()?.trim() ?? "";
            if (/^[A-Za-z_$][\w$]*$/.test(name)) found.push(name);
          }
        } else {
          found.push(m[1]);
        }
      } else if (m[2] !== undefined) {
        found.push(m[2]);
      }
    }
  }
  return found;
}

function parsePackageJson(text: string): { name?: string; scripts: string[] } {
  try {
    const json: unknown = JSON.parse(text);
    if (json === null || typeof json !== "object" || Array.isArray(json)) return { scripts: [] };
    const o = json as Record<string, unknown>;
    const name = typeof o["name"] === "string" && o["name"].trim().length > 0 ? o["name"].trim() : undefined;
    const scriptsRaw = o["scripts"];
    const scripts =
      scriptsRaw !== null && typeof scriptsRaw === "object" && !Array.isArray(scriptsRaw)
        ? Object.keys(scriptsRaw as Record<string, unknown>).filter((k) => k.trim().length > 0)
        : [];
    return { ...(name !== undefined ? { name } : {}), scripts };
  } catch {
    return { scripts: [] };
  }
}

async function readTextLimited(abs: string, maxBytes: number): Promise<string | null> {
  try {
    const handle = await fsp.open(abs, "r");
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > maxBytes) return null;
      return await handle.readFile({ encoding: "utf8" });
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/** Build the glossary for a workspace root. */
export async function buildGlossary(root: string, opts: BuildGlossaryOptions = {}): Promise<Glossary> {
  const absRoot = path.resolve(root);
  const extraExclude = opts.exclude ?? [];
  const maxSymbolFiles = opts.maxSymbolFiles ?? 400;
  const maxFileBytes = opts.maxFileBytes ?? 256 * 1024;
  const byTerm = new Map<string, GlossaryEntry>();
  const add = (entry: GlossaryEntry): void => {
    const existing = byTerm.get(entry.term);
    if (existing !== undefined) {
      existing.aliases = unique([...existing.aliases, ...entry.aliases]);
      if (existing.path === undefined && entry.path !== undefined) existing.path = entry.path;
      return;
    }
    byTerm.set(entry.term, { ...entry, aliases: unique(entry.aliases) });
  };

  // Files and folders. The index is git-aware and lists directories with a trailing "/".
  let listed: readonly string[] = [];
  try {
    listed = createFileIndex(absRoot)();
  } catch {
    listed = [];
  }
  const files: string[] = [];
  for (const raw of listed) {
    const rel = raw.replace(/\\/g, "/");
    if (isExcluded(rel, extraExclude)) continue;
    const isDir = rel.endsWith("/");
    const clean = isDir ? rel.replace(/\/+$/, "") : rel;
    if (clean.length === 0) continue;
    if (isDir) {
      const base = clean.replace(/^.*\//, "");
      add({ term: clean + "/", kind: "dir", aliases: unique([clean, base, splitIdentifier(base).join(" ")]), path: clean });
    } else {
      files.push(clean);
      if (files.length > MAX_GLOSSARY_FILES) break;
      add({ term: clean, kind: "file", aliases: fileAliases(clean), path: clean });
    }
  }

  // package.json files (root first) give package names and script commands.
  const packages = files.filter((f) => f === "package.json" || f.endsWith("/package.json")).slice(0, 20);
  for (const rel of packages) {
    const raw = await readTextLimited(path.join(absRoot, rel), maxFileBytes);
    if (raw === null) continue;
    const parsed = parsePackageJson(raw);
    if (parsed.name !== undefined) {
      add({ term: parsed.name, kind: "package", aliases: [parsed.name], ...(rel !== "package.json" ? { path: rel } : {}) });
    }
    if (rel === "package.json") {
      for (const script of parsed.scripts) {
        add({ term: `npm run ${script}`, kind: "script", aliases: [`npm run ${script}`, script] });
      }
    }
  }

  // Exported symbols from source files.
  let scanned = 0;
  for (const rel of files) {
    if (scanned >= maxSymbolFiles) break;
    const ext = path.extname(rel).toLowerCase();
    if (!SOURCE_EXTENSIONS.has(ext)) continue;
    scanned++;
    const text = await readTextLimited(path.join(absRoot, rel), maxFileBytes);
    if (text === null) continue;
    for (const symbol of unique(extractSymbols(text, ext))) {
      add({ term: symbol, kind: "symbol", aliases: symbolAliases(symbol), path: rel });
    }
  }

  return { root: absRoot, entries: [...byTerm.values()], builtAt: Date.now() };
}

export interface GlossaryCache {
  /** The current glossary; rebuilt when the file list changes or the cache is older than maxAgeMs. */
  get(): Promise<Glossary>;
  /** Force a rebuild on the next get(). */
  invalidate(): void;
  /** Last built glossary, if any. */
  cached(): Glossary | null;
}

function listStamp(entries: readonly string[]): string {
  let hash = 5381;
  for (const entry of entries) {
    for (let i = 0; i < entry.length; i++) hash = ((hash << 5) + hash + entry.charCodeAt(i)) | 0;
    hash = ((hash << 5) + hash + 1) | 0;
  }
  return `${entries.length}:${hash}`;
}

/** Cached glossary that refreshes when the workspace file list changes. */
export function createGlossaryCache(root: string, opts: BuildGlossaryOptions & { maxAgeMs?: number } = {}): GlossaryCache {
  const absRoot = path.resolve(root);
  const maxAgeMs = opts.maxAgeMs ?? 10_000;
  let index = createFileIndex(absRoot);
  let current: Glossary | null = null;
  let stamp = "";
  let builtAt = 0;
  let inflight: Promise<Glossary> | null = null;

  const build = async (): Promise<Glossary> => {
    const files = index();
    const nextStamp = listStamp(files);
    const glossary = await buildGlossary(absRoot, opts);
    current = glossary;
    stamp = nextStamp;
    builtAt = Date.now();
    return glossary;
  };

  return {
    get(): Promise<Glossary> {
      const files = index();
      const nextStamp = listStamp(files);
      const stale = current === null || nextStamp !== stamp || Date.now() - builtAt > maxAgeMs;
      if (!stale) return Promise.resolve(current as Glossary);
      if (inflight === null) {
        inflight = build().finally(() => {
          inflight = null;
        });
      }
      return inflight;
    },
    invalidate(): void {
      current = null;
      builtAt = 0;
      index = createFileIndex(absRoot);
    },
    cached(): Glossary | null {
      return current;
    },
  };
}

/** Short list of glossary terms to bias Sarvam speech recognition (<= 50, <= 64 chars). */
export function glossaryKeyterms(glossary: Glossary, limit = 50): string[] {
  const order: Record<GlossaryKind, number> = { symbol: 0, file: 1, script: 2, package: 3, dir: 4 };
  const sorted = [...glossary.entries].sort((a, b) => order[a.kind] - order[b.kind] || a.term.length - b.term.length);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of sorted) {
    const term = entry.term.replace(/\/+$/, "").slice(0, 64);
    if (term.length === 0 || seen.has(term) || out.length >= limit) continue;
    seen.add(term);
    out.push(term);
  }
  return out;
}

/** Synchronous convenience for callers that already have the file list. */
export function glossaryPackageName(root: string): string | undefined {
  try {
    return parsePackageJson(readFileSync(path.join(root, "package.json"), "utf8")).name;
  } catch {
    return undefined;
  }
}
