import type { BridgeEvent, Catalog, HistoryEntry, Session, Transcript } from "./bridge";
import type { Changes } from "./components/review";

export type Row =
  | { kind: "script"; code: string }
  | { kind: "tool"; ok: boolean; text: string; diff: string[] }
  | { kind: "output" | "result"; ok: boolean; text: string };
export type SkillEntry = { name: string; description: string; project: boolean };
export type Item = { id: number } & (
  | { kind: "user"; text: string; attachments?: string[] }
  | { kind: "assistant"; text: string; open: boolean }
  | { kind: "note"; level: string; text: string }
  | { kind: "section"; title: string; body: string }
  | { kind: "loaded"; project: string | null; skills: number; commands: string[] }
  | { kind: "skills"; skills: SkillEntry[] }
  | { kind: "step"; rows: Row[]; done: boolean }
  | { kind: "voicePlan"; planId: string; lang: string; intentKind: "edit" | "explain"; summary: string; files: string[]; text: string }
  | { kind: "voiceResult"; resultId: string; lang: string; files: string[]; explanation?: string; error?: string; diff?: string; summary?: string; spoken?: string }
);

const stringList = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);
export type State = {
  items: Item[]; nextId: number; busy: boolean; queued: number; activity: string;
  ended: boolean; question: BridgeEvent | null; catalog: Catalog | null; mode: string; loading: boolean;
};
export const initial: State = { items: [], nextId: 1, busy: true, queued: 0, activity: "", ended: false, question: null, catalog: null, mode: "", loading: false };

export function reduce(state: State, e: BridgeEvent): State {
  const last = state.items.at(-1);
  const add = (item: object, base = state): State => ({ ...base, items: [...base.items, { ...item, id: base.nextId } as Item], nextId: base.nextId + 1 });
  const swap = (item: Item): State => ({ ...state, items: [...state.items.slice(0, -1), item] });
  // Notices can arrive in the middle of a step, so look past them for the open one.
  const open = state.items.findLastIndex((item) => item.kind === "step" && !item.done);
  const step = state.items[open] as Extract<Item, { kind: "step" }> | undefined;
  const update = (next: Item): State => ({ ...state, items: state.items.map((item, i) => (i === open ? next : item)) });
  const row = (next: Row, done = false): State =>
    step ? update({ ...step, rows: [...step.rows, next], done }) : add({ kind: "step", rows: [next], done });
  switch (e.type) {
    case "reset": return { ...initial, nextId: state.nextId };
    case "clear": return { ...state, items: [] };
    case "delta":
      return last?.kind === "assistant" && last.open ? swap({ ...last, text: last.text + e.text }) : add({ kind: "assistant", text: e.text, open: true });
    case "textEnd": return last?.kind === "assistant" ? swap({ ...last, open: false }) : state;
    case "assistant": return add({ kind: "assistant", text: e.text, open: false });
    case "user": {
      const attachments = Array.isArray(e.attachments)
        ? e.attachments.filter((value: unknown): value is string => typeof value === "string" && value.length > 0)
        : [];
      return add({ kind: "user", text: e.text, ...(attachments.length > 0 ? { attachments } : {}) });
    }
    case "note": return add({ kind: "note", level: e.level, text: e.text });
    case "log": return add({ kind: "note", level: "info", text: e.text });
    case "summary":
      return add({ kind: "note", level: "info", text: `${e.model} · ${e.requests} ${e.requests === 1 ? "request" : "requests"} · ${Math.round(e.ms / 1000)}s` });
    case "section": return add({ kind: "section", title: e.title, body: e.body });
    case "loaded": return add({ kind: "loaded", project: e.project, skills: e.skills, commands: e.commands });
    case "skills": return add({ kind: "skills", skills: e.skills });
    case "exec": return add({ kind: "step", rows: [{ kind: "script", code: e.code }], done: false });
    case "tool": return row({ kind: "tool", ok: e.ok, text: e.text, diff: e.diff });
    case "output": {
      const tail = step?.rows.at(-1);
      if (step && tail?.kind === "output") {
        return update({ ...step, rows: [...step.rows.slice(0, -1), { ...tail, text: (tail.text + e.chunk).slice(-8000) }] });
      }
      return row({ kind: "output", ok: true, text: e.chunk });
    }
    case "exec_result": return row({ kind: "result", ok: e.ok, text: [e.output, e.error].filter(Boolean).join("\n") }, true);
    case "activity": return { ...state, activity: e.text ? `${e.text} ${e.detail ?? ""}` : "" };
    case "queued": return { ...state, queued: e.count };
    case "busy": return { ...state, busy: true };
    case "idle":
      return { ...state, busy: false, items: state.items.map((item) => (item.kind === "step" && !item.done ? { ...item, done: true } : item)) };
    case "voicePlan": {
      const intent = (e.intent ?? {}) as Record<string, unknown>;
      return add({
        kind: "voicePlan",
        planId: String(e.id ?? e.planId ?? ""),
        lang: String(e.lang ?? "hi-IN"),
        intentKind: intent.kind === "explain" ? "explain" : "edit",
        summary: typeof intent.summary === "string" ? intent.summary : "",
        files: stringList(intent.files),
        text: typeof e.text === "string" ? e.text : "",
      });
    }
    case "voicePlanClosed":
      return { ...state, items: state.items.filter((item) => !(item.kind === "voicePlan" && item.planId === String(e.planId ?? ""))) };
    case "voiceResult":
      return add({
        kind: "voiceResult",
        resultId: String(e.id ?? ""),
        lang: String(e.lang ?? "hi-IN"),
        files: stringList(e.files),
        ...(typeof e.explanation === "string" ? { explanation: e.explanation } : {}),
        ...(typeof e.error === "string" ? { error: e.error } : {}),
        ...(typeof e.diff === "string" ? { diff: e.diff } : {}),
        ...(typeof e.summary === "string" ? { summary: e.summary } : {}),
        ...(typeof e.spoken === "string" ? { spoken: e.spoken } : {}),
      });
    case "question": return { ...state, question: e };
    case "pick": return { ...state, question: e };
    case "questionClosed": case "pickClosed": return { ...state, question: null };
    case "chrome": return e.patch.mode ? { ...state, mode: e.patch.mode } : state;
    case "catalog": return { ...state, catalog: e as unknown as Catalog, mode: e.mode };
    case "exit":
      return add({ kind: "note", level: "warning", text: "The session ended." }, { ...state, busy: true, activity: "", question: null, ended: true });
    default: return state;
  }
}

/** One open session in the store: either a live bridge child or a preview read from disk. */
export type Suggestions = { id: number; result: { choices?: { label: string; line: string; cursor: number }[] } | null };

export type LiveSession = {
  key: number;
  cwd: string;
  state: State;
  history: string[];
  completion: { line: string } | null;
  /** The reply to the composer's latest live @file lookup. */
  suggestions?: Suggestions;
  changes: Changes | null;
  /** True while a bridge child is attached; previews have no process of their own. */
  live: boolean;
  /** Saved session this view shows or is resuming, once known. */
  savedId: string | null;
  /** Waiting for an attached bridge's first catalog before sending queued messages. */
  attaching: boolean;
};

export type LiveStore = {
  active: number | null;
  sessions: Record<number, LiveSession>;
  /** Last catalog seen from any bridge: keeps the sidebar's lists stable while another session opens. */
  lastCatalog: Catalog | null;
};

export const initialStore: LiveStore = { active: null, sessions: {}, lastCatalog: null };

export type StoreAction =
  | { type: "start"; key: number; cwd: string; resumeId?: string; background?: boolean; daemonSession?: string }
  | { type: "started"; key: number; cwd: string }
  | { type: "attach"; key: number }
  | { type: "openPreview"; key: number; cwd: string; id: string }
  | { type: "previewLoaded"; key: number; result: Transcript | null; error?: string }
  | { type: "activate"; key: number }
  | { type: "remove"; key: number }
  | { type: "completion"; key: number; value: { line: string } | null }
  | { type: "startFailed"; key: number; text: string }
  | { type: "bridge"; key: number; event: BridgeEvent };

/** Replaying a saved transcript while a preview is attached would duplicate what is already on screen. */
const REPLAY_WHILE_ATTACHING = new Set([
  "clear", "user", "assistant", "delta", "textEnd", "exec", "tool", "output", "exec_result", "section", "summary", "log", "voiceResult",
]);

/** Turn a saved transcript into timeline items, grouping script/tool/result rows into steps like a live turn. */
function historyItems(history: unknown, firstId: number): { items: Item[]; nextId: number } {
  const items: Item[] = [];
  let nextId = firstId;
  const add = (item: object) => {
    items.push({ ...item, id: nextId } as Item);
    nextId++;
  };
  const lastStep = (): Extract<Item, { kind: "step" }> | undefined => {
    const last = items.at(-1);
    return last?.kind === "step" && !last.done ? last : undefined;
  };
  const list: unknown[] = Array.isArray(history) ? history : [];
  for (const raw of list) {
    if (raw === null || typeof raw !== "object") continue;
    const item = raw as HistoryEntry & Record<string, unknown>;
    const text = typeof item.text === "string" ? item.text : "";
    switch (item.kind) {
      case "user": {
        const attachments = Array.isArray(item.attachments)
          ? item.attachments.filter((value): value is string => typeof value === "string" && value.length > 0)
          : [];
        add({ kind: "user", text, ...(attachments.length > 0 ? { attachments } : {}) });
        break;
      }
      case "assistant":
        add({ kind: "assistant", text, open: false });
        break;
      case "exec":
        add({ kind: "step", rows: [{ kind: "script", code: typeof item.code === "string" ? item.code : "" }], done: false });
        break;
      case "tool": {
        const row = {
          kind: "tool" as const,
          ok: item.ok !== false,
          text,
          diff: Array.isArray(item.diff) ? item.diff.filter((line): line is string => typeof line === "string") : [],
        };
        const step = lastStep();
        if (step) step.rows = [...step.rows, row];
        else add({ kind: "step", rows: [row], done: false });
        break;
      }
      case "result": {
        const row = { kind: "result" as const, ok: item.ok !== false, text: typeof item.output === "string" ? item.output : "" };
        const step = lastStep();
        if (step) {
          step.rows = [...step.rows, row];
          step.done = true;
        } else add({ kind: "step", rows: [row], done: true });
        break;
      }
      case "break": {
        const label = item.reason === "rewind" ? "rewound" : item.reason === "compact" ? "conversation compacted" : "new conversation";
        add({ kind: "note", level: "info", text: "── " + label + " ──" });
        break;
      }
      default:
        break;
    }
  }
  for (const item of items) if (item.kind === "step" && !item.done) item.done = true;
  return { items, nextId };
}

/** Saved-session previews only live while they are on screen. */
function dropPreviews(sessions: Record<number, LiveSession>, keep?: number): Record<number, LiveSession> {
  let changed = false;
  const next: Record<number, LiveSession> = {};
  for (const [id, session] of Object.entries(sessions)) {
    const key = Number(id);
    if (!session.live && key !== keep) {
      changed = true;
      continue;
    }
    next[key] = session;
  }
  return changed ? next : sessions;
}

function patch(store: LiveStore, key: number, next: Partial<LiveSession>): LiveStore {
  const current = store.sessions[key];
  if (!current) return store;
  return { ...store, sessions: { ...store.sessions, [key]: { ...current, ...next } } };
}

function withState(store: LiveStore, key: number, state: State): LiveStore {
  return patch(store, key, { state });
}

export function reduceStore(store: LiveStore, action: StoreAction): LiveStore {
  if (action.type === "start") {
    return {
      ...store,
      // A background start only feeds the sidebar; the home screen stays up.
      active: action.background ? store.active : action.key,
      sessions: {
        ...dropPreviews(store.sessions),
        [action.key]: {
          key: action.key,
          cwd: action.cwd,
          state: action.resumeId ? { ...initial, loading: true } : initial,
          history: [],
          completion: null,
          changes: null,
          live: true,
          savedId: action.resumeId ?? null,
          attaching: false,
        },
      },
    };
  }
  if (action.type === "started") {
    return patch(store, action.key, { cwd: action.cwd });
  }
  if (action.type === "attach") {
    const current = store.sessions[action.key];
    if (!current || current.live || current.state.ended) return store;
    return patch(store, action.key, {
      live: true,
      attaching: true,
      state: { ...current.state, loading: false, ended: false, busy: false, activity: "" },
    });
  }
  if (action.type === "openPreview") {
    return {
      ...store,
      active: action.key,
      sessions: {
        ...dropPreviews(store.sessions),
        [action.key]: {
          key: action.key,
          cwd: action.cwd,
          state: { ...initial, busy: false, loading: true },
          history: [],
          completion: null,
          changes: null,
          live: false,
          savedId: action.id,
          attaching: false,
        },
      },
    };
  }
  if (action.type === "previewLoaded") {
    const current = store.sessions[action.key];
    if (!current || current.live) return store;
    const base = store.lastCatalog;
    const result = action.result;
    // A preview only knows its saved model/provider metadata. Start from a
    // neutral catalog instead of inheriting the last live session's provider,
    // groups and selection, which made the picker mix providers.
    const neutral: Catalog = {
      model: "",
      mode: "",
      effort: "",
      thinking: false,
      sessionId: current.savedId,
      saved: false,
      provider: "",
      providerKind: "openai-compatible",
      baseUrl: "",
      models: [],
      providers: base?.providers ?? [],
      workspace: current.cwd || base?.workspace || "",
      sessions: base?.sessions ?? [],
      commands: base?.commands ?? [],
    };
    if (!result) {
      const catalog: Catalog = {
        ...neutral,
        sessionId: current.savedId,
        workspace: current.cwd || neutral.workspace,
      };
      return patch(store, action.key, {
        state: {
          ...current.state,
          loading: false,
          busy: false,
          catalog,
          items: [{ id: current.state.nextId, kind: "note", level: "error", text: action.error ?? "Could not load this session." } as Item],
          nextId: current.state.nextId + 1,
        },
      });
    }
    const { items, nextId } = historyItems(result.history, current.state.nextId);
    const catalog: Catalog = {
      ...neutral,
      sessionId: current.savedId,
      workspace: current.cwd || neutral.workspace,
      mode: result.mode ?? "",
      ...(result.model ? { model: result.model } : {}),
      ...(result.provider ? { provider: result.provider } : {}),
      ...(result.effort ? { effort: result.effort } : {}),
    };
    if (current.savedId && result.title && !catalog.sessions.some((s) => s.id === current.savedId)) {
      catalog.sessions = [
        { id: current.savedId, title: result.title, updatedAt: result.updatedAt, workspace: result.workspace ?? current.cwd, settled: false },
        ...catalog.sessions,
      ];
    }
    return patch(store, action.key, {
      state: {
        ...current.state,
        loading: false,
        busy: false,
        items,
        nextId,
        catalog,
        mode: catalog.mode,
        ended: false,
        question: null,
        activity: "",
      },
    });
  }
  if (action.type === "completion") {
    return patch(store, action.key, { completion: action.value });
  }
  if (action.type === "activate") {
    if (!store.sessions[action.key] || store.active === action.key) return store;
    return { ...store, active: action.key, sessions: dropPreviews(store.sessions, action.key) };
  }
  if (action.type === "remove") {
    if (!store.sessions[action.key]) return store;
    const sessions = { ...store.sessions };
    delete sessions[action.key];
    const active = store.active === action.key ? null : store.active;
    return { ...store, active, sessions };
  }
  if (action.type === "startFailed") {
    const current = store.sessions[action.key];
    if (!current) return store;
    return patch(store, action.key, {
      live: false,
      attaching: false,
      state: {
        ...reduce(current.state, { type: "note", level: "error", text: action.text }),
        busy: false,
        loading: false,
        ended: true,
      },
    });
  }

  const key = action.key;
  const event = action.event;
  const current = store.sessions[key];
  if (!current) {
    // A session unloaded after its last turn may still publish a final catalog.
    if (event.type === "catalog") return { ...store, lastCatalog: event as unknown as Catalog };
    return store;
  }

  if (current.attaching) {
    if (event.type !== "catalog" && (REPLAY_WHILE_ATTACHING.has(event.type) || (event.type === "note" && event.level === "plain"))) {
      return store;
    }
  }

  if (event.type === "hello") {
    return patch(store, key, { history: Array.isArray(event.history) ? [...(event.history as string[])] : [] });
  }
  if (event.type === "completion") {
    // Ids from 100 up are live lookups: they fill the popup and leave the box alone.
    if (typeof event.id === "number" && event.id >= 100) return patch(store, key, { suggestions: event as unknown as Suggestions });
    const line = event.result?.line;
    return patch(store, key, { completion: typeof line === "string" ? { line } : null });
  }
  if (event.type === "exit") {
    if (current.state.ended) return store;
    const ended = reduce(current.state, event);
    return patch(store, key, { live: false, attaching: false, state: { ...ended, loading: false } });
  }
  if (event.type === "catalog") {
    const catalog = event as unknown as Catalog;
    const next = patch(store, key, {
      state: { ...reduce(current.state, event), loading: false },
      live: true,
      attaching: false,
      savedId: typeof catalog.sessionId === "string" ? catalog.sessionId : current.savedId,
    });
    // The saved-session list is shared; the sidebar may be showing another session's copy.
    const sessions = Object.fromEntries(Object.entries(next.sessions).map(([k, s]) => [k, s.state.catalog
      ? { ...s, state: { ...s.state, catalog: { ...s.state.catalog, sessions: catalog.sessions } } }
      : s]));
    return { ...next, sessions, lastCatalog: catalog };
  }
  if (event.type === "response") {
    const id = event.id;
    if (event.error) {
      return withState(store, key, reduce(current.state, { type: "note", level: "error", text: String(event.error) }));
    }
    if (id === 8) {
      // A catalog refresh requested when switching back to a live session.
      const result = event.result as Partial<Catalog> | null;
      if (!result || typeof result !== "object") return store;
      const catalog = result as Catalog;
      const next = withState(store, key, {
        ...current.state,
        catalog,
        mode: typeof result.mode === "string" ? result.mode : current.state.mode,
      });
      return { ...next, lastCatalog: catalog };
    }
    if (id === 5 || id === 6 || id === 9) {
      const result = event.result;
      if (!result) return store;
      const sessionsList = Array.isArray(result.sessions) ? (result.sessions as Session[]) : null;
      // Session lists are shared by every live bridge; keep all of them current.
      const sessions: Record<number, LiveSession> = {};
      for (const [idText, session] of Object.entries(store.sessions)) {
        const entryKey = Number(idText);
        if (id === 6 && !session.live && session.savedId && sessionsList && !sessionsList.some((s) => s.id === session.savedId)) {
          continue;
        }
        const catalog = session.state.catalog;
        if (!catalog) {
          sessions[entryKey] = session;
          continue;
        }
        sessions[entryKey] = {
          ...session,
          state: {
            ...session.state,
            catalog: {
              ...catalog,
              sessions: sessionsList ?? catalog.sessions,
              sessionId:
                entryKey === key && typeof result.sessionId === "string" ? result.sessionId : catalog.sessionId,
            },
          },
        };
      }
      const lastCatalog =
        store.lastCatalog && sessionsList ? { ...store.lastCatalog, sessions: sessionsList } : store.lastCatalog;
      let next: LiveStore = { ...store, sessions, lastCatalog };
      if (next.active !== null && !sessions[next.active]) next = { ...next, active: null };
      return next;
    }
    if (id === 1) {
      return patch(store, key, { changes: (event.result as Changes | null) ?? null });
    }
    return store;
  }
  return withState(store, key, reduce(current.state, event));
}
