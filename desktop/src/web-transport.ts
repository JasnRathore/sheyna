/**
 * Browser transport for the remote web build of the desktop app. Installs a
 * Tauri-compatible global backed by the daemon's loopback HTTP + NDJSON API.
 */
export {};
type Listener = (event: { payload: any }) => void;
type WebClientState = {
  key: number;
  clientId: string;
  sessionId: string;
  cwd: string;
  lastSeq: number;
  synced: boolean;
  queue: string[];
  abort: AbortController | null;
  stopped: boolean;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  reconnectAttempt: number;
};

type DialogOptions = {
  directory?: boolean;
  multiple?: boolean;
  title?: string;
  defaultPath?: string;
  filters?: { name: string; extensions: string[] }[];
};

type FsList = {
  path: string;
  parent: string | null;
  dirs: Array<{ name: string; path: string }>;
  files: Array<{ name: string; path: string }>;
};

const listeners = new Map<string, Set<Listener>>();
const clients = new Map<number, WebClientState>();

function emit(name: string, payload: any): void {
  for (const listener of listeners.get(name) ?? []) {
    try {
      listener({ payload });
    } catch {
      /* listener errors do not break the stream */
    }
  }
}

async function apiJson<T>(path: string, method: "GET" | "POST" = "GET", body?: object): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed: any = null;
  if (text.trim().length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (res.status === 401) throw new Error("This device is not paired. Reload and pair it again.");
  if (!res.ok) {
    const message = typeof parsed?.error === "string" ? parsed.error : `Request failed (${res.status}).`;
    throw new Error(message);
  }
  return parsed as T;
}

function closeClient(state: WebClientState): void {
  state.stopped = true;
  if (state.reconnectTimer !== null) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
  state.abort?.abort();
  state.abort = null;
  if (clients.get(state.key) === state) clients.delete(state.key);
}

async function postInput(state: WebClientState, message: unknown): Promise<void> {
  await apiJson(`/v1/clients/${encodeURIComponent(state.clientId)}/input`, "POST", message as object);
}

async function sendLine(state: WebClientState, line: string): Promise<void> {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message === null || typeof message !== "object" || Array.isArray(message)) return;
  if (!state.synced) {
    state.queue.push(line);
    return;
  }
  try {
    await postInput(state, message);
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err);
    emit("bridge-error", [state.key, text]);
    const record = message as Record<string, unknown>;
    if (record.type === "request" && typeof record.id === "number") {
      emit("bridge", [state.key, JSON.stringify({ type: "response", id: record.id, error: text })]);
    }
  }
}

function scheduleReconnect(state: WebClientState): void {
  if (state.stopped || clients.get(state.key) !== state) return;
  state.reconnectAttempt += 1;
  const delay = Math.min(5000, 400 * 2 ** Math.min(4, state.reconnectAttempt));
  if (state.reconnectTimer !== null) clearTimeout(state.reconnectTimer);
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    void reconnect(state);
  }, delay);
}

async function reconnect(state: WebClientState): Promise<void> {
  if (state.stopped) return;
  try {
    const res = await apiJson<{ clientId: string; session: { id: string; cwd: string } }>("/v1/attach", "POST", {
      sessionId: state.sessionId,
    });
    state.clientId = res.clientId;
    state.synced = false;
    void openEvents(state);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/no longer running|not found|unknown/i.test(message)) {
      emit("bridge-error", [state.key, "The background session ended."]);
      emit("bridge", [state.key, JSON.stringify({ type: "exit" })]);
      state.stopped = true;
      clients.delete(state.key);
      return;
    }
    emit("bridge-error", [state.key, "Connection lost; reconnecting…"]);
    scheduleReconnect(state);
  }
}

async function openEvents(state: WebClientState): Promise<void> {
  if (state.stopped) return;
  const abort = new AbortController();
  state.abort = abort;
  const path = `/v1/sessions/${encodeURIComponent(state.sessionId)}/events?client=${encodeURIComponent(state.clientId)}&after=${state.lastSeq}`;
  try {
    const res = await fetch(path, { credentials: "same-origin", signal: abort.signal, headers: { accept: "application/x-ndjson" } });
    if (res.status === 401) throw new Error("This device is not paired. Reload and pair it again.");
    if (!res.ok || res.body === null) throw new Error(`Could not open the session stream (${res.status}).`);
    state.reconnectAttempt = 0;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
        if (line.length === 0) continue;
        let event: { type?: unknown; seq?: unknown } & Record<string, unknown>;
        try {
          event = JSON.parse(line) as typeof event;
        } catch {
          continue;
        }
        if (typeof event.type !== "string") continue;
        if (typeof event.seq === "number") state.lastSeq = Math.max(state.lastSeq, event.seq);
        if (event.type === "synced") {
          state.synced = true;
          const queued = state.queue.splice(0);
          for (const queuedLine of queued) void sendLine(state, queuedLine);
        }
        emit("bridge", [state.key, JSON.stringify(event)]);
        if (event.type === "exit") state.stopped = true;
      }
    }
  } catch (err) {
    if (abort.signal.aborted || state.stopped) return;
    if (err instanceof Error && /not paired/i.test(err.message)) {
      emit("bridge-error", [state.key, err.message]);
      return;
    }
  }
  if (!abort.signal.aborted && !state.stopped) scheduleReconnect(state);
}

async function startClient(args: Record<string, unknown>): Promise<string> {
  const key = typeof args.session === "number" ? args.session : Number(args.session);
  const cwd = typeof args.cwd === "string" ? args.cwd : "";
  const resume = typeof args.resume === "string" && args.resume.length > 0 ? args.resume : null;
  const daemonSession = typeof args.daemonSession === "string" && args.daemonSession.length > 0 ? args.daemonSession : null;
  const previous = clients.get(key);
  if (previous) closeClient(previous);
  const res = await apiJson<{ clientId: string; session: { id: string; cwd: string } }>("/v1/attach", "POST", {
    ...(daemonSession !== null ? { sessionId: daemonSession } : {}),
    ...(cwd.length > 0 ? { cwd } : {}),
    ...(resume !== null ? { resume } : {}),
  });
  const state: WebClientState = {
    key,
    clientId: res.clientId,
    sessionId: res.session.id,
    cwd: res.session.cwd || cwd,
    lastSeq: 0,
    synced: false,
    queue: [],
    abort: null,
    stopped: false,
    reconnectTimer: null,
    reconnectAttempt: 0,
  };
  clients.set(key, state);
  void openEvents(state);
  return state.cwd;
}

async function invoke<T = unknown>(command: string, args: Record<string, unknown> = {}): Promise<T> {
  switch (command) {
    case "start":
      return (await startClient(args)) as T;
    case "send": {
      const key = Number(args.session);
      const state = clients.get(key);
      if (!state) throw new Error("No session is running.");
      const line = typeof args.line === "string" ? args.line : "";
      if (!state.synced) state.queue.push(line);
      else {
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          return undefined as T;
        }
        await postInput(state, message);
      }
      return undefined as T;
    }
    case "stop": {
      const key = Number(args.session);
      const state = clients.get(key);
      if (state) {
        try {
          await postInput(state, { type: "stop" });
        } catch {
          /* already gone */
        }
        closeClient(state);
      }
      return undefined as T;
    }
    case "daemon_sessions": {
      const res = await apiJson<{ sessions?: unknown[] }>("/v1/sessions");
      return JSON.stringify({ daemon: true, sessions: res.sessions ?? [] }) as T;
    }
    case "stop_all_daemon_sessions": {
      const res = await apiJson<{ sessions?: Array<{ id: string }> }>("/v1/sessions");
      let stopped = 0;
      for (const session of res.sessions ?? []) {
        try {
          await apiJson(`/v1/sessions/${encodeURIComponent(session.id)}/stop`, "POST", {});
          stopped += 1;
        } catch {
          /* may already be stopped */
        }
      }
      return JSON.stringify({ daemon: true, stopped }) as T;
    }
    case "get_launch_at_startup":
      return false as T;
    case "hide_window":
      return undefined as T;
    case "set_launch_at_startup":
      throw new Error("Launch at startup is only available in the desktop app.");
    default:
      throw new Error(`The web client does not support "${command}".`);
  }
}

async function webDialogOpen(options: DialogOptions): Promise<string | string[] | null> {
  const directory = options.directory === true;
  const multiple = options.multiple === true && !directory;
  return new Promise((resolve) => {
    let currentPath = "";
    const selected = new Set<string>();
    const backdrop = document.createElement("div");
    backdrop.className = "web-picker-backdrop";
    const box = document.createElement("div");
    box.className = "web-picker";
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");
    const header = document.createElement("div");
    header.className = "web-picker-head";
    const title = document.createElement("strong");
    title.textContent = options.title ?? (directory ? "Choose folder" : "Choose file");
    const closeButton = document.createElement("button");
    closeButton.type = "button";
    closeButton.className = "web-picker-close";
    closeButton.textContent = "×";
    closeButton.setAttribute("aria-label", "Close");
    header.append(title, closeButton);

    const pathRow = document.createElement("div");
    pathRow.className = "web-picker-path";
    const pathInput = document.createElement("input");
    pathInput.type = "text";
    pathInput.placeholder = "Type a folder or file path";
    pathInput.spellcheck = false;
    const goButton = document.createElement("button");
    goButton.type = "button";
    goButton.className = "web-picker-btn";
    goButton.textContent = "Go";
    pathRow.append(pathInput, goButton);

    const list = document.createElement("div");
    list.className = "web-picker-list";

    const footer = document.createElement("div");
    footer.className = "web-picker-foot";
    const hint = document.createElement("span");
    hint.className = "web-picker-hint";
    const cancelButton = document.createElement("button");
    cancelButton.type = "button";
    cancelButton.className = "web-picker-btn";
    cancelButton.textContent = "Cancel";
    const selectButton = document.createElement("button");
    selectButton.type = "button";
    selectButton.className = "web-picker-btn primary";
    selectButton.textContent = directory ? "Use this folder" : "Select";
    footer.append(hint, cancelButton, selectButton);

    box.append(header, pathRow, list, footer);
    backdrop.append(box);
    document.body.append(backdrop);

    const finish = (value: string | string[] | null) => {
      document.removeEventListener("keydown", onKey, true);
      backdrop.remove();
      resolve(value);
    };
    const updateSelection = () => {
      if (directory) {
        hint.textContent = currentPath;
        selectButton.disabled = currentPath.length === 0;
      } else if (multiple) {
        hint.textContent = selected.size === 0 ? "Select files" : `${selected.size} selected`;
        selectButton.disabled = selected.size === 0;
      } else {
        hint.textContent = "";
        selectButton.disabled = true;
      }
    };
    const renderEntries = (data: FsList) => {
      list.textContent = "";
      if (data.parent !== null) {
        const up = document.createElement("button");
        up.type = "button";
        up.className = "web-picker-entry";
        up.textContent = "↰ ..";
        up.addEventListener("click", () => void load(data.parent ?? ""));
        list.append(up);
      }
      for (const dir of data.dirs) {
        const item = document.createElement("button");
        item.type = "button";
        item.className = "web-picker-entry";
        item.textContent = "📁 " + dir.name;
        item.addEventListener("click", () => void load(dir.path));
        list.append(item);
      }
      if (!directory) {
        const allowed = options.filters?.[0]?.extensions;
        const files = allowed && allowed.length > 0
          ? data.files.filter((file) => allowed.some((ext) => file.name.toLowerCase().endsWith("." + ext.toLowerCase())))
          : data.files;
        for (const file of files) {
          const item = document.createElement("button");
          item.type = "button";
          item.className = "web-picker-entry" + (selected.has(file.path) ? " selected" : "");
          item.textContent = (multiple ? (selected.has(file.path) ? "☑ " : "☐ ") : "📄 ") + file.name;
          item.addEventListener("click", () => {
            if (!multiple) {
              finish(file.path);
              return;
            }
            if (selected.has(file.path)) selected.delete(file.path);
            else selected.add(file.path);
            item.classList.toggle("selected", selected.has(file.path));
            item.textContent = (selected.has(file.path) ? "☑ " : "☐ ") + file.name;
            updateSelection();
          });
          list.append(item);
        }
      }
      if (list.childElementCount === 0) {
        const empty = document.createElement("div");
        empty.className = "web-picker-empty";
        empty.textContent = "This folder is empty.";
        list.append(empty);
      }
    };
    const load = async (requested: string) => {
      hint.textContent = "Loading…";
      try {
        const data = await apiJson<FsList>(`/v1/fs/list?path=${encodeURIComponent(requested)}`);
        currentPath = data.path;
        pathInput.value = data.path;
        renderEntries(data);
        updateSelection();
      } catch (err) {
        hint.textContent = err instanceof Error ? err.message : String(err);
        list.textContent = "";
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        finish(null);
      }
    };
    document.addEventListener("keydown", onKey, true);
    closeButton.addEventListener("click", () => finish(null));
    cancelButton.addEventListener("click", () => finish(null));
    backdrop.addEventListener("mousedown", (event) => {
      if (event.target === backdrop) finish(null);
    });
    goButton.addEventListener("click", () => void load(pathInput.value));
    pathInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        void load(pathInput.value);
      }
    });
    selectButton.addEventListener("click", () => {
      if (directory) finish(currentPath);
      else if (multiple) finish([...selected]);
    });
    updateSelection();
    const startPath = options.defaultPath && (options.defaultPath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(options.defaultPath))
      ? options.defaultPath
      : "";
    void load(startPath);
  });
}

declare global {
  interface Window {
    __TAURI__?: unknown;
    __SHEYNA_WEB__?: boolean;
  }
}

window.__SHEYNA_WEB__ = true;
window.__TAURI__ = {
  core: { invoke },
  event: {
    listen(name: string, handler: Listener): Promise<() => void> {
      let set = listeners.get(name);
      if (set === undefined) {
        set = new Set();
        listeners.set(name, set);
      }
      set.add(handler);
      return Promise.resolve(() => {
        set?.delete(handler);
      });
    },
  },
  window: {
    getCurrentWindow: () => ({
      minimize: async () => {},
      toggleMaximize: async () => {},
      isMaximized: async () => false,
      close: async () => window.close(),
    }),
  },
  dialog: { open: webDialogOpen },
};
