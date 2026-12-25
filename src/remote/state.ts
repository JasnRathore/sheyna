/**
 * Persistent state for remote (Tailscale) access: the loopback listener port,
 * Tailscale Serve HTTPS port and paired devices. Pairing tokens are stored as
 * SHA-256 hashes; raw tokens exist only in the browser cookie.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { promises as fsp } from "node:fs";
import path from "node:path";
import type { ConfigPaths } from "../config.js";

export const REMOTE_PROTOCOL = 1;
export const DEFAULT_REMOTE_PORT = 43110;
export const DEFAULT_REMOTE_HTTPS_PORT = 443;
export const REMOTE_COOKIE = "sheyna_remote";
export const PAIRING_CODE_TTL_MS = 10 * 60 * 1000;

export interface RemoteDevice {
  id: string;
  name: string;
  tokenHash: string;
  createdAt: string;
  lastSeenAt?: string;
}

export interface RemoteState {
  protocol: number;
  enabled: boolean;
  port: number;
  httpsPort: number;
  devices: RemoteDevice[];
  updatedAt: string;
}

export function remotePaths(paths: ConfigPaths): { file: string } {
  return { file: path.join(paths.home, "remote.json") };
}

export function defaultRemoteState(): RemoteState {
  return {
    protocol: REMOTE_PROTOCOL,
    enabled: false,
    port: DEFAULT_REMOTE_PORT,
    httpsPort: DEFAULT_REMOTE_HTTPS_PORT,
    devices: [],
    updatedAt: new Date().toISOString(),
  };
}

function parseDevice(raw: unknown): RemoteDevice | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const id = typeof o["id"] === "string" && o["id"].length > 0 ? o["id"] : null;
  const name = typeof o["name"] === "string" && o["name"].trim().length > 0 ? o["name"].trim() : null;
  const tokenHash = typeof o["tokenHash"] === "string" && /^[a-f0-9]{64}$/.test(o["tokenHash"]) ? o["tokenHash"] : null;
  const createdAt = typeof o["createdAt"] === "string" && o["createdAt"].length > 0 ? o["createdAt"] : null;
  if (id === null || name === null || tokenHash === null || createdAt === null) return null;
  const lastSeenAt = typeof o["lastSeenAt"] === "string" && o["lastSeenAt"].length > 0 ? o["lastSeenAt"] : undefined;
  return { id, name, tokenHash, createdAt, ...(lastSeenAt !== undefined ? { lastSeenAt } : {}) };
}

export function parseRemoteState(raw: unknown): RemoteState {
  const base = defaultRemoteState();
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return base;
  const o = raw as Record<string, unknown>;
  const port = typeof o["port"] === "number" && Number.isInteger(o["port"]) && o["port"] > 0 && o["port"] < 65536 ? o["port"] : base.port;
  const httpsPort =
    typeof o["httpsPort"] === "number" && Number.isInteger(o["httpsPort"]) && o["httpsPort"] > 0 && o["httpsPort"] < 65536
      ? o["httpsPort"]
      : base.httpsPort;
  const devices = Array.isArray(o["devices"]) ? o["devices"].map(parseDevice).filter((d): d is RemoteDevice => d !== null) : [];
  return {
    protocol: REMOTE_PROTOCOL,
    enabled: o["enabled"] === true,
    port,
    httpsPort,
    devices,
    updatedAt: typeof o["updatedAt"] === "string" ? o["updatedAt"] : base.updatedAt,
  };
}

export async function loadRemoteState(paths: ConfigPaths): Promise<RemoteState> {
  try {
    const raw = await fsp.readFile(remotePaths(paths).file, "utf8");
    return parseRemoteState(JSON.parse(raw));
  } catch {
    return defaultRemoteState();
  }
}

export async function saveRemoteState(paths: ConfigPaths, state: RemoteState): Promise<RemoteState> {
  const next: RemoteState = { ...state, protocol: REMOTE_PROTOCOL, updatedAt: new Date().toISOString() };
  const file = remotePaths(paths).file;
  const tmp = file + "." + process.pid + ".tmp";
  await fsp.mkdir(paths.home, { recursive: true, mode: 0o700 });
  await fsp.writeFile(tmp, JSON.stringify(next, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  await fsp.rename(tmp, file);
  try {
    await fsp.chmod(file, 0o600);
  } catch {
    /* Windows does not have POSIX modes */
  }
  return next;
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function newDeviceToken(): string {
  return randomBytes(32).toString("base64url");
}

const PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** An 8-character pairing code, grouped as XXXX-XXXX for display. */
export function newPairingCode(): string {
  const bytes = randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i++) {
    out += PAIRING_ALPHABET[bytes[i]! % PAIRING_ALPHABET.length];
    if (i === 3) out += "-";
  }
  return out;
}

export function normalizePairingCode(raw: string): string {
  const clean = raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return clean.length === 8 ? clean.slice(0, 4) + "-" + clean.slice(4) : raw.trim().toUpperCase();
}

export function sameHash(a: string, b: string): boolean {
  if (!/^[a-f0-9]{64}$/.test(a) || !/^[a-f0-9]{64}$/.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

export function verifyDeviceToken(state: RemoteState, token: string): RemoteDevice | null {
  if (token.length === 0) return null;
  const hash = hashToken(token);
  return state.devices.find((device) => sameHash(device.tokenHash, hash)) ?? null;
}

export function addRemoteDevice(
  state: RemoteState,
  name: string,
  now = new Date(),
): { state: RemoteState; device: RemoteDevice; token: string } {
  const token = newDeviceToken();
  const device: RemoteDevice = {
    id: randomUUID(),
    name: name.trim().slice(0, 64) || "Phone",
    tokenHash: hashToken(token),
    createdAt: now.toISOString(),
  };
  return {
    state: { ...state, devices: [...state.devices, device], updatedAt: now.toISOString() },
    device,
    token,
  };
}

export function publicDevices(state: RemoteState): Array<{ id: string; name: string; createdAt: string; lastSeenAt?: string }> {
  return state.devices.map((device) => ({
    id: device.id,
    name: device.name,
    createdAt: device.createdAt,
    ...(device.lastSeenAt !== undefined ? { lastSeenAt: device.lastSeenAt } : {}),
  }));
}

export function revokeDevices(state: RemoteState, idOrAll: string): { state: RemoteState; removed: number } {
  if (idOrAll.trim().toLowerCase() === "all") {
    const removed = state.devices.length;
    return { state: { ...state, devices: [], updatedAt: new Date().toISOString() }, removed };
  }
  const id = idOrAll.trim();
  const devices = state.devices.filter((device) => device.id !== id && !device.id.startsWith(id));
  const removed = state.devices.length - devices.length;
  return { state: { ...state, devices, updatedAt: new Date().toISOString() }, removed };
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (header === undefined || header.length === 0) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key.length === 0) continue;
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

export function remoteCookieHeader(token: string, maxAgeSeconds = 365 * 24 * 60 * 60): string {
  return `${REMOTE_COOKIE}=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${maxAgeSeconds}`;
}

export function remoteUrl(dnsName: string, httpsPort: number): string {
  const host = dnsName.replace(/\.$/, "");
  return `https://${host}${httpsPort === 443 ? "" : ":" + httpsPort}`;
}

/** In-memory one-time pairing code with expiry and a small failed-attempt rate limit. */
export class PairingStore {
  private active: { hash: string; expiresAt: number } | null = null;
  private failures: number[] = [];

  constructor(private readonly now: () => number = () => Date.now()) {}

  issue(ttlMs = PAIRING_CODE_TTL_MS): { code: string; expiresAt: string } {
    const code = newPairingCode();
    const expiresAt = this.now() + ttlMs;
    this.active = { hash: hashToken(normalizePairingCode(code)), expiresAt };
    this.failures = [];
    return { code, expiresAt: new Date(expiresAt).toISOString() };
  }

  get activeUntil(): string | null {
    if (this.active === null || this.active.expiresAt <= this.now()) return null;
    return new Date(this.active.expiresAt).toISOString();
  }

  clear(): void {
    this.active = null;
    this.failures = [];
  }

  /** Check and consume the code. Returns false on wrong, expired, reused or rate-limited attempts. */
  consume(raw: string): boolean {
    const now = this.now();
    this.failures = this.failures.filter((at) => now - at < 60_000);
    if (this.failures.length >= 10) return false;
    if (this.active === null || this.active.expiresAt <= now) {
      this.active = null;
      this.failures.push(now);
      return false;
    }
    const hash = hashToken(normalizePairingCode(raw));
    if (!sameHash(this.active.hash, hash)) {
      this.failures.push(now);
      return false;
    }
    this.active = null;
    return true;
  }
}
