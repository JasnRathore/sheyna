/**
 * Thin wrapper around the Tailscale CLI. Only reads status and manages the
 * single Serve HTTPS handler we create; it never logs in or resets Serve config.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { remoteUrl } from "./state.js";

export interface TailscaleStatus {
  installed: boolean;
  backendState: string;
  dnsName: string | null;
  ips: string[];
  error?: string;
}

export interface TailscaleRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type TailscaleRunner = (args: string[], timeoutMs?: number) => Promise<TailscaleRunResult>;

export interface TailscaleOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  runner?: TailscaleRunner;
  now?: () => number;
}

export function findTailscaleBinary(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  const override = env.TAILSCALE_BIN?.trim();
  if (override !== undefined && override.length > 0) return override;
  const exe = platform === "win32" ? "tailscale.exe" : "tailscale";
  const known =
    platform === "win32"
      ? ["C:\\Program Files\\Tailscale\\tailscale.exe", "C:\\Program Files (x86)\\Tailscale\\tailscale.exe"]
      : platform === "darwin"
        ? ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale"]
        : ["/usr/bin/tailscale", "/usr/local/bin/tailscale", "/usr/sbin/tailscale"];
  for (const candidate of known) if (existsSync(candidate)) return candidate;
  const pathDirs = (env.PATH ?? env.Path ?? "").split(platform === "win32" ? ";" : ":").filter((d) => d.length > 0);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, exe);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function defaultTailscaleRunner(binary: string, platform: NodeJS.Platform = process.platform): TailscaleRunner {
  return (args, timeoutMs = 15_000) =>
    new Promise((resolve) => {
      let child;
      try {
        child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      } catch (err) {
        resolve({ code: null, stdout: "", stderr: err instanceof Error ? err.message : String(err) });
        return;
      }
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer | string) => {
        stdout += String(chunk);
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        stderr += String(chunk);
      });
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* already gone */
        }
        resolve({ code: null, stdout, stderr: stderr || "tailscale timed out" });
      }, timeoutMs);
      timer.unref?.();
      child.on("error", (err) => {
        clearTimeout(timer);
        resolve({ code: null, stdout, stderr: err.message });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
      void platform;
    });
}

export function parseTailscaleStatus(raw: unknown): TailscaleStatus {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { installed: true, backendState: "Unknown", dnsName: null, ips: [] };
  }
  const o = raw as Record<string, unknown>;
  const backendState = typeof o["BackendState"] === "string" ? o["BackendState"] : "Unknown";
  const self = o["Self"] !== null && typeof o["Self"] === "object" && !Array.isArray(o["Self"]) ? (o["Self"] as Record<string, unknown>) : {};
  const dnsName = typeof self["DNSName"] === "string" && self["DNSName"].length > 0 ? self["DNSName"] : null;
  const ips = Array.isArray(self["TailscaleIPs"]) ? self["TailscaleIPs"].filter((v): v is string => typeof v === "string") : [];
  return { installed: true, backendState, dnsName, ips };
}

export class TailscaleCli {
  readonly binary: string | null;
  private readonly runner: TailscaleRunner | null;

  constructor(options: TailscaleOptions = {}) {
    const env = options.env ?? process.env;
    const platform = options.platform ?? process.platform;
    this.binary = options.runner !== undefined ? (env.TAILSCALE_BIN?.trim() || "tailscale") : findTailscaleBinary(env, platform);
    this.runner =
      options.runner ?? (this.binary !== null ? defaultTailscaleRunner(this.binary, platform) : null);
  }

  get installed(): boolean {
    return this.runner !== null;
  }

  async status(): Promise<TailscaleStatus> {
    if (this.runner === null) return { installed: false, backendState: "Missing", dnsName: null, ips: [], error: "Tailscale CLI was not found." };
    const res = await this.runner(["status", "--json"]);
    if (res.code !== 0) {
      return {
        installed: true,
        backendState: "Unknown",
        dnsName: null,
        ips: [],
        error: (res.stderr || res.stdout || "Could not read Tailscale status.").trim(),
      };
    }
    try {
      return parseTailscaleStatus(JSON.parse(res.stdout) as unknown);
    } catch {
      return { installed: true, backendState: "Unknown", dnsName: null, ips: [], error: "Tailscale returned invalid status JSON." };
    }
  }

  async enableServe(port: number, httpsPort: number): Promise<void> {
    if (this.runner === null) throw new Error("Tailscale CLI was not found. Install Tailscale and sign in first.");
    const status = await this.status();
    if (status.backendState !== "Running") {
      throw new Error(
        status.backendState === "NeedsLogin"
          ? "Tailscale needs sign-in on this machine. Open Tailscale and sign in, then run `sheyna remote on` again."
          : `Tailscale is not running (state: ${status.backendState}). Start Tailscale, join your tailnet, then try again.`,
      );
    }
    const res = await this.runner(["serve", "--bg", `--https=${httpsPort}`, "--yes", `http://127.0.0.1:${port}`]);
    if (res.code !== 0) {
      const detail = (res.stderr || res.stdout).trim();
      const hint = /https|cert|not enabled|permission/i.test(detail)
        ? " Enable HTTPS certificates in the Tailscale admin console (DNS > HTTPS Certificates) if this persists."
        : "";
      throw new Error(`Tailscale Serve could not expose the app: ${detail || "command failed"}.${hint}`);
    }
  }

  async disableServe(httpsPort: number): Promise<void> {
    if (this.runner === null) return;
    const status = await this.status();
    if (status.backendState !== "Running") return;
    await this.runner(["serve", `--https=${httpsPort}`, "off"]);
  }

  url(httpsPort: number, status?: TailscaleStatus): string | null {
    const dnsName = status?.dnsName ?? null;
    return dnsName !== null ? remoteUrl(dnsName, httpsPort) : null;
  }
}
