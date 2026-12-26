import {
  Archive,
  ArrowLeftRight,
  Check,
  Copy,
  Download,
  EyeOff,
  FolderOpen,
  FolderPlus,
  HardDrive,
  KeyRound,
  Plus,
  Power,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Smartphone,
  Square,
  Trash2,
  Upload,
  type LucideIcon,
} from "lucide-react";
import { motion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { AddProvider } from "@/components/add-provider";
import { ProjectIcon } from "@/components/project-icon";
import { SessionIcon } from "@/components/session-icon";
import { Empty, Field, Group, Notice, Page, Row, Status, Tag, ToggleRow } from "@/components/settings-ui";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  folderKey,
  folderName,
  tauri,
  type DaemonSessionList,
  type ExportedProvidersBundle,
  type ProviderCheckResult,
  type ProviderKind,
  type ProviderProfile,
  type Session,
} from "@/bridge";
import { isWebClient } from "@/bridge";
import { cn } from "@/lib/utils";

type Tab = "startup" | "sessions" | "providers" | "projects" | "remote" | "transfer" | "paths" | "update";

type RemoteDevice = { id: string; name: string; createdAt: string; lastSeenAt?: string };
type RemoteStatus = {
  enabled: boolean;
  port: number;
  httpsPort: number;
  running: boolean;
  devices: RemoteDevice[];
  url?: string | null;
  error?: string;
  tailscale?: { installed: boolean; backendState: string; dnsName?: string | null; error?: string };
};
type RemotePairing = {
  code: string;
  expiresAt: string;
  url?: string | null;
  pairingUrl?: string;
  qr?: string | null;
};

type ImportResult = {
  imported: number;
  updated: number;
  skipped: number;
  invalid: string[];
  providers: string[];
};

type SessionSettings = {
  autoSettleDays: number;
};

type SessionExportBundle = {
  version: number;
  exportedAt: string;
  settings: SessionSettings;
  sessions: unknown[];
};

type UpdateCheckResult = {
  configured: boolean;
  source: string | null;
  sourceOrigin: "env" | "config" | "default" | null;
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  notes: string | null;
  publishedAt: string | null;
  platform: string;
  cliAsset: boolean;
  desktopAsset: boolean;
  installers?: string[];
  error?: string;
};

type PathSettings = {
  home: string;
  configFile: string;
  historyFile: string;
  source: "env" | "hermetic" | "custom" | "default";
  defaultHome: string;
  userHome: string;
  locationFile: string;
  customHome: string | null;
  savedCliPath: string | null;
  savedNodePath: string | null;
  overrides: { home: string | null; cli: string | null; node: string | null };
  cliError?: string;
  appExe: string | null;
  appDir: string | null;
  bundledCliPath: string | null;
  activeCliPath: string;
  activeCliSource: "env" | "saved" | "bundled" | "dev";
  activeCliKind: "js" | "executable";
  activeNodePath: string;
  nodeSource: "env" | "saved" | "path";
};

type DataHomeChange = {
  home: string;
  previousHome: string;
  source: PathSettings["source"];
  migrated: boolean;
  copiedFiles: number;
  destinationHadData: boolean;
  defaultHome: string;
};

type PathsMutationResult = {
  status: PathSettings;
  changed: {
    data?: DataHomeChange;
    cliPath?: string | null;
    nodePath?: string | null;
  };
};

type UpdateInstallResult = {
  previousVersion: string;
  version: string;
  cliUpdated: boolean;
  desktopUpdated: boolean;
  desktopScheduled: boolean;
  restarting: boolean;
  notes: string | null;
};

const kindLabel = (kind: ProviderKind | undefined): string =>
  kind === "sarvam" ? "Sarvam AI" : kind === "openai-compatible" ? "OpenAI-compatible" : "";

export type SettingsViewProps = {
  onClose: () => void;
  providers: string[];
  activeProvider: string;
  providerKind?: ProviderKind;
  model?: string;
  baseUrl: string;
  projects: string[];
  hiddenProjects: string[];
  sessions: Session[];
  reopenLast: boolean;
  setReopenLast: (value: boolean) => void;
  startMinimized: boolean;
  setStartMinimized: (value: boolean) => void;
  addProject: () => void;
  hideProject: (path: string) => void;
  restoreProject: (key: string) => void;
  restoreAllProjects: () => void;
  newSession: (path: string) => void;
  request: <T>(method: string, params?: Record<string, unknown>) => Promise<T>;
};

const TABS: { id: Tab; label: string; icon: LucideIcon }[] = [
  { id: "startup", label: "Startup", icon: Power },
  { id: "sessions", label: "Sessions", icon: Archive },
  { id: "providers", label: "Providers", icon: KeyRound },
  { id: "projects", label: "Projects", icon: FolderOpen },
  { id: "remote", label: "Remote", icon: Smartphone },
  { id: "paths", label: "Paths", icon: HardDrive },
  { id: "transfer", label: "Import / Export", icon: ArrowLeftRight },
  { id: "update", label: "Updates", icon: RefreshCw },
];

export function SettingsView({
  onClose,
  providers,
  activeProvider,
  providerKind,
  model,
  baseUrl,
  projects,
  hiddenProjects,
  sessions,
  reopenLast,
  setReopenLast,
  startMinimized,
  setStartMinimized,
  addProject,
  hideProject,
  restoreProject,
  restoreAllProjects,
  newSession,
  request,
}: SettingsViewProps) {
  const web = isWebClient();
  const visibleTabs = web ? TABS.filter((item) => item.id !== "paths" && item.id !== "update" && item.id !== "remote") : TABS;
  const [tab, setTab] = useState<Tab>("startup");
  const [remoteStatus, setRemoteStatus] = useState<RemoteStatus | null>(null);
  const [remoteLoading, setRemoteLoading] = useState(false);
  const [remoteBusy, setRemoteBusy] = useState<string | null>(null);
  const [remoteNotice, setRemoteNotice] = useState<{ level: "ok" | "error" | "info"; text: string } | null>(null);
  const [remotePairing, setRemotePairing] = useState<RemotePairing | null>(null);
  const [remoteCopied, setRemoteCopied] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [providerNotice, setProviderNotice] = useState<{ level: "ok" | "error"; text: string } | null>(null);
  const [checks, setChecks] = useState<Record<string, ProviderCheckResult>>({});
  const [checkingAll, setCheckingAll] = useState(false);
  const [checkingOne, setCheckingOne] = useState<Record<string, boolean>>({});
  const [editingKeyFor, setEditingKeyFor] = useState<string | null>(null);
  const [keyDraft, setKeyDraft] = useState("");
  const [keyLabelDraft, setKeyLabelDraft] = useState("");
  const [keyBusy, setKeyBusy] = useState<Record<string, boolean>>({});
  const [providerProfiles, setProviderProfiles] = useState<Record<string, ProviderProfile>>({});
  /** The model in use: the last used default, or the one this session picked. */
  const selectedModel = model;
  const rootRef = useRef<HTMLDivElement>(null);

  // Startup state
  const [launchOnBoot, setLaunchOnBoot] = useState(false);
  const [startupBusy, setStartupBusy] = useState(false);
  const [startupError, setStartupError] = useState<string | null>(null);
  const [daemonList, setDaemonList] = useState<DaemonSessionList | null>(null);
  const [daemonLoading, setDaemonLoading] = useState(false);

  // Update state
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
  const [updateChecked, setUpdateChecked] = useState(false);
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateInstalling, setUpdateInstalling] = useState(false);
  const [updateNotice, setUpdateNotice] = useState<{ level: "ok" | "error" | "info"; text: string } | null>(null);
  const [updateSource, setUpdateSource] = useState("");
  const [updateSourceBusy, setUpdateSourceBusy] = useState(false);

  // Paths / installation state
  const [pathsInfo, setPathsInfo] = useState<PathSettings | null>(null);
  const [pathsLoaded, setPathsLoaded] = useState(false);
  const [pathsLoading, setPathsLoading] = useState(false);
  const [pathsBusy, setPathsBusy] = useState<string | null>(null);
  const [pathsNotice, setPathsNotice] = useState<{ level: "ok" | "error" | "info"; text: string } | null>(null);
  const [dataPathInput, setDataPathInput] = useState("");
  const [cliPathInput, setCliPathInput] = useState("");
  const [nodePathInput, setNodePathInput] = useState("");

  // Import / Export state
  const [overwriteImport, setOverwriteImport] = useState(true);
  const [importText, setImportText] = useState("");
  const [transferNotice, setTransferNotice] = useState<{ level: "ok" | "error"; text: string } | null>(null);
  const [transferBusy, setTransferBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Sessions / settling state
  const [autoSettleDaysInput, setAutoSettleDaysInput] = useState("7");
  const [sessionSettingsLoaded, setSessionSettingsLoaded] = useState(false);
  const [sessionSettingsBusy, setSessionSettingsBusy] = useState(false);
  const [sessionSettingsNotice, setSessionSettingsNotice] = useState<{ level: "ok" | "error"; text: string } | null>(null);
  const [sessionExportBusy, setSessionExportBusy] = useState(false);
  const [sessionExportNotice, setSessionExportNotice] = useState<{ level: "ok" | "error"; text: string } | null>(null);
  const [sessionsCopied, setSessionsCopied] = useState(false);

  const loadDaemon = async () => {
    setDaemonLoading(true);
    try {
      const raw = await tauri().core.invoke<string>("daemon_sessions");
      setDaemonList(JSON.parse(raw) as DaemonSessionList);
    } catch {
      setDaemonList(null);
    } finally {
      setDaemonLoading(false);
    }
  };

  const loadProviderProfiles = async (): Promise<void> => {
    try {
      const bundle = await request<ExportedProvidersBundle>("exportProviders");
      setProviderProfiles(bundle.providers ?? {});
    } catch {
      /* profiles are optional for display; the catalog still lists provider names */
    }
  };

  useEffect(() => {
    void tauri()
      .core.invoke<boolean>("get_launch_at_startup")
      .then((val) => setLaunchOnBoot(Boolean(val)))
      .catch(() => setLaunchOnBoot(false));
    void loadDaemon();
    void loadProviderProfiles();
  }, []);

  useEffect(() => {
    if (tab === "providers") void loadProviderProfiles();
  }, [tab]);

  useEffect(() => {
    if (tab === "update" && !updateChecked) void checkForUpdates(false);
  }, [tab, updateChecked]);

  useEffect(() => {
    if (tab === "sessions" && !sessionSettingsLoaded) void loadSessionSettings();
  }, [tab, sessionSettingsLoaded]);

  useEffect(() => {
    if (tab === "paths" && !pathsLoaded) void loadPaths();
  }, [tab, pathsLoaded]);

  useEffect(() => {
    if (tab !== "remote") return;
    void loadRemote();
    const timer = setInterval(() => void loadRemote(true), 2500);
    const onFocus = () => void loadRemote(true);
    window.addEventListener("focus", onFocus);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [tab]);

  // Each section starts at its top; the pane that scrolls belongs to the app shell.
  useEffect(() => {
    rootRef.current?.parentElement?.scrollTo({ top: 0 });
  }, [tab]);

  // Providers are checked only when the person asks (Check all or a row's check button).

  const toggleLaunchOnBoot = async (next: boolean) => {
    setStartupBusy(true);
    setStartupError(null);
    try {
      const updated = await tauri().core.invoke<boolean>("set_launch_at_startup", { enabled: next });
      setLaunchOnBoot(Boolean(updated));
    } catch (err) {
      setStartupError(err instanceof Error ? err.message : String(err));
    } finally {
      setStartupBusy(false);
    }
  };

  async function loadRemote(silent = false): Promise<void> {
    if (!silent) {
      setRemoteLoading(true);
      setRemoteNotice(null);
    }
    try {
      const raw = await tauri().core.invoke<string>("remote_status");
      const status = JSON.parse(raw) as RemoteStatus;
      setRemoteStatus(status);
      if (!status.enabled) setRemotePairing(null);
    } catch (err) {
      if (!silent) setRemoteNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      if (!silent) setRemoteLoading(false);
    }
  }

  const enableRemote = async () => {
    setRemoteBusy("on");
    setRemoteNotice(null);
    try {
      const raw = await tauri().core.invoke<string>("remote_on", { httpsPort: remoteStatus?.httpsPort ?? null });
      const result = JSON.parse(raw) as {
        enabled?: boolean;
        url?: string | null;
        pairing?: { code: string; expiresAt: string };
        pairingUrl?: string;
        qr?: string | null;
      };
      if (result.pairing !== undefined) {
        setRemotePairing({
          ...result.pairing,
          url: result.url ?? null,
          ...(result.pairingUrl !== undefined ? { pairingUrl: result.pairingUrl } : {}),
          ...(typeof result.qr === "string" ? { qr: result.qr } : {}),
        });
      }
      await loadRemote();
      setRemoteNotice({ level: "ok", text: "Remote access is on." });
    } catch (err) {
      setRemoteNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setRemoteBusy(null);
    }
  };

  const disableRemote = async () => {
    setRemoteBusy("off");
    setRemoteNotice(null);
    try {
      await tauri().core.invoke<string>("remote_off");
      setRemotePairing(null);
      await loadRemote();
      setRemoteNotice({ level: "ok", text: "Remote access is off." });
    } catch (err) {
      setRemoteNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setRemoteBusy(null);
    }
  };

  const pairRemote = async () => {
    setRemoteBusy("pair");
    setRemoteNotice(null);
    try {
      const raw = await tauri().core.invoke<string>("remote_pair");
      const result = JSON.parse(raw) as {
        pairing?: { code: string; expiresAt: string };
        url?: string | null;
        pairingUrl?: string;
        qr?: string | null;
      };
      if (result.pairing !== undefined) {
        setRemotePairing({
          ...result.pairing,
          url: result.url ?? remoteStatus?.url ?? null,
          ...(result.pairingUrl !== undefined ? { pairingUrl: result.pairingUrl } : {}),
          ...(typeof result.qr === "string" ? { qr: result.qr } : {}),
        });
      }
      setRemoteNotice({ level: "ok", text: "New pairing code created." });
    } catch (err) {
      setRemoteNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setRemoteBusy(null);
    }
  };

  const revokeRemote = async (id: string) => {
    setRemoteBusy("revoke:" + id);
    setRemoteNotice(null);
    try {
      await tauri().core.invoke<string>("remote_revoke", { id });
      await loadRemote();
      setRemoteNotice({ level: "ok", text: id === "all" ? "All paired devices were revoked." : "Device revoked." });
    } catch (err) {
      setRemoteNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setRemoteBusy(null);
    }
  };

  const copyRemote = async (text: string, key: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setRemoteCopied(key);
      setTimeout(() => setRemoteCopied((current) => (current === key ? null : current)), 1600);
    } catch {
      /* clipboard may be unavailable */
    }
  };

  const stopAllDaemon = async () => {
    setDaemonLoading(true);
    try {
      await tauri().core.invoke<string>("stop_all_daemon_sessions");
      await loadDaemon();
    } catch (err) {
      setStartupError(err instanceof Error ? err.message : String(err));
      setDaemonLoading(false);
    }
  };

  const handleRemoveProvider = async (name: string) => {
    setConfirmRemove(null);
    setProviderNotice(null);
    try {
      const res = await request<{ removed: boolean; providers: string[] }>("removeProvider", { name });
      setChecks((prev) => {
        if (!Object.hasOwn(prev, name)) return prev;
        const next = { ...prev };
        delete next[name];
        return next;
      });
      setProviderProfiles((prev) => {
        if (!Object.hasOwn(prev, name)) return prev;
        const next = { ...prev };
        delete next[name];
        return next;
      });
      if (editingKeyFor === name) {
        setEditingKeyFor(null);
        setKeyDraft("");
      }
      setProviderNotice({
        level: res.removed ? "ok" : "error",
        text: res.removed ? `Removed provider "${name}".` : `Provider "${name}" was not found.`,
      });
      void loadProviderProfiles();
    } catch (err) {
      setProviderNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleCheckProviders = async (name?: string) => {
    setProviderNotice(null);
    if (name) {
      setCheckingOne((prev) => ({ ...prev, [name]: true }));
    } else {
      setCheckingAll(true);
    }
    try {
      const res = await request<{ results: ProviderCheckResult[] }>("checkProviders", name ? { name } : {});
      setChecks((prev) => {
        const next = { ...prev };
        for (const item of res.results) next[item.name] = item;
        return next;
      });
      if (!name) {
        const valid = res.results.filter((r) => r.status === "valid").length;
        const invalid = res.results.filter((r) => r.status === "invalid").length;
        const missing = res.results.filter((r) => r.status === "missing").length;
        const errored = res.results.filter((r) => r.status === "error").length;
        const parts = [`${valid} valid`];
        if (invalid > 0) parts.push(`${invalid} invalid`);
        if (missing > 0) parts.push(`${missing} missing key`);
        if (errored > 0) parts.push(`${errored} error`);
        setProviderNotice({ level: invalid > 0 || errored > 0 ? "error" : "ok", text: `Checked ${res.results.length}: ${parts.join(", ")}.` });
      }
    } catch (err) {
      setProviderNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      if (name) {
        setCheckingOne((prev) => ({ ...prev, [name]: false }));
      } else {
        setCheckingAll(false);
      }
    }
  };

  const handleAddProviderKey = async (name: string, rawKey: string, label: string) => {
    const trimmed = rawKey.trim();
    if (!trimmed) return;
    setProviderNotice(null);
    setKeyBusy((prev) => ({ ...prev, [name]: true }));
    try {
      const res = await request<{ provider: ProviderProfile }>("addProviderKey", {
        name,
        apiKey: trimmed,
        ...(label.trim().length > 0 ? { label: label.trim() } : {}),
      });
      setProviderProfiles((prev) => ({ ...prev, [name]: res.provider }));
      setEditingKeyFor(null);
      setKeyDraft("");
      setKeyLabelDraft("");
      setProviderNotice({ level: "ok", text: `Added a key to "${name}".` });
      void loadProviderProfiles();
    } catch (err) {
      setProviderNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setKeyBusy((prev) => ({ ...prev, [name]: false }));
    }
  };

  const handleSetActiveProviderKey = async (name: string, id: string) => {
    setProviderNotice(null);
    setKeyBusy((prev) => ({ ...prev, [name]: true }));
    try {
      const res = await request<{ provider: ProviderProfile }>("setActiveProviderKey", { name, id });
      setProviderProfiles((prev) => ({ ...prev, [name]: res.provider }));
      setProviderNotice({ level: "ok", text: `"${name}" now uses key "${id}".` });
    } catch (err) {
      setProviderNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setKeyBusy((prev) => ({ ...prev, [name]: false }));
    }
  };

  const handleRemoveProviderKey = async (name: string, id: string) => {
    setProviderNotice(null);
    setKeyBusy((prev) => ({ ...prev, [name]: true }));
    try {
      const res = await request<{ provider: ProviderProfile }>("removeProviderKey", { name, id });
      setProviderProfiles((prev) => ({ ...prev, [name]: res.provider }));
      setProviderNotice({ level: "ok", text: `Removed key "${id}" from "${name}".` });
    } catch (err) {
      setProviderNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setKeyBusy((prev) => ({ ...prev, [name]: false }));
    }
  };

  // Combine explicit projects and folders discovered in saved sessions.
  const sessionCounts = new Map<string, { path: string; count: number }>();
  for (const s of sessions) {
    const key = folderKey(s.workspace);
    const prev = sessionCounts.get(key);
    sessionCounts.set(key, { path: prev?.path ?? s.workspace, count: (prev?.count ?? 0) + 1 });
  }
  const hiddenSet = new Set(hiddenProjects);
  const activeProjectRows = new Map<string, { path: string; count: number }>();
  for (const p of projects) {
    const key = folderKey(p);
    if (hiddenSet.has(key)) continue;
    activeProjectRows.set(key, { path: p, count: sessionCounts.get(key)?.count ?? 0 });
  }
  for (const [key, entry] of sessionCounts) {
    if (hiddenSet.has(key) || activeProjectRows.has(key)) continue;
    activeProjectRows.set(key, entry);
  }
  const hiddenProjectRows = hiddenProjects.map((key) => ({
    key,
    path: sessionCounts.get(key)?.path ?? key,
    count: sessionCounts.get(key)?.count ?? 0,
  }));
  const activeSessionCount = sessions.filter((s) => !s.settled).length;
  const settledSessionCount = sessions.filter((s) => s.settled).length;

  const buildExport = async (): Promise<ExportedProvidersBundle> => request<ExportedProvidersBundle>("exportProviders");

  const handleDownloadExport = async () => {
    setTransferBusy(true);
    setTransferNotice(null);
    try {
      const bundle = await buildExport();
      const count = Object.keys(bundle.providers ?? {}).length;
      const blob = new Blob([JSON.stringify(bundle, null, 2) + "\n"], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "sheyna-providers.json";
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setTransferNotice({ level: "ok", text: `Exported ${count} provider ${count === 1 ? "profile" : "profiles"} to sheyna-providers.json.` });
    } catch (err) {
      setTransferNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setTransferBusy(false);
    }
  };

  const handleCopyExport = async () => {
    setTransferBusy(true);
    setTransferNotice(null);
    try {
      const bundle = await buildExport();
      await navigator.clipboard.writeText(JSON.stringify(bundle, null, 2));
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
      const count = Object.keys(bundle.providers ?? {}).length;
      setTransferNotice({ level: "ok", text: `Copied ${count} provider ${count === 1 ? "profile" : "profiles"} as JSON.` });
    } catch (err) {
      setTransferNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setTransferBusy(false);
    }
  };

  const parsedPreview = (() => {
    const raw = importText.trim();
    if (!raw) return null;
    try {
      const obj = JSON.parse(raw) as unknown;
      if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return { error: "JSON must be an object." };
      const record = obj as Record<string, unknown>;
      if (record.providers === null || typeof record.providers !== "object" || Array.isArray(record.providers)) {
        return { error: "Expected a JSON object with a providers object." };
      }
      const map = record.providers as Record<string, unknown>;
      return { count: Object.keys(map).length };
    } catch {
      return { error: "Invalid JSON." };
    }
  })();

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      setImportText(await file.text());
      setTransferNotice(null);
    } catch (err) {
      setTransferNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleImportSubmit = async () => {
    setTransferNotice(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(importText);
    } catch {
      setTransferNotice({ level: "error", text: "Paste valid JSON or choose an exported .json file." });
      return;
    }
    setTransferBusy(true);
    try {
      const res = await request<ImportResult>("importProviders", {
        data: parsed,
        overwrite: overwriteImport,
      });
      const parts = [`${res.imported} added`, `${res.updated} updated`, `${res.skipped} skipped`];
      if (res.invalid.length > 0) parts.push(`${res.invalid.length} invalid`);
      setTransferNotice({ level: "ok", text: `Import complete: ${parts.join(", ")}.` });
      if (res.imported > 0 || res.updated > 0) {
        setImportText("");
        void loadProviderProfiles();
      }
    } catch (err) {
      setTransferNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setTransferBusy(false);
    }
  };

  const loadSessionSettings = async () => {
    try {
      const settings = await request<SessionSettings>("getSessionSettings");
      setAutoSettleDaysInput(String(settings.autoSettleDays));
    } catch (err) {
      setSessionSettingsNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSessionSettingsLoaded(true);
    }
  };

  const saveAutoSettle = async () => {
    const raw = autoSettleDaysInput.trim();
    const days = Number(raw);
    if (raw === "" || !Number.isFinite(days) || !Number.isInteger(days) || days < 0 || days > 3650) {
      setSessionSettingsNotice({ level: "error", text: "Enter a whole number of days from 0 to 3650 (0 turns auto-settling off)." });
      return;
    }
    setSessionSettingsBusy(true);
    setSessionSettingsNotice(null);
    try {
      const res = await request<{ settings: SessionSettings }>("saveSessionSettings", { autoSettleDays: days });
      setAutoSettleDaysInput(String(res.settings.autoSettleDays));
      setSessionSettingsNotice({
        level: "ok",
        text:
          res.settings.autoSettleDays === 0
            ? "Auto-settling is off."
            : `Sessions with no activity for ${res.settings.autoSettleDays} ${res.settings.autoSettleDays === 1 ? "day" : "days"} will settle automatically.`,
      });
    } catch (err) {
      setSessionSettingsNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSessionSettingsBusy(false);
    }
  };

  const buildSessionsExport = async (): Promise<SessionExportBundle> => request<SessionExportBundle>("exportSessions");

  const handleDownloadSessionsExport = async () => {
    setSessionExportBusy(true);
    setSessionExportNotice(null);
    try {
      const bundle = await buildSessionsExport();
      const count = Array.isArray(bundle.sessions) ? bundle.sessions.length : 0;
      const blob = new Blob([JSON.stringify(bundle, null, 2) + "\n"], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "sheyna-sessions.json";
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setSessionExportNotice({ level: "ok", text: `Exported ${count} ${count === 1 ? "session" : "sessions"} to sheyna-sessions.json.` });
    } catch (err) {
      setSessionExportNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSessionExportBusy(false);
    }
  };

  const handleCopySessionsExport = async () => {
    setSessionExportBusy(true);
    setSessionExportNotice(null);
    try {
      const bundle = await buildSessionsExport();
      await navigator.clipboard.writeText(JSON.stringify(bundle, null, 2));
      setSessionsCopied(true);
      setTimeout(() => setSessionsCopied(false), 1800);
      const count = Array.isArray(bundle.sessions) ? bundle.sessions.length : 0;
      setSessionExportNotice({ level: "ok", text: `Copied ${count} ${count === 1 ? "session" : "sessions"} as JSON.` });
    } catch (err) {
      setSessionExportNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSessionExportBusy(false);
    }
  };

  const checkForUpdates = async (force = true): Promise<UpdateCheckResult | null> => {
    if (!force && updateChecked) return updateInfo;
    setUpdateChecking(true);
    setUpdateNotice(null);
    try {
      const raw = await tauri().core.invoke<string>("update_check");
      const info = JSON.parse(raw) as UpdateCheckResult;
      setUpdateInfo(info);
      setUpdateSource(info.source ?? "");
      setUpdateChecked(true);
      return info;
    } catch (err) {
      setUpdateChecked(true);
      setUpdateNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
      return null;
    } finally {
      setUpdateChecking(false);
    }
  };

  const saveUpdateSource = async () => {
    setUpdateSourceBusy(true);
    setUpdateNotice(null);
    try {
      await tauri().core.invoke<string>("update_set_source", { url: updateSource.trim() });
      const info = await checkForUpdates(true);
      if (info !== null && info.error === undefined) {
        setUpdateNotice({ level: "ok", text: "Update source saved." });
      }
    } catch (err) {
      setUpdateNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setUpdateSourceBusy(false);
    }
  };

  const installUpdate = async () => {
    if (updateInfo === null || !updateInfo.updateAvailable) return;
    setUpdateInstalling(true);
    setUpdateNotice({ level: "info", text: "Downloading and installing update." });
    try {
      const raw = await tauri().core.invoke<string>("update_install");
      const result = JSON.parse(raw) as UpdateInstallResult;
      setUpdateNotice({ level: "ok", text: `Installed sheyna ${result.version}. Restarting.` });
      setTimeout(() => {
        void tauri().core.invoke("restart_app", { relaunch: !result.desktopScheduled }).catch(() => {});
      }, 350);
    } catch (err) {
      setUpdateInstalling(false);
      setUpdateNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    }
  };

  const applyPathStatus = (status: PathSettings): void => {
    setPathsInfo(status);
    setDataPathInput(status.home);
    setCliPathInput(status.savedCliPath ?? "");
    setNodePathInput(status.savedNodePath ?? "");
  };

  async function loadPaths(): Promise<void> {
    setPathsLoading(true);
    setPathsNotice(null);
    try {
      const raw = await tauri().core.invoke<string>("paths_status");
      applyPathStatus(JSON.parse(raw) as PathSettings);
    } catch (err) {
      setPathsNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setPathsLoaded(true);
      setPathsLoading(false);
    }
  }

  const describeDataChange = (data: DataHomeChange | undefined): string => {
    if (data === undefined) return "Data folder updated.";
    if (data.home === data.previousHome) return `Data folder is already ${data.home}.`;
    const moved = data.migrated
      ? ` Copied ${data.copiedFiles} ${data.copiedFiles === 1 ? "file" : "files"}.`
      : data.destinationHadData
        ? " The destination already had data, so its files were kept and nothing was overwritten."
        : " The previous folder had no files to copy.";
    return `Data folder changed to ${data.home}.${moved} Restart running sessions and the background daemon to use it.`;
  };

  const saveDataPath = async (): Promise<void> => {
    const target = dataPathInput.trim();
    if (!target) {
      setPathsNotice({ level: "error", text: "Enter a data folder path." });
      return;
    }
    setPathsBusy("data");
    setPathsNotice(null);
    try {
      const raw = await tauri().core.invoke<string>("paths_set_data", { path: target });
      const result = JSON.parse(raw) as PathsMutationResult;
      applyPathStatus(result.status);
      setPathsNotice({ level: "ok", text: describeDataChange(result.changed.data) });
    } catch (err) {
      setPathsNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setPathsBusy(null);
    }
  };

  const resetDataPath = async (): Promise<void> => {
    setPathsBusy("data");
    setPathsNotice(null);
    try {
      const raw = await tauri().core.invoke<string>("paths_reset_data");
      const result = JSON.parse(raw) as PathsMutationResult;
      applyPathStatus(result.status);
      setPathsNotice({ level: "ok", text: describeDataChange(result.changed.data) });
    } catch (err) {
      setPathsNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setPathsBusy(null);
    }
  };

  const pickDataFolder = async (): Promise<void> => {
    try {
      const dir = await tauri().dialog.open({
        directory: true,
        multiple: false,
        title: "Choose sheyna data folder",
        ...(pathsInfo?.home ? { defaultPath: pathsInfo.home } : {}),
      });
      if (typeof dir === "string" && dir) {
        setDataPathInput(dir);
        setPathsNotice(null);
      }
    } catch (err) {
      setPathsNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    }
  };

  const saveExecutablePath = async (kind: "cli" | "node"): Promise<void> => {
    const target = (kind === "cli" ? cliPathInput : nodePathInput).trim();
    if (!target) {
      setPathsNotice({ level: "error", text: kind === "cli" ? "Enter a CLI path." : "Enter a Node executable path." });
      return;
    }
    setPathsBusy(kind);
    setPathsNotice(null);
    try {
      const raw = await tauri().core.invoke<string>(
        kind === "cli" ? "paths_set_cli" : "paths_set_node",
        { path: target },
      );
      applyPathStatus(JSON.parse(raw) as PathSettings);
      setPathsNotice({
        level: "ok",
        text: kind === "cli" ? "CLI path saved. New sessions will use it." : "Node path saved. New sessions will use it.",
      });
    } catch (err) {
      setPathsNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setPathsBusy(null);
    }
  };

  const resetExecutablePath = async (kind: "cli" | "node"): Promise<void> => {
    setPathsBusy(kind);
    setPathsNotice(null);
    try {
      const raw = await tauri().core.invoke<string>(
        kind === "cli" ? "paths_reset_cli" : "paths_reset_node",
      );
      applyPathStatus(JSON.parse(raw) as PathSettings);
      setPathsNotice({
        level: "ok",
        text: kind === "cli" ? "CLI path reset; using the bundled or development CLI." : "Node path reset; using node from PATH.",
      });
    } catch (err) {
      setPathsNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setPathsBusy(null);
    }
  };

  const pickExecutable = async (kind: "cli" | "node"): Promise<void> => {
    try {
      const current = kind === "cli" ? pathsInfo?.activeCliPath : pathsInfo?.activeNodePath;
      const picked = await tauri().dialog.open({
        directory: false,
        multiple: false,
        title: kind === "cli" ? "Choose sheyna CLI script or executable" : "Choose Node executable",
        ...(current && current !== "node" ? { defaultPath: current } : {}),
        filters:
          kind === "cli"
            ? [{ name: "CLI script or executable", extensions: ["js", "mjs", "cjs", "exe", "cmd", "bat", "ps1"] }]
            : [{ name: "Node executable", extensions: ["exe", "cmd", "bat"] }],
      });
      if (typeof picked === "string" && picked) {
        if (kind === "cli") setCliPathInput(picked);
        else setNodePathInput(picked);
        setPathsNotice(null);
      }
    } catch (err) {
      setPathsNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    }
  };

  const pathsBusyAny = pathsLoading || pathsBusy !== null;
  const sourceLabel = (source: string): string =>
    source === "custom"
      ? "custom"
      : source === "env"
        ? "environment variable"
        : source === "hermetic"
          ? "test sandbox"
          : source === "saved"
            ? "saved"
            : source === "bundled"
              ? "bundled"
              : source === "dev"
                ? "development build"
                : source === "path"
                  ? "PATH"
                  : "default";

  const daemonSessions = daemonList?.sessions ?? [];

  const settledHint = `${activeSessionCount} active · ${settledSessionCount} settled`;
  const versionLine = updateChecking
    ? "Checking for updates…"
    : updateInfo === null
      ? "Not checked yet."
      : updateInfo.error !== undefined
        ? "Could not check for updates."
        : !updateInfo.configured
          ? "Set an update source below to check for updates."
          : updateInfo.updateAvailable
            ? `Version ${updateInfo.latestVersion} is available.`
            : "sheyna is up to date.";
  const closeKeyForm = () => {
    setEditingKeyFor(null);
    setKeyDraft("");
    setKeyLabelDraft("");
  };

  return (
    <div ref={rootRef} className="@container mx-auto w-full max-w-3xl">
      <div className="flex flex-col gap-4 py-4 @2xl:flex-row @2xl:items-start @2xl:gap-8 @2xl:py-6">
        <nav aria-label="Settings sections" className="flex shrink-0 gap-0.5 overflow-x-auto @2xl:sticky @2xl:top-6 @2xl:w-40 @2xl:flex-col">
          {visibleTabs.map((item) => (
            <button
              key={item.id}
              type="button"
              aria-current={tab === item.id ? "page" : undefined}
              onClick={() => setTab(item.id)}
              className={cn(
                "focus-visible:ring-ring/50 relative flex shrink-0 items-center gap-2 rounded-md px-2.5 py-1.5 text-left font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset",
                tab === item.id ? "text-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {tab === item.id && <motion.span layoutId="active-setting" className="bg-accent absolute inset-0 rounded-md" transition={{ type: "spring", stiffness: 500, damping: 40 }} />}
              <item.icon className="relative size-4" />
              <span className="relative whitespace-nowrap">{item.label}</span>
            </button>
          ))}
        </nav>

        <div className="min-w-0 flex-1">
          {tab === "startup" && (
            <Page title="Startup" description="How sheyna opens and what keeps running.">
              <Group>
                {!web && (
                  <ToggleRow label="Launch sheyna at startup" description="Start automatically when you sign in to Windows."
                    checked={launchOnBoot} disabled={startupBusy} onChange={(next) => void toggleLaunchOnBoot(next)} />
                )}
                {!web && (
                  <ToggleRow label="Start minimized to tray" description="Hide the window to the system tray when sheyna opens."
                    checked={startMinimized} onChange={setStartMinimized} />
                )}
                <ToggleRow label="Reopen last project" description="Remember the last folder you opened across restarts."
                  checked={reopenLast} onChange={setReopenLast} />
              </Group>
              {startupError && <Notice notice={{ level: "error", text: startupError }} />}

              <Group
                title="Background sessions"
                action={
                  <div className="flex items-center gap-1">
                    <Button variant="ghost" size="icon" className="size-7" title="Refresh status" aria-label="Refresh status" disabled={daemonLoading} onClick={() => void loadDaemon()}>
                      <RefreshCw className={cn("size-3.5", daemonLoading && "animate-spin")} />
                    </Button>
                    {daemonSessions.length > 0 && (
                      <Button variant="ghost" size="xs" disabled={daemonLoading} onClick={() => void stopAllDaemon()}>
                        <Square className="fill-current" />
                        Stop all
                      </Button>
                    )}
                  </div>
                }
              >
                {daemonSessions.length === 0 ? (
                  <Empty>
                    {daemonList === null ? (daemonLoading ? "Checking the daemon…" : "Status unavailable.") : daemonList.daemon ? "The daemon is running with no active sessions." : "No background daemon is running."}
                  </Empty>
                ) : (
                  daemonSessions.map((s) => {
                    const waiting = s.pending === "question" || s.pending === "pick";
                    return (
                      <Row key={s.id} icon={<SessionIcon id={s.id} className="size-5 shrink-0" />} title={s.title || folderName(s.cwd)}
                        control={<Status tone={s.busy ? "busy" : waiting ? "warn" : "idle"}>{s.busy ? "Busy" : waiting ? "Waiting" : "Idle"}</Status>} />
                    );
                  })
                )}
              </Group>
            </Page>
          )}

          {tab === "sessions" && (
            <Page title="Sessions" description={settledHint}>
              <Group>
                <Row
                  title="Auto-settle after inactivity"
                  description="Days before an idle thread moves to Settled. 0 turns this off."
                  control={
                    <>
                      <Field type="number" min={0} max={3650} step={1} className="w-20" aria-label="Auto-settle after days of inactivity"
                        value={autoSettleDaysInput} disabled={!sessionSettingsLoaded || sessionSettingsBusy}
                        onChange={(e) => { setAutoSettleDaysInput(e.target.value); setSessionSettingsNotice(null); }}
                        onEnter={() => void saveAutoSettle()} />
                      <Button size="sm" disabled={!sessionSettingsLoaded || sessionSettingsBusy} onClick={() => void saveAutoSettle()}>
                        {sessionSettingsBusy ? "Saving…" : "Save"}
                      </Button>
                    </>
                  }
                >
                  <div className="flex flex-wrap gap-1">
                    {[["7", "Default (7 days)"], ["0", "Off"]].map(([value, label]) => (
                      <Button key={value} variant={autoSettleDaysInput === value ? "secondary" : "ghost"} size="xs" aria-pressed={autoSettleDaysInput === value}
                        disabled={!sessionSettingsLoaded || sessionSettingsBusy}
                        onClick={() => { setAutoSettleDaysInput(value); setSessionSettingsNotice(null); }}>
                        {label}
                      </Button>
                    ))}
                  </div>
                </Row>
              </Group>
              <Notice notice={sessionSettingsNotice} />
              <p className="text-muted-foreground px-1 text-xs">
                You can also settle a thread with its archive button in the sidebar. Opening a settled thread to continue it unsettles it.
              </p>
            </Page>
          )}

          {tab === "providers" && (
            <Page
              title="Providers"
              description={selectedModel ? <>Current model: <span className="text-foreground font-mono text-xs break-all">{activeProvider ? activeProvider + " / " : ""}{selectedModel}</span></> : "No model selected."}
              action={
                <>
                  <Button variant="ghost" size="sm" disabled={checkingAll || providers.length === 0} onClick={() => void handleCheckProviders()}>
                    <ShieldCheck className={cn("size-3.5", checkingAll && "animate-pulse")} />
                    {checkingAll ? "Checking…" : "Check all"}
                  </Button>
                  <Button size="sm" onClick={() => setAdding(true)}>
                    <Plus className="size-3.5" />
                    Add provider
                  </Button>
                </>
              }
            >
              {activeProvider === "" && (
                <p className="text-muted-foreground px-1 text-xs">
                  This session is using environment credentials or an unsaved provider
                  {providerKind ? ` (${kindLabel(providerKind)})` : ""} at {baseUrl || "the default endpoint"}. Add a named provider to keep it.
                </p>
              )}
              <Group>
                {providers.length === 0 && <Empty>No provider profiles saved yet.</Empty>}
                {providers.map((name) => {
                  const isCurrent = name === activeProvider;
                  const confirming = confirmRemove === name;
                  const check = checks[name];
                  const profile = providerProfiles[name];
                  const checking = checkingAll || Boolean(checkingOne[name]);
                  const updating = Boolean(keyBusy[name]);
                  const isEditingKey = editingKeyFor === name;
                  const kind = profile?.kind ?? check?.kind ?? (isCurrent ? providerKind : undefined);
                  const url = profile?.baseUrl ?? check?.baseUrl ?? (isCurrent ? baseUrl : "");
                  const keys = profile?.keys ?? [];
                  const activeKey = keys.find((k) => k.id === profile?.activeKeyId) ?? keys[0];
                  const summary = [kindLabel(kind), url].filter(Boolean).join(" · ");
                  const error = check && check.status !== "valid" ? check.error ?? (check.status === "missing" ? "No API key saved." : "Check failed.") : null;
                  return (
                    <Row
                      key={name}
                      title={name}
                      meta={
                        <>
                          {isCurrent && <Tag>In use</Tag>}
                          {checking ? <Status tone="busy">Checking</Status> : check && (
                            <Status tone={check.status === "valid" ? "ok" : check.status === "missing" ? "warn" : "error"}>
                              {check.status === "valid"
                                ? `Valid${typeof check.modelCount === "number" ? `, ${check.modelCount} ${check.modelCount === 1 ? "model" : "models"}` : ""}`
                                : check.status === "missing" ? "Missing key" : check.status === "invalid" ? "Invalid" : "Error"}
                            </Status>
                          )}
                        </>
                      }
                      description={(summary || error) && (
                        <>
                          {summary && <span className="block truncate" title={summary}>{summary}</span>}
                          {error && <span className="text-destructive block">{error}</span>}
                        </>
                      )}
                      control={confirming ? (
                        <div className="flex items-center gap-1.5" role="group" aria-label={"Remove " + name + "?"}
                          onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setConfirmRemove(null); } }}>
                          <span className="text-xs">Remove provider?</span>
                          <Button autoFocus variant="ghost" size="sm" onClick={() => setConfirmRemove(null)}>Keep</Button>
                          <Button variant="destructive" size="sm" onClick={() => void handleRemoveProvider(name)}>Remove</Button>
                        </div>
                      ) : (
                        <>
                          <Button variant="ghost" size="icon" className="size-7" title={"Check " + name} aria-label={"Check " + name}
                            disabled={checking || updating} onClick={() => void handleCheckProviders(name)}>
                            <RefreshCw className={cn("size-3.5", checking && "animate-spin")} />
                          </Button>
                          <Button variant={isEditingKey ? "secondary" : "ghost"} size="sm" disabled={updating} aria-expanded={isEditingKey}
                            onClick={() => { closeKeyForm(); if (!isEditingKey) setEditingKeyFor(name); }}>
                            <KeyRound className="size-3.5" />
                            {isEditingKey ? "Cancel" : "Add key"}
                          </Button>
                          <Button variant="ghost" size="icon" className="text-muted-foreground hover:text-destructive size-7" title={"Remove " + name} aria-label={"Remove " + name}
                            disabled={updating} onClick={() => setConfirmRemove(name)}>
                            <Trash2 className="size-3.5" />
                          </Button>
                        </>
                      )}
                    >
                      {keys.length > 0 && (
                        <ul aria-label={"API keys for " + name} className="border-border flex flex-col border-l pl-3">
                          {keys.map((key) => {
                            const active = key.id === (activeKey?.id ?? "default");
                            const keyCheck = check?.keys?.find((k) => k.keyId === key.id);
                            return (
                              <li key={key.id} className="flex min-h-7 items-center gap-2 text-xs">
                                <span className="truncate font-mono">{key.id}</span>
                                {key.label && <span className="text-muted-foreground truncate">{key.label}</span>}
                                {active && <Tag>In use</Tag>}
                                {keyCheck?.status === "valid" && <Status tone="ok">Valid</Status>}
                                {keyCheck?.status === "invalid" && <Status tone="error">Invalid</Status>}
                                <span className="flex-1" />
                                {!active && (
                                  <Button variant="ghost" size="xs" disabled={updating} onClick={() => void handleSetActiveProviderKey(name, key.id)}>
                                    Use
                                  </Button>
                                )}
                                {keys.length > 1 && (
                                  <Button variant="ghost" size="icon-xs" className="text-muted-foreground hover:text-destructive" title={"Remove key " + key.id} aria-label={"Remove key " + key.id}
                                    disabled={updating} onClick={() => void handleRemoveProviderKey(name, key.id)}>
                                    <Trash2 />
                                  </Button>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      )}

                      {isEditingKey && (
                        <div className="flex flex-wrap gap-2"
                          onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeKeyForm(); } }}>
                          <Field type="password" autoFocus aria-label="New API key" className="min-w-48 flex-[2] font-mono"
                            value={keyDraft} onChange={(e) => setKeyDraft(e.target.value)}
                            onEnter={() => { if (keyDraft.trim() && !updating) void handleAddProviderKey(name, keyDraft, keyLabelDraft); }}
                            placeholder={kind === "sarvam" ? "New Sarvam API key" : "New API key"} />
                          <Field aria-label="Key label" className="min-w-32 flex-1" value={keyLabelDraft}
                            onChange={(e) => setKeyLabelDraft(e.target.value)} placeholder="Label (optional)"
                            onEnter={() => { if (keyDraft.trim() && !updating) void handleAddProviderKey(name, keyDraft, keyLabelDraft); }} />
                          <Button size="sm" disabled={updating || !keyDraft.trim()} onClick={() => void handleAddProviderKey(name, keyDraft, keyLabelDraft)}>
                            {updating ? "Saving…" : "Save key"}
                          </Button>
                        </div>
                      )}
                    </Row>
                  );
                })}
              </Group>
              <Notice notice={providerNotice} />
            </Page>
          )}

          {tab === "projects" && (
            <Page
              title="Projects"
              description="Folders shown in the sidebar."
              action={
                <Button size="sm" onClick={addProject}>
                  <FolderPlus className="size-3.5" />
                  Add project
                </Button>
              }
            >
              <Group>
                {activeProjectRows.size === 0 && <Empty>No projects yet. Add a folder to get started.</Empty>}
                {[...activeProjectRows].map(([key, row]) => (
                  <Row
                    key={key}
                    icon={<ProjectIcon path={row.path} className="size-7 shrink-0" />}
                    title={folderName(row.path)}
                    meta={<Tag>{row.count} {row.count === 1 ? "session" : "sessions"}</Tag>}
                    description={<span className="block truncate" title={row.path}>{row.path}</span>}
                    control={
                      <>
                        <Button variant="ghost" size="sm" aria-label={"New session in " + folderName(row.path)} onClick={() => { onClose(); newSession(row.path); }}>
                          <Plus className="size-3.5" />
                          New session
                        </Button>
                        <Button variant="ghost" size="icon" className="text-muted-foreground size-7" title="Hide from sidebar" aria-label={"Hide " + folderName(row.path) + " from sidebar"}
                          onClick={() => hideProject(row.path)}>
                          <EyeOff className="size-3.5" />
                        </Button>
                      </>
                    }
                  />
                ))}
              </Group>

              {hiddenProjectRows.length > 0 && (
                <Group
                  title={`Hidden (${hiddenProjectRows.length})`}
                  action={
                    <Button variant="ghost" size="xs" onClick={restoreAllProjects}>
                      <RotateCcw />
                      Restore all
                    </Button>
                  }
                >
                  {hiddenProjectRows.map((row) => (
                    <Row
                      key={row.key}
                      icon={<ProjectIcon path={row.path} className="size-7 shrink-0 opacity-50" />}
                      title={folderName(row.path)}
                      description={<span className="block truncate" title={row.path}>{row.path}</span>}
                      control={<Button variant="ghost" size="sm" onClick={() => restoreProject(row.key)}>Restore</Button>}
                    />
                  ))}
                </Group>
              )}
            </Page>
          )}

          {tab === "paths" && (
            <Page
              title="Paths"
              description="Where sheyna keeps data and what it runs."
              action={pathsInfo && (
                <Button variant="ghost" size="sm" disabled={pathsBusyAny} onClick={() => void loadPaths()}>
                  <RefreshCw className={cn("size-3.5", pathsLoading && "animate-spin")} />
                  Refresh
                </Button>
              )}
            >
              {pathsInfo === null ? (
                <Group>
                  <Empty>
                    <p>{pathsLoading ? "Loading path settings…" : "Path settings are unavailable."}</p>
                    {!pathsLoading && (
                      <Button variant="outline" size="sm" className="mt-2" onClick={() => void loadPaths()}>Retry</Button>
                    )}
                  </Empty>
                </Group>
              ) : (
                <>
                  <Group>
                    <Row
                      title="Data folder"
                      meta={<Tag>{sourceLabel(pathsInfo.source)}</Tag>}
                      description="Provider profiles, sessions, history and cached config. Changing it copies existing files into an empty folder and never overwrites files already there."
                    >
                      <div className="flex gap-2">
                        <Field className="flex-1 font-mono" placeholder="Custom data folder" aria-label="Data folder path" value={dataPathInput}
                          onChange={(e) => { setDataPathInput(e.target.value); setPathsNotice(null); }}
                          onEnter={() => { if (!pathsBusyAny) void saveDataPath(); }} />
                        <Button variant="outline" size="sm" disabled={pathsBusyAny} onClick={() => void pickDataFolder()}>Browse</Button>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button size="sm" disabled={pathsBusyAny} onClick={() => void saveDataPath()}>
                          {pathsBusy === "data" ? "Saving…" : "Save folder"}
                        </Button>
                        <Button variant="ghost" size="sm" disabled={pathsBusyAny || pathsInfo.source !== "custom"} onClick={() => void resetDataPath()}>
                          Reset to default
                        </Button>
                      </div>
                      <p className="text-muted-foreground text-xs break-all">Default: <span className="font-mono">{pathsInfo.defaultHome}</span></p>
                      <p className="text-muted-foreground text-xs">Restart running sessions and the background daemon after moving the folder.</p>
                      {pathsInfo.overrides.home !== null && (
                        <p className="text-warn text-xs break-all">
                          <code>SHEYNA_HOME</code> is set to <span className="font-mono">{pathsInfo.overrides.home}</span>, so the saved folder is not used until it is unset.
                        </p>
                      )}
                      {pathsInfo.source === "hermetic" && (
                        <p className="text-warn text-xs">
                          Test mode is active (<code>SHEYNA_TEST</code> or <code>NODE_ENV=test</code>), so a temporary folder is used and folder changes are disabled.
                        </p>
                      )}
                    </Row>
                  </Group>

                  {(["cli", "node"] as const).map((kind) => {
                    const cli = kind === "cli";
                    const value = cli ? cliPathInput : nodePathInput;
                    const setValue = cli ? setCliPathInput : setNodePathInput;
                    const override = cli ? pathsInfo.overrides.cli : pathsInfo.overrides.node;
                    const saved = cli ? pathsInfo.savedCliPath : pathsInfo.savedNodePath;
                    return (
                      <Group key={kind}>
                        <Row
                          title={cli ? "CLI executable" : "Node executable"}
                          meta={
                            <>
                              <Tag>{sourceLabel(cli ? pathsInfo.activeCliSource : pathsInfo.nodeSource)}</Tag>
                              {cli && <Tag>{pathsInfo.activeCliKind === "js" ? "JavaScript (uses Node)" : "native executable"}</Tag>}
                            </>
                          }
                          description={cli
                            ? "Runs your sessions and background helpers. A JavaScript CLI runs through the Node executable below."
                            : "Optional. Only needed when the CLI is a JavaScript file."}
                        >
                          <p className="text-muted-foreground text-xs break-all">
                            Using <span className="text-foreground font-mono">{cli ? pathsInfo.activeCliPath : pathsInfo.activeNodePath}</span>
                          </p>
                          <div className="flex gap-2">
                            <Field className="flex-1 font-mono" value={value}
                              placeholder={cli ? "Path to sheyna-cli.js or sheyna.exe" : "Path to node.exe"}
                              aria-label={cli ? "CLI script or executable path" : "Node executable path"}
                              onChange={(e) => { setValue(e.target.value); setPathsNotice(null); }}
                              onEnter={() => { if (!pathsBusyAny && value.trim()) void saveExecutablePath(kind); }} />
                            <Button variant="outline" size="sm" disabled={pathsBusyAny} onClick={() => void pickExecutable(kind)}>Browse</Button>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Button size="sm" disabled={pathsBusyAny || value.trim().length === 0} onClick={() => void saveExecutablePath(kind)}>
                              {pathsBusy === kind ? "Saving…" : cli ? "Save CLI path" : "Save Node path"}
                            </Button>
                            <Button variant="ghost" size="sm" disabled={pathsBusyAny || saved === null} onClick={() => void resetExecutablePath(kind)}>
                              Reset to default
                            </Button>
                          </div>
                          {cli && (
                            <p className="text-muted-foreground text-xs break-all">
                              {pathsInfo.bundledCliPath ? <>Bundled CLI: <span className="font-mono">{pathsInfo.bundledCliPath}</span></> : "No bundled CLI found; the development build is used."}
                            </p>
                          )}
                          {override !== null && (
                            <p className="text-warn text-xs break-all">
                              <code>{cli ? "SHEYNA_CLI" : "SHEYNA_NODE"}</code> is set to <span className="font-mono">{override}</span>, so the saved path is not used until it is unset.
                            </p>
                          )}
                          {cli && pathsInfo.cliError && <p className="text-warn text-xs break-all">CLI status fallback: {pathsInfo.cliError}</p>}
                        </Row>
                      </Group>
                    );
                  })}

                  <Group title="Installation">
                    <dl className="flex flex-col gap-2 px-4 py-3 text-xs">
                      {[["App executable", pathsInfo.appExe], ["App folder", pathsInfo.appDir], ["Config file", pathsInfo.configFile], ["History file", pathsInfo.historyFile]].map(([label, value]) => (
                        <div key={label} className="flex flex-wrap gap-x-3">
                          <dt className="text-muted-foreground w-28 shrink-0">{label}</dt>
                          <dd className="min-w-48 flex-1 font-mono break-all">{value ?? "(unknown)"}</dd>
                        </div>
                      ))}
                    </dl>
                  </Group>
                  <p className="text-muted-foreground px-1 text-xs">
                    App files and your data folder are kept separate, so updating or reinstalling does not move your profiles or sessions.
                    The MSI and NSIS installers let you choose where the app is installed.
                  </p>
                </>
              )}
              <Notice notice={pathsNotice} />
            </Page>
          )}

          {tab === "remote" && (
            <Page title="Remote" description="Use sheyna from the Android app or a browser over Tailscale.">
              <Group
                title="Tailscale remote access"
                action={
                  <Button variant="ghost" size="icon" className="size-7" title="Refresh status" aria-label="Refresh remote status" disabled={remoteLoading} onClick={() => void loadRemote()}>
                    <RefreshCw className={cn("size-3.5", remoteLoading && "animate-spin")} />
                  </Button>
                }
              >
                <Row
                  icon={<Smartphone className="size-5 shrink-0" />}
                  title={remoteStatus?.enabled ? "Remote access is on" : "Remote access is off"}
                  description={
                    remoteStatus?.tailscale
                      ? !remoteStatus.tailscale.installed
                        ? "Tailscale CLI was not found on this computer."
                        : `Tailscale: ${remoteStatus.tailscale.backendState}${remoteStatus.tailscale.dnsName ? " · " + remoteStatus.tailscale.dnsName.replace(/\.$/, "") : ""}`
                      : remoteLoading
                        ? "Checking status…"
                        : "Status not loaded."
                  }
                  control={
                    <Button
                      variant={remoteStatus?.enabled ? "outline" : "default"}
                      size="sm"
                      disabled={remoteBusy !== null || remoteLoading}
                      onClick={() => {
                        if (remoteStatus?.enabled) void disableRemote();
                        else void enableRemote();
                      }}
                    >
                      {remoteBusy === "on" ? "Starting…" : remoteBusy === "off" ? "Stopping…" : remoteStatus?.enabled ? "Turn off" : "Turn on"}
                    </Button>
                  }
                >
                  {remoteStatus?.error !== undefined && <p className="text-destructive text-xs break-words">{remoteStatus.error}</p>}
                  {remoteStatus?.tailscale?.error !== undefined && (
                    <p className="text-destructive text-xs break-words">{remoteStatus.tailscale.error}</p>
                  )}
                </Row>
              </Group>

              {remoteStatus?.enabled && (
                <>
                  <Group title="Address">
                    {remoteStatus.url && (
                      <Row
                        title="sheyna remote URL"
                        description={`${remoteStatus.url} — Android and desktop browsers get the right interface automatically.`}
                        control={
                          <Button variant="outline" size="sm" onClick={() => void copyRemote(remoteStatus.url ?? "", "url")}>
                            {remoteCopied === "url" ? "Copied" : "Copy"}
                          </Button>
                        }
                      />
                    )}
                  </Group>

                  <Group
                    title="Pair a device"
                    action={
                      <Button size="sm" disabled={remoteBusy !== null} onClick={() => void pairRemote()}>
                        {remoteBusy === "pair" ? "Generating…" : "New code"}
                      </Button>
                    }
                  >
                    {remotePairing ? (
                      <>
                        <Row
                          title={`Pairing code: ${remotePairing.code}`}
                          description={`Expires ${new Date(remotePairing.expiresAt).toLocaleString()}`}
                          control={
                            remotePairing.pairingUrl ? (
                              <Button variant="outline" size="sm" onClick={() => void copyRemote(remotePairing.pairingUrl ?? "", "link")}>
                                {remoteCopied === "link" ? "Copied" : "Copy link"}
                              </Button>
                            ) : undefined
                          }
                        />
                        {remotePairing.qr && (
                          <div className="flex justify-center px-1 pt-2">
                            <pre className="remote-qr" aria-label="Pairing QR code">{remotePairing.qr}</pre>
                          </div>
                        )}
                        {remotePairing.pairingUrl && (
                          <p className="text-muted-foreground px-1 font-mono text-xs break-all">{remotePairing.pairingUrl}</p>
                        )}
                        <p className="text-muted-foreground px-1 text-xs">
                          Scan this QR in the Android app to pair in one step, or open the URL on any device and enter this code once. Each device gets the right interface automatically.
                        </p>
                      </>
                    ) : (
                      <Empty>Create a one-time code to pair the Android app or a browser.</Empty>
                    )}
                  </Group>

                  <Group
                    title="Paired devices"
                    action={
                      remoteStatus.devices.length > 0 ? (
                        <Button variant="ghost" size="xs" disabled={remoteBusy !== null} onClick={() => void revokeRemote("all")}>
                          Revoke all
                        </Button>
                      ) : undefined
                    }
                  >
                    {remoteStatus.devices.length === 0 ? (
                      <Empty>No paired devices yet.</Empty>
                    ) : (
                      remoteStatus.devices.map((device) => (
                        <Row
                          key={device.id}
                          title={device.name}
                          description={`${device.id} · paired ${new Date(device.createdAt).toLocaleString()}${device.lastSeenAt ? ` · last seen ${new Date(device.lastSeenAt).toLocaleString()}` : ""}`}
                          control={
                            <Button variant="outline" size="sm" disabled={remoteBusy !== null} onClick={() => void revokeRemote(device.id)}>
                              Revoke
                            </Button>
                          }
                        />
                      ))
                    )}
                  </Group>
                </>
              )}
              <Notice notice={remoteNotice} />
              <p className="text-muted-foreground px-1 text-xs">
                Requires Tailscale on this PC and the phone, signed into the same tailnet. The mobile and desktop web clients are served by the background daemon on a loopback port and exposed only on your tailnet.
              </p>
            </Page>
          )}

          {tab === "transfer" && (
            <Page title="Import and export" description="Back up your data or move it to another device.">
              <Group title="Export">
                <Row
                  title="Provider profiles"
                  description="Contains your API keys, so keep the file private."
                  control={
                    <>
                      <Button variant="ghost" size="sm" disabled={transferBusy} aria-label="Copy provider profiles as JSON" onClick={() => void handleCopyExport()}>
                        {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                        {copied ? "Copied" : "Copy"}
                      </Button>
                      <Button variant="outline" size="sm" disabled={transferBusy} aria-label="Download provider profiles" onClick={() => void handleDownloadExport()}>
                        <Download className="size-3.5" />
                        Download
                      </Button>
                    </>
                  }
                />
                <Row
                  title="Sessions"
                  description="All workspaces, with transcripts, titles and settled state. No API keys."
                  control={
                    <>
                      <Button variant="ghost" size="sm" disabled={sessionExportBusy} aria-label="Copy sessions as JSON" onClick={() => void handleCopySessionsExport()}>
                        {sessionsCopied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                        {sessionsCopied ? "Copied" : "Copy"}
                      </Button>
                      <Button variant="outline" size="sm" disabled={sessionExportBusy} aria-label="Download sessions" onClick={() => void handleDownloadSessionsExport()}>
                        <Download className="size-3.5" />
                        {sessionExportBusy ? "Exporting…" : "Download"}
                      </Button>
                    </>
                  }
                />
              </Group>
              <Notice notice={sessionExportNotice} />

              <Group title="Import">
                <Row
                  title="Provider profiles"
                  description="Choose an exported JSON file or paste its contents."
                  control={
                    <>
                      <input ref={fileInputRef} type="file" accept=".json,application/json" className="hidden" onChange={(e) => void handleImportFile(e)} />
                      <Button variant="outline" size="sm" onClick={() => fileInputRef.current?.click()}>
                        <Upload className="size-3.5" />
                        Choose file
                      </Button>
                    </>
                  }
                >
                  <Textarea aria-label="Provider profiles JSON" rows={7} className="max-h-64 font-mono text-xs md:text-xs" value={importText}
                    onChange={(e) => { setImportText(e.target.value); setTransferNotice(null); }}
                    placeholder={'{ "version": 1, "providers": { … } }'} />
                  {parsedPreview && (
                    <p className={cn("text-xs", "error" in parsedPreview ? "text-destructive" : "text-muted-foreground")}>
                      {"error" in parsedPreview ? parsedPreview.error : `${parsedPreview.count} provider ${parsedPreview.count === 1 ? "profile" : "profiles"} detected`}
                    </p>
                  )}
                </Row>
                <ToggleRow label="Overwrite existing profiles" description="Replace saved profiles that have the same name."
                  checked={overwriteImport} onChange={setOverwriteImport} />
              </Group>
              <div className="flex justify-end">
                <Button size="sm" disabled={transferBusy || !importText.trim() || Boolean(parsedPreview && "error" in parsedPreview)} onClick={() => void handleImportSubmit()}>
                  Import providers
                </Button>
              </div>
              <Notice notice={transferNotice} />
            </Page>
          )}

          {tab === "update" && (
            <Page title="Updates" description="The CLI and desktop app update together.">
              <Group>
                <Row
                  icon={<img src="/sheyna.png" alt="" className="size-8 shrink-0 select-none" draggable={false} />}
                  title={`sheyna ${updateInfo?.currentVersion ?? ""}`}
                  description={versionLine}
                  control={
                    <Button variant="outline" size="sm" disabled={updateChecking || updateInstalling || updateSourceBusy} onClick={() => void checkForUpdates(true)}>
                      <RefreshCw className={cn("size-3.5", updateChecking && "animate-spin")} />
                      Check for updates
                    </Button>
                  }
                >
                  {updateInfo?.error !== undefined && <p className="text-destructive text-xs break-words">{updateInfo.error}</p>}
                </Row>
                {updateInfo?.updateAvailable && (
                  <Row
                    title={`Version ${updateInfo.latestVersion}`}
                    description={[
                      updateInfo.publishedAt ? `Published ${new Date(updateInfo.publishedAt).toLocaleString()}` : "",
                      updateInfo.installers?.length ? `Installers: ${updateInfo.installers.map((name) => name.toUpperCase()).join(", ")}` : "",
                    ].filter(Boolean).join(" · ")}
                    control={
                      <Button size="sm" disabled={updateInstalling || updateChecking} onClick={() => void installUpdate()}>
                        <Download className="size-3.5" />
                        {updateInstalling ? "Installing…" : "Install and restart"}
                      </Button>
                    }
                  >
                    {updateInfo.notes !== null && (
                      <pre className="bg-muted/40 max-h-56 overflow-auto rounded-md p-3 font-sans text-xs whitespace-pre-wrap">{updateInfo.notes}</pre>
                    )}
                  </Row>
                )}
              </Group>
              <Notice notice={updateNotice} />

              <Group>
                <Row
                  title="Update source"
                  description={<>URL of the update manifest (latest.json). <code>SHEYNA_UPDATE_URL</code> overrides it.{updateInfo?.sourceOrigin === "env" ? " The variable is in use now." : ""}</>}
                >
                  <div className="flex gap-2">
                    <Field className="flex-1 font-mono" aria-label="Update manifest URL" placeholder="https://example.com/sheyna/latest.json" value={updateSource}
                      onChange={(e) => setUpdateSource(e.target.value)}
                      onEnter={() => { if (!updateSourceBusy && !updateInstalling) void saveUpdateSource(); }} />
                    <Button variant="outline" size="sm" disabled={updateSourceBusy || updateInstalling} onClick={() => void saveUpdateSource()}>
                      {updateSourceBusy ? "Saving…" : "Save source"}
                    </Button>
                  </div>
                </Row>
              </Group>
            </Page>
          )}
        </div>
      </div>

      <AddProvider open={adding} close={() => { setAdding(false); void loadProviderProfiles(); }} request={request} />
    </div>
  );
}
