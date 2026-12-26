import {
  escapeHtml,
  initialUi,
  reduceUi,
  renderMarkdown,
  type BridgeEvent,
  type QuestionEvent,
  type Row,
  type UiItem,
  type UiState,
} from "./model.js";

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

type VoiceSettings = { lang?: string; tts?: boolean };
type Attached = { sessionId: string; clientId: string; cwd: string; title: string };
type RunningSession = { id: string; cwd: string; savedId: string | null; title: string; busy: boolean; status: string; pending: string | null; updatedAt: string };
type RequestWaiter = { resolve: (value: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> };

class UnauthorizedError extends Error {}

let ui: UiState = initialUi();
let attached: Attached | null = null;
let synced = false;
let lastSeq = 0;
let connecting = false;
let reconnectAttempt = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let streamAbort: AbortController | null = null;
let queuedInputs: object[] = [];
let requestId = 1000;
const pendingRequests = new Map<number, RequestWaiter>();
let voiceSettings: VoiceSettings = {};
let voiceSettingsLoaded = false;
let speaking: { itemId: number; audio: HTMLAudioElement | null } | null = null;
let lastPromptKey = "";
let promptSentId: number | null = null;
let autoOpenedDrawer = false;
let runningSessions: RunningSession[] = [];

// Composer/voice local state
let recorder: MediaRecorder | null = null;
let recording = false;
let micHeld = false;
let recordingChunks: Blob[] = [];
let recordingStarted = 0;
let recordingTimer: ReturnType<typeof setTimeout> | null = null;
let ambiguity: { phrase: string; candidates: Array<{ term: string; kind: string; path?: string }> } | null = null;
let voiceError = "";
let transcribing = false;

const MODE_LABELS: Record<string, string> = { edit: "Edit", ask: "Ask", plan: "Plan", auto: "Auto" };
let renderQueued = false;
function scheduleRender(): void {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    render();
  });
}
const LANG_LABELS: Record<string, string> = { auto: "Auto", "hi-IN": "हिन्दी", "mr-IN": "मराठी", "en-IN": "English" };

function langLabel(value: string | undefined): string {
  return LANG_LABELS[value ?? "auto"] ?? "Auto";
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
  if (res.status === 401) throw new UnauthorizedError("This device is not paired. Pair it again from `sheyna remote pair`.");
  if (!res.ok) {
    const message = typeof parsed?.error === "string" ? parsed.error : `Request failed (${res.status}).`;
    throw new Error(message);
  }
  return parsed as T;
}

function showScreen(which: "pair" | "main"): void {
  $("pair-screen").classList.toggle("hidden", which !== "pair");
  $("main-screen").classList.toggle("hidden", which !== "main");
}

function setBanner(text: string | null): void {
  const banner = $("conn-banner");
  banner.textContent = text ?? "";
  banner.classList.toggle("hidden", text === null);
}

function showPairScreen(message = "Enter the pairing code shown on your computer."): void {
  closeStream();
  stopSpeaking();
  showScreen("pair");
  $("pair-message").textContent = message;
  ($("pair-code") as HTMLInputElement).focus();
}

async function pairWithCode(code: string): Promise<boolean> {
  try {
    const res = await fetch("/remote/pair", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, name: /android/i.test(navigator.userAgent) ? "Android device" : "Browser" }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      $("pair-message").textContent = typeof body?.error === "string" ? body.error : "That pairing code is invalid or expired.";
      return false;
    }
    return true;
  } catch (err) {
    $("pair-message").textContent = "Could not reach sheyna: " + (err instanceof Error ? err.message : String(err));
    return false;
  }
}

async function boot(): Promise<void> {
  const query = new URLSearchParams(location.search);
  const pairCode = query.get("pair") ?? "";
  if (pairCode.length > 0) {
    const ok = await pairWithCode(pairCode);
    if (ok) {
      query.delete("pair");
      const next = location.pathname + (query.toString() ? "?" + query.toString() : "");
      history.replaceState(null, "", next);
    }
  }
  if (await checkPaired()) {
    await startApp();
  } else {
    showPairScreen(pairCode.length > 0 ? "That pairing code was invalid or expired. Get a new code with `sheyna remote pair`." : undefined);
  }
}

async function checkPaired(): Promise<boolean> {
  try {
    const res = await fetch("/remote/session", { credentials: "same-origin" });
    if (!res.ok) return false;
    const data = (await res.json()) as { paired?: boolean };
    return data.paired === true;
  } catch {
    return false;
  }
}

async function startApp(): Promise<void> {
  showScreen("main");
  await refreshRunning();
  if (runningSessions.length > 0) {
    const first = [...runningSessions].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))[0]!;
    await openSession({ sessionId: first.id });
  } else {
    autoOpenedDrawer = true;
    await openSession({});
  }
}

async function refreshRunning(): Promise<RunningSession[]> {
  try {
    const data = await apiJson<{ sessions?: RunningSession[] }>("/v1/sessions");
    runningSessions = Array.isArray(data.sessions) ? data.sessions : [];
  } catch {
    runningSessions = [];
  }
  return runningSessions;
}

function closeStream(): void {
  if (streamAbort !== null) {
    streamAbort.abort();
    streamAbort = null;
  }
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function stopSpeaking(): void {
  if (speaking !== null) {
    if (speaking.audio !== null) {
      speaking.audio.pause();
    }
    speaking = null;
    render();
  }
}

function stopForSessionChange(): void {
  stopSpeaking();
  if (recorder !== null) stopRecording();
}

async function openSession(request: { sessionId?: string; cwd?: string; resume?: string; continue?: boolean }): Promise<void> {
  closeDrawer();
  closeSheet();
  stopForSessionChange();
  closeStream();
  resetPendingRequests("Session changed.");
  stopSpeaking();
  ui = initialUi();
  attached = null;
  synced = false;
  lastSeq = 0;
  queuedInputs = [];
  voiceSettingsLoaded = false;
  ambiguity = null;
  voiceError = "";
  lastPromptKey = "";
  promptSentId = null;
  ($("input") as HTMLTextAreaElement).value = "";
  resizeInput();
  setBanner("Connecting…");
  render();
  try {
    const res = await apiJson<{ clientId: string; session: { id: string; cwd: string; title: string }; seq: number }>("/v1/attach", "POST", request);
    attached = { sessionId: res.session.id, clientId: res.clientId, cwd: res.session.cwd ?? "", title: res.session.title ?? "" };
    await openStream(0);
  } catch (err) {
    if (err instanceof UnauthorizedError) showPairScreen(err.message);
    else setBanner("Could not open session: " + (err instanceof Error ? err.message : String(err)));
  }
}

async function reattach(): Promise<void> {
  if (attached === null || connecting) return;
  connecting = true;
  try {
    const res = await apiJson<{ clientId: string; session: { id: string; cwd: string; title: string }; seq: number }>("/v1/attach", "POST", {
      sessionId: attached.sessionId,
    });
    attached = { ...attached, clientId: res.clientId, cwd: res.session.cwd ?? attached.cwd };
    synced = false;
    await openStream(lastSeq);
  } catch (err) {
    connecting = false;
    if (err instanceof UnauthorizedError) {
      showPairScreen(err.message);
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    if (/no longer running|unknown client|not found/i.test(message)) {
      synced = false;
      setBanner("That session ended. Open Sessions to pick another.");
      return;
    }
    scheduleReconnect();
  }
}

function scheduleReconnect(): void {
  if (attached === null) return;
  reconnectAttempt += 1;
  const delay = Math.min(5000, 500 * 2 ** Math.min(4, reconnectAttempt));
  setBanner(`Connection lost. Reconnecting…`);
  if (reconnectTimer !== null) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (document.visibilityState === "visible") void reattach();
  }, delay);
}

async function openStream(after: number): Promise<void> {
  if (attached === null) return;
  connecting = true;
  const abort = new AbortController();
  streamAbort = abort;
  const path = `/v1/sessions/${encodeURIComponent(attached.sessionId)}/events?client=${encodeURIComponent(attached.clientId)}&after=${after}`;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    connecting = false;
    if (streamAbort === abort) streamAbort = null;
    if (!abort.signal.aborted && attached !== null) scheduleReconnect();
  };
  try {
    const res = await fetch(path, { credentials: "same-origin", signal: abort.signal, headers: { accept: "application/x-ndjson" } });
    if (res.status === 401) {
      throw new UnauthorizedError("This device is not paired. Pair it again from `sheyna remote pair`.");
    }
    if (!res.ok || res.body === null) {
      throw new Error(`Could not read session events (${res.status}).`);
    }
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
        let event: BridgeEvent;
        try {
          event = JSON.parse(line) as BridgeEvent;
        } catch {
          continue;
        }
        if (typeof event.type !== "string") continue;
        handleEvent(event);
      }
    }
  } catch (err) {
    connecting = false;
    if (err instanceof UnauthorizedError) {
      showPairScreen(err.message);
      return;
    }
    if (!abort.signal.aborted) finish();
    return;
  }
  finish();
}

function handleEvent(event: BridgeEvent): void {
  // Request responses are handled before the timeline reducer.
  if (event.type === "response" && typeof event.id === "number" && pendingRequests.has(event.id)) {
    const waiter = pendingRequests.get(event.id)!;
    pendingRequests.delete(event.id);
    clearTimeout(waiter.timer);
    if (typeof event.error === "string") waiter.reject(new Error(event.error));
    else waiter.resolve(event.result ?? null);
    return;
  }
  if (event.type === "synced") {
    synced = true;
    connecting = false;
    reconnectAttempt = 0;
    setBanner(null);
    const flush = queuedInputs.splice(0);
    for (const msg of flush) void postInput(msg, true);
    void sendInput({ type: "focus", focused: document.visibilityState === "visible" && document.hasFocus() });
    if (!voiceSettingsLoaded) void loadVoiceSettings();
    return;
  }
  // Only live events after synced can speak or stop audio; replay is history.
  if (event.type === "busy" || event.type === "user" || event.type === "exit") {
    stopSpeaking();
  }
  let spoken: { itemId: number; text: string } | null = null;
  if (synced && voiceSettings.tts === true) {
    if (event.type === "assistant" && typeof event.text === "string") {
      spoken = { itemId: ui.nextId, text: event.text };
    } else if (event.type === "textEnd") {
      const last = ui.items.at(-1);
      if (last?.kind === "assistant" && last.text.trim().length > 0) spoken = { itemId: last.id, text: last.text };
    }
  }
  if (typeof event.seq === "number") lastSeq = Math.max(lastSeq, event.seq);
  ui = reduceUi(ui, event);
  if (event.type === "catalog" && autoOpenedDrawer && attached !== null) {
    autoOpenedDrawer = false;
    const catalog = ui.catalog;
    if (catalog !== null && (catalog.sessions?.length ?? 0) > 0 && ui.items.length === 0) openDrawer();
  }
  scheduleRender();
  if (spoken !== null) void speakReply(spoken.itemId, spoken.text);
}

function resetPendingRequests(reason: string): void {
  for (const [id, waiter] of pendingRequests) {
    clearTimeout(waiter.timer);
    waiter.reject(new Error(reason));
    pendingRequests.delete(id);
  }
}

async function postInput(message: object, alreadySynced = false): Promise<void> {
  if (attached === null) return;
  if (!synced && !alreadySynced) {
    queuedInputs.push(message);
    return;
  }
  try {
    const res = await fetch(`/v1/clients/${encodeURIComponent(attached.clientId)}/input`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(message),
    });
    if (res.status === 401) {
      throw new UnauthorizedError("This device is not paired. Pair it again from `sheyna remote pair`.");
    }
    if (!res.ok) {
      if (res.status === 404) {
        synced = false;
        scheduleReconnect();
      }
      const body = await res.json().catch(() => null);
      throw new Error(typeof body?.error === "string" ? body.error : `Request failed (${res.status}).`);
    }
  } catch (err) {
    if (err instanceof UnauthorizedError) {
      showPairScreen(err.message);
    } else {
      voiceError = err instanceof Error ? err.message : String(err);
      scheduleRender();
    }
  }
}

function sendInput(message: object): void {
  void postInput(message);
}

function request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const id = ++requestId;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingRequests.delete(id);
      reject(new Error("The session did not answer " + method + "."));
    }, 45_000);
    pendingRequests.set(id, { resolve: (value) => resolve(value as T), reject, timer });
    void postInput({ type: "request", id, method, params });
  });
}

async function loadVoiceSettings(): Promise<void> {
  try {
    const settings = await request<VoiceSettings>("voiceSettings");
    voiceSettings = settings ?? {};
    voiceSettingsLoaded = true;
    render();
  } catch {
    voiceSettingsLoaded = true;
  }
}

function rowHtml(row: Row): string {
  if (row.kind === "script") {
    return `<details class="step-row"><summary>Script</summary><pre>${escapeHtml(row.code)}</pre></details>`;
  }
  if (row.kind === "tool") {
    if (row.diff.length > 0) {
      const diff = row.diff
        .map((line) => {
          const cls = line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : line.startsWith("@@") ? "hunk" : "";
          return `<span class="${cls}">${escapeHtml(line)}</span>`;
        })
        .join("\n");
      return `<details class="step-row" ${row.ok ? "" : "open"}><summary>${row.ok ? "✎" : "⚠"} ${escapeHtml(row.text)}</summary><pre class="diff">${diff}</pre></details>`;
    }
    return `<div class="step-line ${row.ok ? "" : "failed"}">${row.ok ? "✓" : "⚠"} ${escapeHtml(row.text)}</div>`;
  }
  const title = row.kind === "output" ? "Command output" : row.ok ? "Result" : "Script failed";
  if (!row.text) return "";
  return `<details class="step-row" ${row.ok || row.kind === "output" ? "" : "open"}><summary>${title}</summary><pre>${escapeHtml(row.text)}</pre></details>`;
}

function summarizeRows(rows: Row[]): string {
  const tools = rows.filter((row) => row.kind === "tool");
  if (tools.length === 0) return "Running a script";
  if (tools.length === 1) return tools[0]!.text;
  const count = (re: RegExp) => tools.filter((tool) => re.test(tool.text)).length;
  const parts = [
    [count(/^read /), "read", "file"],
    [count(/^(edit|write) /), "changed", "file"],
    [count(/^shell /), "ran", "command"],
    [count(/^(?!(read|edit|write|shell) )/), "did", "other step"],
  ] as const;
  return parts
    .filter(([n]) => n > 0)
    .map(([n, verb, noun]) => `${verb} ${n} ${noun}${n > 1 ? "s" : ""}`)
    .join(", ");
}

function itemHtml(item: UiItem): string {
  switch (item.kind) {
    case "user": {
      const files = (item.attachments ?? []).map((p) => `<span class="chip small">📎 ${escapeHtml(p.split(/[\\/]/).pop() ?? p)}</span>`).join("");
      return `<div class="item user">${files}<div class="bubble">${escapeHtml(item.text)}</div></div>`;
    }
    case "assistant": {
      const isSpeaking = speaking?.itemId === item.id;
      const ttsOn = voiceSettings.tts === true;
      const button = ttsOn
        ? `<button class="reply-btn ${isSpeaking ? "speaking" : ""}" data-action="speak" data-id="${item.id}" aria-label="${isSpeaking ? "Stop speaking" : "Read aloud"}">${isSpeaking ? "■" : "🔊"}</button>`
        : "";
      return `<div class="item assistant" data-item-id="${item.id}"><div class="md">${renderMarkdown(item.text)}</div>${button}</div>`;
    }
    case "note":
      return `<div class="item note ${escapeHtml(item.level)}">${escapeHtml(item.text)}</div>`;
    case "section":
      return `<details class="item section" open><summary>${escapeHtml(item.title)}</summary><pre>${escapeHtml(item.body)}</pre></details>`;
    case "step": {
      const failed = item.rows.some((row) => row.kind !== "script" && !row.ok);
      return `<details class="item step" ${!item.done || failed ? "open" : ""}><summary>${item.done ? (failed ? "⚠" : "✓") : "◌"} ${escapeHtml(summarizeRows(item.rows))}</summary><div class="step-body">${item.rows.map(rowHtml).join("")}</div></details>`;
    }
    case "loaded": {
      const bits = [item.project, item.skills > 0 ? `${item.skills} skills` : "", item.commands.length > 0 ? `${item.commands.length} commands` : ""].filter(Boolean);
      return bits.length > 0 ? `<div class="item loaded">${bits.map((b) => `<span class="chip small">${escapeHtml(String(b))}</span>`).join("")}</div>` : "";
    }
  }
  return "";
}

function render(): void {
  if ($("main-screen").classList.contains("hidden")) return;
  const catalog = ui.catalog;
  const running = attached !== null ? runningSessions.find((s) => s.id === attached!.sessionId) : undefined;
  const saved = catalog?.sessions?.find((s) => s.id === catalog?.sessionId);
  $("session-title").textContent = saved?.title || running?.title || (attached?.title || "New session");
  $("workspace").textContent = attached?.cwd || catalog?.workspace || "";
  $("mode-btn").textContent = MODE_LABELS[ui.mode] ?? "Mode";
  const modelLabel = catalog?.model || "Model";
  $("model-btn").textContent = modelLabel;
  $("lang-btn").textContent = langLabel(voiceSettings.lang);
  const ttsBtn = $("tts-btn");
  ttsBtn.classList.toggle("active", voiceSettings.tts === true);
  ttsBtn.setAttribute("aria-pressed", voiceSettings.tts === true ? "true" : "false");
  ttsBtn.title = voiceSettings.tts === true ? "Spoken replies are on" : "Read replies aloud";

  const timeline = $("timeline");
  const nearBottom = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 140;
  const previousTop = timeline.scrollTop;
  timeline.innerHTML =
    ui.items.length === 0
      ? `<div class="empty">${ui.catalog ? "Send a message to start." : "Loading session…"}</div>`
      : ui.items.map(itemHtml).join("");
  if (nearBottom) timeline.scrollTop = timeline.scrollHeight;
  else timeline.scrollTop = previousTop;

  renderPrompt();
  renderVoiceStatus();

  const sendBtn = $("send-btn");
  const stopBtn = $("stop-btn");
  const hasText = ($("input") as HTMLTextAreaElement).value.trim().length > 0;
  stopBtn.classList.toggle("hidden", !ui.busy || hasText);
  sendBtn.classList.toggle("hidden", ui.busy && !hasText);
  $("mic-btn").classList.toggle("recording", recording);
  ($("mic-btn") as HTMLButtonElement).disabled = transcribing;
  $("composer-status").textContent = ui.activity || (ui.queued > 0 ? `${ui.queued} queued` : "");
}

function promptChoices(q: QuestionEvent): Array<{ label: string; value?: string; pick?: number; primary?: boolean }> {
  const c = q.context ?? {};
  if (q.type === "pick") {
    return [
      ...(q.items ?? []).map((label, index) => ({ label, pick: index })),
      { label: "Cancel", pick: -1 },
    ];
  }
  if (q.kind === "approval") {
    return [
      { label: "Deny", value: "n" },
      { label: c.prefix ? `Always allow "${c.prefix}"` : "Always allow", value: "a" },
      { label: "Allow all this session", value: "s" },
      { label: "Allow once", value: "y", primary: true },
    ];
  }
  if (q.kind === "write-approval") {
    return [
      { label: "Deny", value: "n" },
      ...(c.forced ? [] : [{ label: "Apply all this session", value: "a" }]),
      { label: "Apply", value: "y", primary: true },
    ];
  }
  if (q.kind === "confirm") {
    return [
      { label: "No", value: "n" },
      { label: "Yes", value: "y", primary: true },
    ];
  }
  return [
    ...(c.options ?? []).map((option) => ({ label: option, value: option })),
    ...(q.cancellable ? [{ label: "Cancel", value: "__null__" }] : []),
  ];
}

function renderPrompt(): void {
  const box = $("prompt-card");
  const q = ui.question;
  if (q === null) {
    box.innerHTML = "";
    box.classList.add("hidden");
    lastPromptKey = "";
    promptSentId = null;
    return;
  }
  const key = `${q.type}:${q.id}`;
  if (key === lastPromptKey) return;
  lastPromptKey = key;
  promptSentId = null;
  const c = q.context ?? {};
  const disabled = promptSentId === q.id;
  let title = q.prompt ?? q.title ?? "";
  let code = "";
  let isText = false;
  if (q.type === "pick") {
    title = q.title ?? "Choose one";
  } else if (q.kind === "approval") {
    title = "Run this command?" + (c.cwd ? `  in ${c.cwd}` : "");
    code = c.command ?? "";
  } else if (q.kind === "write-approval") {
    title = `Apply this change? ${c.tool ?? ""} ${c.path ?? ""}`;
    code = (c.preview ?? []).join("\n");
  } else if (q.kind !== "confirm") {
    title = c.question ?? q.prompt ?? "";
    isText = true;
  }
  const choices = promptChoices(q);
  const buttons = choices
    .map((choice) => {
      const attrs =
        choice.pick !== undefined
          ? `data-action="pick" data-index="${choice.pick}"`
          : `data-action="answer" data-value="${escapeHtml(choice.value ?? "")}"`;
      return `<button class="btn ${choice.primary ? "primary" : ""}" ${attrs} ${disabled ? "disabled" : ""}>${escapeHtml(choice.label)}</button>`;
    })
    .join("");
  const inputRow = isText
    ? `<input id="prompt-input" class="prompt-input" type="${q.mask ? "password" : "text"}" placeholder="Type your answer" ${disabled ? "disabled" : ""}>`
    : q.kind === "approval" || q.kind === "write-approval"
      ? `<input id="prompt-input" class="prompt-input" placeholder="Or say what to do instead" ${disabled ? "disabled" : ""}>`
      : "";
  const sendButton = isText || q.kind === "approval" || q.kind === "write-approval" ? `<button class="btn ${isText ? "primary" : ""}" data-action="${isText ? "answer-text" : "deny-text"}" ${disabled ? "disabled" : ""}>${isText ? "Send" : "Deny with note"}</button>` : "";
  box.classList.remove("hidden");
  box.innerHTML = `<div class="prompt-title">${escapeHtml(title)}</div>${code ? `<pre class="prompt-code">${escapeHtml(code)}</pre>` : ""}${inputRow}<div class="prompt-choices">${buttons}${sendButton}</div>`;
}

function renderVoiceStatus(): void {
  const chips = $("voice-chips");
  if (ambiguity === null) {
    chips.innerHTML = "";
    chips.classList.add("hidden");
  } else {
    chips.classList.remove("hidden");
    chips.innerHTML =
      `<div class="voice-question">Which repo term did you mean by “${escapeHtml(ambiguity.phrase)}”?</div>` +
      ambiguity.candidates.map((c) => `<button class="btn small" data-action="term" data-term="${escapeHtml(c.term)}">${escapeHtml(c.term)}</button>`).join("") +
      `<button class="btn small ghost" data-action="keep-words">Keep my words</button>`;
  }
  const status = $("voice-status");
  const text = transcribing ? "Transcribing…" : recording ? "Listening… release to transcribe (up to 30 s)" : voiceError;
  status.textContent = text;
  status.classList.toggle("hidden", text.length === 0);
  status.classList.toggle("error", !recording && !transcribing && voiceError.length > 0);
}

// The Android back button closes an open drawer or sheet instead of leaving the app.
let backSyncQueued = false;
function syncBackButton(): void {
  // Coalesce: closing drawer and sheet together must only go back once.
  if (backSyncQueued) return;
  backSyncQueued = true;
  setTimeout(() => {
    const open = !$("drawer").classList.contains("hidden") || !$("sheet").classList.contains("hidden");
    const pushed = history.state?.overlay === true;
    if (open && !pushed) history.pushState({ overlay: true }, "");
    if (!open && pushed) {
      // history.back() is async, so stay locked until it lands.
      window.addEventListener("popstate", () => (backSyncQueued = false), { once: true });
      history.back();
    } else backSyncQueued = false;
  });
}

function closeDrawer(): void {
  syncBackButton();
  $("drawer").classList.add("hidden");
  $("drawer-backdrop").classList.add("hidden");
}

async function openDrawer(): Promise<void> {
  syncBackButton();
  $("drawer").classList.remove("hidden");
  $("drawer-backdrop").classList.remove("hidden");
  const content = $("drawer-content");
  content.innerHTML = `<div class="muted">Loading sessions…</div>`;
  await refreshRunning();
  const catalog = ui.catalog;
  const saved = (catalog?.sessions ?? []).filter((s) => !runningSessions.some((r) => r.savedId === s.id));
  const workspaces = new Map<string, string>();
  for (const s of [...runningSessions.map((r) => ({ workspace: r.cwd })), ...(catalog?.sessions ?? [])]) {
    if (s.workspace && !workspaces.has(s.workspace.toLowerCase())) workspaces.set(s.workspace.toLowerCase(), s.workspace);
  }
  if (catalog?.workspace) workspaces.set(catalog.workspace.toLowerCase(), catalog.workspace);
  const runningHtml = runningSessions
    .map((s) => {
      const current = attached?.sessionId === s.id;
      const badge = s.pending === "question" || s.pending === "pick" ? "needs you" : s.busy ? "busy" : "idle";
      return `<button class="drawer-item ${current ? "current" : ""}" data-action="open-running" data-session-id="${escapeHtml(s.id)}"><div class="di-main"><strong>${escapeHtml(s.title || "Untitled session")}</strong><span>${escapeHtml(s.cwd)}</span></div><span class="badge ${badge.replace(/\s/g, "-")}">${badge}</span></button>`;
    })
    .join("");
  const savedHtml = saved
    .slice(0, 40)
    .map(
      (s) =>
        `<button class="drawer-item" data-action="resume" data-id="${escapeHtml(s.id)}" data-cwd="${escapeHtml(s.workspace)}"><div class="di-main"><strong>${escapeHtml(s.title || "Untitled session")}</strong><span>${escapeHtml(s.workspace)}</span></div></button>`,
    )
    .join("");
  const workspaceHtml = [...workspaces.values()]
    .map((w) => `<button class="drawer-item" data-action="new-in" data-cwd="${escapeHtml(w)}"><div class="di-main"><strong>New session</strong><span>${escapeHtml(w)}</span></div><span class="badge">＋</span></button>`)
    .join("");
  content.innerHTML = `
    ${runningHtml ? `<div class="drawer-section">Running</div>${runningHtml}` : ""}
    ${workspaceHtml ? `<div class="drawer-section">New session</div>${workspaceHtml}` : ""}
    ${savedHtml ? `<div class="drawer-section">Saved</div>${savedHtml}` : ""}
    ${!runningHtml && !savedHtml && !workspaceHtml ? `<div class="muted">No sessions yet. Send a message to start one in this folder.</div>` : ""}
  `;
}

function closeSheet(): void {
  syncBackButton();
  $("sheet").classList.add("hidden");
  $("sheet-backdrop").classList.add("hidden");
}

function openSheet(title: string, bodyHtml: string): void {
  syncBackButton();
  $("sheet-content").innerHTML = `<div class="sheet-head"><strong>${escapeHtml(title)}</strong><button class="icon-btn" data-action="close-sheet" aria-label="Close">×</button></div>${bodyHtml}`;
  $("sheet").classList.remove("hidden");
  $("sheet-backdrop").classList.remove("hidden");
}

function openModeSheet(): void {
  const modes: Array<[string, string]> = [
    ["edit", "Edit files — changes files directly, asks before commands"],
    ["ask", "Ask first — asks before every change and command"],
    ["plan", "Plan only — reads and plans, changes nothing"],
    ...(ui.mode === "auto" ? ([["auto", "Auto — no prompts"]] as Array<[string, string]>) : []),
  ];
  openSheet(
    "Permission mode",
    modes
      .map(
        ([id, label]) =>
          `<button class="sheet-item ${ui.mode === id ? "current" : ""}" data-action="set-mode" data-mode="${id}"><strong>${escapeHtml(label.split(" — ")[0]!)}</strong><span>${escapeHtml(label.split(" — ")[1] ?? "")}</span></button>`,
      )
      .join(""),
  );
}

function openModelSheet(): void {
  const catalog = ui.catalog;
  const groups = catalog?.providerGroups ?? [];
  let body = "";
  if (groups.length > 0) {
    for (const group of groups) {
      body += `<div class="sheet-section">${escapeHtml(group.provider)}${group.error ? ` <span class="error-text">${escapeHtml(group.error)}</span>` : ""}</div>`;
      for (const model of group.models) {
        const current = catalog?.model === model.id && (group.selected === true || catalog?.provider === group.provider);
        body += `<button class="sheet-item ${current ? "current" : ""}" data-action="use-model" data-provider="${escapeHtml(group.provider)}" data-model="${escapeHtml(model.id)}"><strong>${escapeHtml(model.name)}</strong><span>${escapeHtml(model.id)}</span></button>`;
      }
    }
  } else {
    for (const model of catalog?.models ?? []) {
      body += `<button class="sheet-item" data-action="use-model" data-provider="${escapeHtml(catalog?.provider ?? "")}" data-model="${escapeHtml(model.id)}"><strong>${escapeHtml(model.name)}</strong></button>`;
    }
  }
  openSheet("Model", body || `<div class="muted pad">No models are available. Add a provider on the desktop app.</div>`);
}

function openLanguageSheet(): void {
  const options = ["auto", "hi-IN", "mr-IN", "en-IN"];
  openSheet(
    "Voice language",
    options
      .map(
        (id) =>
          `<button class="sheet-item ${(voiceSettings.lang ?? "auto") === id ? "current" : ""}" data-action="set-lang" data-lang="${id}"><strong>${langLabel(id)}</strong><span>${id === "auto" ? "Detect each message" : id}</span></button>`,
      )
      .join(""),
  );
}

async function openChangesSheet(): Promise<void> {
  openSheet("Changes", `<div class="muted pad">Loading changes…</div>`);
  try {
    const result = await request<{ repository: boolean; status: string; patch: string }>("changes");
    const patch = result.patch.trim().length > 0 ? result.patch.slice(0, 40_000) : result.status || "No changes in the workspace.";
    const html = patch
      .split("\n")
      .slice(0, 800)
      .map((line) => {
        const cls = line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : line.startsWith("@@") ? "hunk" : "";
        return `<span class="${cls}">${escapeHtml(line || " ")}</span>`;
      })
      .join("\n");
    openSheet("Changes", `<pre class="diff sheet-diff">${html}</pre>`);
  } catch (err) {
    openSheet("Changes", `<div class="muted pad">${escapeHtml(err instanceof Error ? err.message : String(err))}</div>`);
  }
}

async function speakReply(itemId: number, text: string): Promise<void> {
  if (voiceSettings.tts !== true) return;
  if (speaking?.itemId === itemId) {
    stopSpeaking();
    return;
  }
  stopSpeaking();
  speaking = { itemId, audio: null };
  render();
  try {
    const res = await request<{ audio?: string; mime?: string }>("voiceSpeak", { text, lang: voiceSettings.lang ?? "auto" });
    if (speaking?.itemId !== itemId) return;
    if (typeof res.audio !== "string" || typeof res.mime !== "string") {
      stopSpeaking();
      voiceError = "Spoken reply returned no audio.";
      render();
      return;
    }
    const audio = new Audio(`data:${res.mime};base64,${res.audio}`);
    speaking = { itemId, audio };
    audio.onended = () => {
      if (speaking?.itemId === itemId) stopSpeaking();
    };
    audio.onerror = () => {
      if (speaking?.itemId === itemId) stopSpeaking();
      voiceError = "Audio playback failed. Tap the speaker on the reply to try again.";
      render();
    };
    try {
      await audio.play();
    } catch {
      if (speaking?.itemId === itemId) {
        speaking = null;
        voiceError = "Audio could not start. Tap the speaker on the reply to play it.";
        render();
      }
    }
  } catch (err) {
    if (speaking?.itemId === itemId) stopSpeaking();
    const message = err instanceof Error ? err.message : String(err);
    if (!/nothing to speak/i.test(message)) {
      voiceError = message;
      render();
    }
  }
}

async function submitMessage(): Promise<void> {
  const input = $("input") as HTMLTextAreaElement;
  const text = input.value.trim();
  if (text.length === 0) return;
  input.value = "";
  resizeInput();
  ambiguity = null;
  voiceError = "";
  render();
  sendInput({ type: "submit", text });
  const timeline = $("timeline");
  timeline.scrollTop = timeline.scrollHeight;
}

function resizeInput(): void {
  const input = $("input") as HTMLTextAreaElement;
  input.style.height = "auto";
  input.style.height = Math.min(160, input.scrollHeight) + "px";
}

function startRecording(): void {
  if (recording || transcribing) return;
  voiceError = "";
  const inputLang = voiceSettings.lang === "hi-IN" || voiceSettings.lang === "mr-IN" || voiceSettings.lang === "en-IN" ? voiceSettings.lang : "auto";
  void (async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      // A first-use permission dialog cancels the pointer press; do not start a ghost recording.
      if (!micHeld) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      const rec = new MediaRecorder(stream);
      recordingChunks = [];
      rec.ondataavailable = (event) => {
        if (event.data.size > 0) recordingChunks.push(event.data);
      };
      rec.onstop = () => {
        const seconds = Math.max(0.1, (Date.now() - recordingStarted) / 1000);
        for (const track of stream.getTracks()) track.stop();
        recorder = null;
        recording = false;
        const blob = new Blob(recordingChunks, { type: rec.mimeType || "audio/webm" });
        recordingChunks = [];
        if (blob.size === 0) {
          voiceError = "No audio was recorded. Hold the button and speak, then try again.";
          render();
          return;
        }
        void transcribeBlob(blob, seconds, inputLang);
      };
      recorder = rec;
      recordingStarted = Date.now();
      rec.start();
      recording = true;
      render();
      recordingTimer = setTimeout(() => stopRecording(), 30_000);
    } catch (err) {
      recording = false;
      voiceError = "Microphone unavailable: " + (err instanceof Error ? err.message : String(err)) + ". You can still type.";
      render();
    }
  })();
}

function stopRecording(): void {
  if (recordingTimer !== null) {
    clearTimeout(recordingTimer);
    recordingTimer = null;
  }
  if (recorder !== null && recorder.state !== "inactive") recorder.stop();
}

async function transcribeBlob(blob: Blob, seconds: number, inputLang: string): Promise<void> {
  transcribing = true;
  render();
  try {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = "";
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) binary += String.fromCharCode(...bytes.subarray(i, i + step));
    const res = await request<{
      transcript?: string;
      lang?: string;
      phrase?: string;
      candidates?: Array<{ term: string; kind: string; path?: string }>;
    }>("voiceTranscribe", { audio: btoa(binary), mime: blob.type || "audio/webm", lang: inputLang, durationSeconds: seconds });
    const input = $("input") as HTMLTextAreaElement;
    if (typeof res.transcript === "string") {
      input.value = res.transcript;
      resizeInput();
    }
    if (typeof res.lang === "string" && inputLang !== "auto") {
      voiceSettings = { ...voiceSettings, lang: res.lang };
    }
    if (Array.isArray(res.candidates) && res.candidates.length > 0 && typeof res.phrase === "string") {
      ambiguity = { phrase: res.phrase, candidates: res.candidates };
    } else {
      ambiguity = null;
    }
  } catch (err) {
    voiceError = err instanceof Error ? err.message : String(err);
  } finally {
    transcribing = false;
    render();
  }
}

function setLanguage(lang: string): void {
  voiceSettings = { ...voiceSettings, lang: lang as VoiceSettings["lang"] };
  closeSheet();
  render();
  void request("saveVoiceSettings", { lang }).catch((err) => {
    voiceError = err instanceof Error ? err.message : String(err);
    render();
  });
}

async function toggleTts(): Promise<void> {
  const next = !(voiceSettings.tts === true);
  voiceSettings = { ...voiceSettings, tts: next };
  if (!next) stopSpeaking();
  render();
  try {
    const saved = await request<VoiceSettings>("saveVoiceSettings", { tts: next });
    voiceSettings = saved ?? voiceSettings;
  } catch (err) {
    voiceError = err instanceof Error ? err.message : String(err);
  }
  render();
}

function bindEvents(): void {
  $("pair-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const code = ($("pair-code") as HTMLInputElement).value.trim();
    if (code.length === 0) return;
    void (async () => {
      if (await pairWithCode(code)) {
        const next = location.pathname;
        history.replaceState(null, "", next);
        await startApp();
      }
    })();
  });

  $("composer").addEventListener("submit", (event) => {
    event.preventDefault();
    void submitMessage();
  });
  $("input").addEventListener("input", () => {
    resizeInput();
    render();
  });
  $("input").addEventListener("keydown", (event) => {
    // On touch keyboards Enter adds a new line; the send button submits.
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing && !matchMedia("(pointer: coarse)").matches) {
      event.preventDefault();
      void submitMessage();
    }
  });
  $("stop-btn").addEventListener("click", () => {
    stopSpeaking();
    sendInput({ type: "interrupt" });
  });
  $("menu-btn").addEventListener("click", () => void openDrawer());
  document.querySelector(".title-wrap")!.addEventListener("click", () => void openDrawer());
  window.addEventListener("popstate", () => {
    closeDrawer();
    closeSheet();
  });
  $("drawer-backdrop").addEventListener("click", closeDrawer);
  $("sheet-backdrop").addEventListener("click", closeSheet);
  $("new-session-btn").addEventListener("click", () => {
    const cwd = ui.catalog?.workspace ?? attached?.cwd ?? "";
    closeDrawer();
    void openSession(cwd.length > 0 ? { cwd } : {});
  });
  $("tts-btn").addEventListener("click", () => void toggleTts());
  $("lang-btn").addEventListener("click", openLanguageSheet);
  $("mode-btn").addEventListener("click", openModeSheet);
  $("model-btn").addEventListener("click", openModelSheet);

  const mic = $("mic-btn");
  mic.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    try {
      mic.setPointerCapture(event.pointerId);
    } catch {
      /* optional */
    }
    micHeld = true;
    startRecording();
  });
  mic.addEventListener("pointerup", () => {
    micHeld = false;
    stopRecording();
  });
  mic.addEventListener("pointercancel", () => {
    micHeld = false;
    stopRecording();
  });
  mic.addEventListener("pointerleave", () => {
    micHeld = false;
    if (recording) stopRecording();
  });
  mic.addEventListener("contextmenu", (event) => event.preventDefault());

  $("timeline").addEventListener("click", (event) => {
    const target = (event.target as HTMLElement).closest<HTMLElement>("[data-action]");
    if (target === null) return;
    if (target.dataset.action === "speak") {
      const id = Number(target.dataset.id);
      const item = ui.items.find((it) => it.id === id);
      if (item?.kind === "assistant") void speakReply(item.id, item.text);
    }
  });

  $("prompt-card").addEventListener("click", (event) => {
    const target = (event.target as HTMLElement).closest<HTMLElement>("[data-action]");
    if (target === null || ui.question === null) return;
    const q = ui.question;
    const action = target.dataset.action;
    if (action === "answer") {
      target.closest(".prompt-choices")?.querySelectorAll("button").forEach((b) => ((b as HTMLButtonElement).disabled = true));
      promptSentId = q.id;
      const raw = target.dataset.value ?? "";
      sendInput({ type: "answer", id: q.id, value: raw === "__null__" ? null : raw });
    } else if (action === "pick") {
      target.closest(".prompt-choices")?.querySelectorAll("button").forEach((b) => ((b as HTMLButtonElement).disabled = true));
      promptSentId = q.id;
      const index = Number(target.dataset.index);
      sendInput({ type: "picked", id: q.id, index: index >= 0 ? index : null });
    } else if (action === "answer-text" || action === "deny-text") {
      const input = $("prompt-input") as HTMLInputElement | null;
      const value = input?.value.trim() ?? "";
      if (action === "answer-text") {
        sendInput({ type: "answer", id: q.id, value });
      } else {
        if (value.length === 0) return;
        sendInput({ type: "answer", id: q.id, value: "n " + value });
      }
      target.closest(".prompt-choices")?.querySelectorAll("button").forEach((b) => ((b as HTMLButtonElement).disabled = true));
      promptSentId = q.id;
    }
  });

  $("prompt-card").addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing) return;
    const target = event.target as HTMLElement;
    if (target.id !== "prompt-input") return;
    const card = target.closest(".prompt-card");
    const action = card?.querySelector<HTMLElement>("[data-action='answer-text'], [data-action='deny-text']");
    if (action) {
      event.preventDefault();
      action.click();
    }
  });

  $("voice-chips").addEventListener("click", (event) => {
    const target = (event.target as HTMLElement).closest<HTMLElement>("[data-action]");
    if (target === null || ambiguity === null) return;
    const action = target.dataset.action;
    if (action === "keep-words") {
      ambiguity = null;
      render();
      return;
    }
    if (action === "term") {
      const term = target.dataset.term ?? "";
      const input = $("input") as HTMLTextAreaElement;
      const escaped = ambiguity.phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      input.value = input.value.replace(new RegExp(escaped, "gi"), term);
      resizeInput();
      ambiguity = null;
      render();
    }
  });

  $("drawer-content").addEventListener("click", (event) => {
    const target = (event.target as HTMLElement).closest<HTMLElement>("[data-action]");
    if (target === null) return;
    const action = target.dataset.action;
    if (action === "open-running" && target.dataset.sessionId) {
      void openSession({ sessionId: target.dataset.sessionId });
    } else if (action === "resume" && target.dataset.id && target.dataset.cwd) {
      void openSession({ cwd: target.dataset.cwd, resume: target.dataset.id });
    } else if (action === "new-in" && target.dataset.cwd) {
      void openSession({ cwd: target.dataset.cwd });
    }
  });

  $("sheet").addEventListener("click", (event) => {
    const target = (event.target as HTMLElement).closest<HTMLElement>("[data-action]");
    if (target === null) return;
    const action = target.dataset.action;
    if (action === "close-sheet") {
      closeSheet();
    } else if (action === "set-mode" && target.dataset.mode) {
      const mode = target.dataset.mode;
      closeSheet();
      void request("setMode", { mode })
        .then(() => {
          ui = { ...ui, mode };
          render();
        })
        .catch((err) => {
          voiceError = err instanceof Error ? err.message : String(err);
          render();
        });
    } else if (action === "use-model" && target.dataset.provider && target.dataset.model) {
      const provider = target.dataset.provider;
      const model = target.dataset.model;
      closeSheet();
      sendInput({ type: "submit", text: `/model ${provider}/${model}`, silent: true });
    } else if (action === "set-lang" && target.dataset.lang) {
      setLanguage(target.dataset.lang);
    }
  });

  $("drawer").addEventListener("click", (event) => {
    const target = (event.target as HTMLElement).closest<HTMLElement>("[data-action='review']");
    if (target !== null) {
      closeDrawer();
      void openChangesSheet();
    }
  });

  document.addEventListener("visibilitychange", () => {
    const focused = document.visibilityState === "visible" && document.hasFocus();
    if (attached !== null && synced) sendInput({ type: "focus", focused });
    if (document.visibilityState === "visible" && attached !== null && !synced && !connecting) void reattach();
  });
  window.addEventListener("focus", () => {
    if (attached !== null && synced) sendInput({ type: "focus", focused: true });
  });
  window.addEventListener("blur", () => {
    if (attached !== null && synced) sendInput({ type: "focus", focused: false });
  });
  window.addEventListener("beforeunload", () => {
    closeStream();
  });
  const timeline = $("timeline");
  timeline.addEventListener("scroll", () => {
    const away = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight > 200;
    $("latest-btn").classList.toggle("hidden", !away);
  });
  $("latest-btn").addEventListener("click", () => {
    timeline.scrollTop = timeline.scrollHeight;
    $("latest-btn").classList.add("hidden");
  });
}

const mobileDevice = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
const forceMobile = new URLSearchParams(location.search).has("mobile");
if (!mobileDevice && !forceMobile) {
  // Desktop browsers get the full desktop app UI at /desktop/.
  location.replace("/desktop/" + location.search + location.hash);
} else {
  bindEvents();
  void boot().catch((err) => {
    showPairScreen(err instanceof Error ? err.message : String(err));
  });
}
