// The Tauri global (withGlobalTauri) and the message shapes of `sheyna --bridge`.
type Tauri = {
  core: { invoke<T>(command: string, args?: object): Promise<T> };
  event: { listen(name: string, handler: (event: { payload: [number, string] }) => void): Promise<() => void> };
  window: { getCurrentWindow(): { minimize(): Promise<void>; toggleMaximize(): Promise<void>; isMaximized(): Promise<boolean>; close(): Promise<void> } };
  dialog: {
    open(options: {
      directory?: boolean;
      multiple?: boolean;
      title?: string;
      defaultPath?: string;
      filters?: { name: string; extensions: string[] }[];
    }): Promise<string | string[] | null>;
  };
};
export const tauri = () => (window as unknown as { __TAURI__: Tauri }).__TAURI__;
/** True in the browser build served by the remote daemon, where a web transport replaces Tauri. */
export const isWebClient = () => typeof window !== "undefined" && Boolean((window as unknown as { __SHEYNA_WEB__?: boolean }).__SHEYNA_WEB__);
export type BridgeEvent = { type: string } & Record<string, any>;
export type Session = { id: string; title: string; updatedAt: string; workspace: string; settled?: boolean };
/** A running background session reported by `sheyna --daemon-list`. */
export type DaemonSessionInfo = {
  id: string; cwd: string; savedId: string | null; title: string; model: string | null; mode: string | null;
  busy: boolean; status: "starting" | "busy" | "idle" | "ended"; pending: "main" | "question" | "pick" | null;
  createdAt: string; updatedAt: string; seq: number;
};
export type DaemonSessionList = { daemon: boolean; sessions: DaemonSessionInfo[] };
/** One item of a saved session's transcript, as returned by the `transcript` request. */
export type HistoryEntry =
  | { kind: "user"; text: string; attachments?: string[] }
  | { kind: "assistant"; text: string }
  | { kind: "exec"; code: string }
  | { kind: "tool"; ok: boolean; text: string; diff?: string[] }
  | { kind: "result"; ok: boolean; ms: number; output: string }
  | { kind: "break"; reason: "new" | "compact" | "rewind" };
export type Transcript = {
  id: string; title: string; workspace: string | null; updatedAt: string;
  mode: string | null; model: string | null; provider?: string | null; effort: string | null; history: HistoryEntry[];
};
/** One key per folder, however its path was written. */
export const folderKey = (path: string) => path.replace(/\\/g, "/").replace(/\/$/, "").toLowerCase();
export const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? "sheyna";
/** Just the last path segment, for showing a file by name with its full path in a tooltip. */
export const fileName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;
export type TokenUsage = {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  reasoningTokens?: number;
  cachedPromptTokens?: number;
};
export type ProviderKind = "sarvam" | "openai-compatible";
export type ProviderKey = {
  id: string;
  label?: string;
  apiKey: string;
  lastUsedAt?: number;
};
export type ProviderProfile = {
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  keys?: ProviderKey[];
  activeKeyId?: string;
  /** Legacy single-key mirror of the active key. */
  apiKey?: string;
  models?: string[];
  model?: string;
  maxTokens?: number;
};
export type ProviderKeyCheck = {
  keyId: string;
  label?: string;
  status: "valid" | "invalid" | "missing" | "error";
  modelCount?: number;
  models?: string[];
  error?: string;
};
export type ProviderCheckResult = {
  name: string;
  status: "valid" | "invalid" | "missing" | "error";
  kind: ProviderKind;
  baseUrl: string;
  keys?: ProviderKeyCheck[];
  modelCount?: number;
  models?: string[];
  error?: string;
  checkedAt: number;
};
export type ExportedProvidersBundle = {
  version: 1;
  exportedAt: string;
  defaultModel?: { provider: string; model: string } | null;
  activeProvider: string | null;
  providers: Record<string, ProviderProfile>;
};
export type ProviderGroup = {
  provider: string;
  kind: ProviderKind;
  baseUrl: string;
  selected: boolean;
  models: { id: string; name: string; contextWindow?: number }[];
  error?: string;
};
export type Catalog = {
  saved?: boolean;
  model: string; mode: string; effort: string; thinking: boolean; sessionId: string | null;
  provider: string; providerKind: ProviderKind; baseUrl: string;
  models: { id: string; name: string; contextWindow?: number }[];
  /** The selected model and its provider, or null when nothing is selected. */
  selection?: { provider: string; model: string } | null;
  /** Every configured provider with its models, for the grouped picker. */
  providerGroups?: ProviderGroup[];
  providers: string[]; workspace: string; sessions: Session[];
  commands: { name: string; description: string }[];
};
