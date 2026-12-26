/** DOM-free state and Markdown rendering for the mobile remote client. */

export type BridgeEvent = { type: string; seq?: number } & Record<string, any>;

export type Row =
  | { kind: "script"; code: string }
  | { kind: "tool"; ok: boolean; text: string; diff: string[] }
  | { kind: "output" | "result"; ok: boolean; text: string };

export type UiItem =
  | { id: number; kind: "user"; text: string; attachments?: string[] }
  | { id: number; kind: "assistant"; text: string; open: boolean }
  | { id: number; kind: "note"; level: string; text: string }
  | { id: number; kind: "section"; title: string; body: string }
  | { id: number; kind: "step"; rows: Row[]; done: boolean }
  | { id: number; kind: "loaded"; project: string | null; skills: number; commands: string[] };

export interface CatalogSession {
  id: string;
  title: string;
  workspace: string;
  updatedAt: string;
  settled?: boolean;
}
export interface ModelGroup {
  provider: string;
  selected?: boolean;
  error?: string;
  models: Array<{ id: string; name: string }>;
}
export interface Catalog {
  model: string;
  mode: string;
  effort?: string;
  workspace?: string;
  sessionId?: string | null;
  saved?: boolean;
  provider?: string;
  models?: Array<{ id: string; name: string }>;
  providerGroups?: ModelGroup[];
  sessions?: CatalogSession[];
  commands?: Array<{ name: string; description: string }>;
}

export interface QuestionEvent {
  type: "question" | "pick";
  id: number;
  kind?: string;
  title?: string;
  prompt?: string;
  items?: string[];
  selected?: number;
  cancellable?: boolean;
  mask?: boolean;
  context?: {
    cwd?: string;
    command?: string;
    tool?: string;
    path?: string;
    preview?: string[];
    forced?: boolean;
    prefix?: string;
    question?: string;
    options?: string[];
  };
}

export interface UiState {
  items: UiItem[];
  nextId: number;
  busy: boolean;
  activity: string;
  queued: number;
  question: QuestionEvent | null;
  catalog: Catalog | null;
  mode: string;
  ended: boolean;
  lastSeq: number;
}

export function initialUi(): UiState {
  return {
    items: [],
    nextId: 1,
    busy: false,
    activity: "",
    queued: 0,
    question: null,
    catalog: null,
    mode: "",
    ended: false,
    lastSeq: 0,
  };
}

const stringList = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

export function visibleItems(items: UiItem[]): UiItem[] {
  // Keep leading whitespace in the stream for indented text that may arrive later.
  return items.filter((item) => item.kind !== "assistant" || item.text.trim().length > 0);
}

export function reduceUi(state: UiState, e: BridgeEvent): UiState {
  const last = state.items.at(-1);
  const add = (item: object, base = state): UiState => ({
    ...base,
    items: [...base.items, { ...item, id: base.nextId } as UiItem],
    nextId: base.nextId + 1,
  });
  const swap = (item: UiItem): UiState => ({ ...state, items: [...state.items.slice(0, -1), item] });
  const openStepIndex = state.items.findLastIndex((item) => item.kind === "step" && !item.done);
  const step = openStepIndex >= 0 ? (state.items[openStepIndex] as Extract<UiItem, { kind: "step" }>) : undefined;
  const updateStep = (next: Extract<UiItem, { kind: "step" }>): UiState => ({
    ...state,
    items: state.items.map((item, index) => (index === openStepIndex ? next : item)),
  });
  const row = (next: Row, done = false): UiState =>
    step
      ? updateStep({ ...step, rows: [...step.rows, next], done })
      : add({ kind: "step", rows: [next], done });
  const withSeq = (next: UiState): UiState => {
    const seq = typeof e.seq === "number" ? e.seq : 0;
    return seq > next.lastSeq ? { ...next, lastSeq: seq } : next;
  };

  switch (e.type) {
    case "reset":
      return { ...initialUi(), nextId: state.nextId, lastSeq: state.lastSeq };
    case "clear":
      return withSeq({ ...state, items: [] });
    case "delta":
      return withSeq(
        last?.kind === "assistant" && last.open
          ? swap({ ...last, text: last.text + String(e.text ?? "") })
          : add({ kind: "assistant", text: String(e.text ?? ""), open: true }),
      );
    case "textEnd":
      return withSeq(last?.kind === "assistant" ? swap({ ...last, open: false }) : state);
    case "assistant":
      return withSeq(add({ kind: "assistant", text: String(e.text ?? ""), open: false }));
    case "user": {
      const attachments = stringList(e.attachments);
      return withSeq(add({ kind: "user", text: String(e.text ?? ""), ...(attachments.length > 0 ? { attachments } : {}) }));
    }
    case "note":
      return withSeq(add({ kind: "note", level: String(e.level ?? "info"), text: String(e.text ?? "") }));
    case "log":
      return withSeq(add({ kind: "note", level: "info", text: String(e.text ?? "") }));
    case "section":
      return withSeq(add({ kind: "section", title: String(e.title ?? ""), body: String(e.body ?? "") }));
    case "loaded":
      return withSeq(
        add({
          kind: "loaded",
          project: typeof e.project === "string" ? e.project : null,
          skills: typeof e.skills === "number" ? e.skills : 0,
          commands: stringList(e.commands),
        }),
      );
    case "skills":
      return withSeq(add({ kind: "note", level: "info", text: `${Array.isArray(e.skills) ? e.skills.length : 0} skills` }));
    case "exec":
      return withSeq(add({ kind: "step", rows: [{ kind: "script", code: String(e.code ?? "") }], done: false }));
    case "tool":
      return withSeq(
        row(
          {
            kind: "tool",
            ok: e.ok !== false,
            text: String(e.text ?? ""),
            diff: stringList(e.diff),
          },
        ),
      );
    case "output": {
      const tail = step?.rows.at(-1);
      if (step && tail?.kind === "output") {
        return withSeq(
          updateStep({
            ...step,
            rows: [...step.rows.slice(0, -1), { ...tail, text: (tail.text + String(e.chunk ?? "")).slice(-8000) }],
          }),
        );
      }
      return withSeq(row({ kind: "output", ok: true, text: String(e.chunk ?? "") }));
    }
    case "exec_result":
      return withSeq(
        row(
          { kind: "result", ok: e.ok !== false, text: [String(e.output ?? ""), String(e.error ?? "")].filter(Boolean).join("\n") },
          true,
        ),
      );
    case "activity":
      return { ...state, activity: e.text ? `${String(e.text)} ${String(e.detail ?? "")}` : "" };
    case "queued":
      return { ...state, queued: typeof e.count === "number" ? e.count : 0 };
    case "busy":
      return withSeq({ ...state, busy: true });
    case "idle":
      return withSeq({
        ...state,
        busy: false,
        activity: "",
        items: state.items.map((item) => (item.kind === "step" && !item.done ? { ...item, done: true } : item)),
      });
    case "question":
    case "pick":
      return withSeq({ ...state, question: { ...e, type: e.type } as QuestionEvent });
    case "questionClosed":
    case "pickClosed":
      return state.question !== null && state.question.id === e.id ? { ...state, question: null } : state;
    case "chrome":
      return withSeq({
        ...state,
        mode: typeof e.patch?.mode === "string" ? e.patch.mode : state.mode,
      });
    case "catalog":
      return withSeq({ ...state, catalog: e as unknown as Catalog, mode: typeof e.mode === "string" ? e.mode : state.mode });
    case "exit":
      return withSeq({
        ...state,
        busy: false,
        activity: "",
        question: null,
        ended: true,
        items: [...state.items, { id: state.nextId, kind: "note", level: "warning", text: "The session ended." }],
        nextId: state.nextId + 1,
      });
    default:
      return withSeq(state);
  }
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderInline(raw: string): string {
  let out = escapeHtml(raw);
  out = out.replace(/`([^`\n]+)`/g, (_m, code: string) => `<code>${code}</code>`);
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, url: string) => {
    const safe = /^https?:\/\//i.test(url) ? url : "";
    return safe.length > 0
      ? `<a href="${safe}" target="_blank" rel="noopener noreferrer">${label}</a>`
      : `<span class="md-link">${label}</span>`;
  });
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/__([^_]+)__/g, "<strong>$1</strong>");
  out = out.replace(/(^|[^\w])[*_]([^*_\n]+)[*_](?=$|[^\w])/g, "$1<em>$2</em>");
  return out;
}

/** Small safe Markdown renderer: raw HTML is escaped, only http(s) links become anchors. */
export function renderMarkdown(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let paragraph: string[] = [];
  let list: string[] = [];
  let code: string[] | null = null;
  let codeLang = "";
  const pushCode = (lang: string, lines: string[]) => {
    const copyIcon =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';
    out.push(
      `<div class="code-block"><div class="code-head"><span class="code-lang">${escapeHtml(lang || "code")}</span><button type="button" class="code-copy" data-action="copy-code">${copyIcon}Copy</button></div><pre><code>${escapeHtml(lines.join("\n"))}</code></pre></div>`,
    );
  };
  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    out.push(`<p>${paragraph.map(renderInline).join("<br>")}</p>`);
    paragraph = [];
  };
  const flushList = () => {
    if (list.length === 0) return;
    out.push(`<ul>${list.map((item) => `<li>${renderInline(item)}</li>`).join("")}</ul>`);
    list = [];
  };
  const flush = () => {
    flushParagraph();
    flushList();
  };
  for (const line of lines) {
    if (code !== null) {
      if (/^\s*```/.test(line)) {
        pushCode(codeLang, code);
        code = null;
        codeLang = "";
      } else {
        code.push(line);
      }
      continue;
    }
    const fence = /^\s*```(.*)$/.exec(line);
    if (fence) {
      flush();
      code = [];
      codeLang = (fence[1] ?? "").trim().split(/\s+/)[0] ?? "";
      continue;
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      const level = Math.min(4, heading[1]!.length + 1);
      out.push(`<h${level}>${renderInline(heading[2] ?? "")}</h${level}>`);
      continue;
    }
    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      flushParagraph();
      list.push(bullet[1] ?? "");
      continue;
    }
    const ordered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (ordered) {
      flushParagraph();
      list.push(ordered[1] ?? "");
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      flush();
      out.push(`<blockquote>${renderInline(line.replace(/^\s*>\s?/, ""))}</blockquote>`);
      continue;
    }
    if (line.trim().length === 0) {
      flush();
      continue;
    }
    flushList();
    paragraph.push(line);
  }
  if (code !== null) pushCode(codeLang, code);
  flush();
  return out.join("");
}
