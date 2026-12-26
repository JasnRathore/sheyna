/** CLI commands for `sheyna remote`: Tailscale Serve plus daemon remote control. */
import { getConfigPaths } from "../config.js";
import {
  daemonRemoteDevices,
  daemonRemoteDisable,
  daemonRemoteEnable,
  daemonRemotePair,
  daemonRemoteRevoke,
  daemonRemoteStatus,
  ensureDaemon,
  liveDaemon,
  type DaemonRemoteStatus,
} from "../daemon.js";
import {
  loadRemoteState,
  publicDevices,
  revokeDevices,
  saveRemoteState,
  type RemoteState,
} from "./state.js";
import { TailscaleCli, type TailscaleRunner, type TailscaleStatus } from "./tailscale.js";

export interface RemoteCommandOptions {
  action: string;
  arg?: string;
  port?: number;
  httpsPort?: number;
  json?: boolean;
  name?: string;
  entry?: string;
  env?: NodeJS.ProcessEnv;
  runner?: TailscaleRunner;
}

function usage(): string {
  return [
    "Usage: sheyna remote <on|off|status|pair|devices|revoke> [options]",
    "",
    "  on                  expose the web app on your tailnet and start a pairing code",
    "  off                 stop remote access and remove the Tailscale Serve handler",
    "  status              show remote access, Tailscale and paired devices",
    "  pair                create a new one-time pairing code",
    "  devices             list paired devices",
    "  revoke <id|all>     revoke one paired device or all of them",
    "",
    "Options: --https-port <port> (default 443), --port <port>, --json",
  ].join("\n");
}

function formatDate(value: string | undefined): string {
  if (value === undefined) return "never";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toISOString().replace("T", " ").slice(0, 19) + " UTC";
}

function tailscaleSummary(status: TailscaleStatus): string {
  if (!status.installed) return "not installed";
  if (status.backendState === "Running") return `running${status.dnsName ? " (" + status.dnsName.replace(/\.$/, "") + ")" : ""}`;
  return `${status.backendState}${status.error ? " (" + status.error.split("\n")[0] + ")" : ""}`;
}

export async function renderQr(link: string): Promise<string | null> {
  try {
    const mod = (await import("qrcode-terminal")) as unknown as {
      default?: { generate: (text: string, opts: { small: boolean }, cb: (q: string) => void) => void };
      generate?: (text: string, opts: { small: boolean }, cb: (q: string) => void) => void;
    };
    const container = mod.default ?? mod;
    if (typeof container.generate !== "function") return null;
    return await new Promise<string | null>((resolve) => {
      let settled = false;
      container.generate!(link, { small: true }, (qr) => {
        settled = true;
        resolve(qr);
      });
      setTimeout(() => {
        if (!settled) resolve(null);
      }, 500);
    });
  } catch {
    return null;
  }
}

async function printPairing(
  write: (line: string) => void,
  code: string,
  expiresAt: string,
  baseUrl: string | null,
  json: boolean,
): Promise<void> {
  const link = baseUrl !== null ? `${baseUrl}/?pair=${encodeURIComponent(code)}` : null;
  if (json) return;
  write(`Pairing code: ${code}`);
  write(`Expires: ${expiresAt}`);
  if (baseUrl !== null) {
    write(`Open on Android or a desktop browser (with Tailscale connected): ${baseUrl}`);
    if (link !== null) write(`Pairing link: ${link}`);
  }
  if (link !== null) {
    const qr = await renderQr(link);
    if (qr !== null) write(qr);
  }
}

export async function runRemoteCommand(options: RemoteCommandOptions): Promise<number> {
  const env = options.env ?? process.env;
  const paths = getConfigPaths(env);
  const write = (line: string) => process.stdout.write(line + "\n");
  const writeErr = (line: string) => process.stderr.write(line + "\n");
  const json = options.json === true;
  const action = options.action.trim().toLowerCase();
  const tailscale = new TailscaleCli({ env, ...(options.runner !== undefined ? { runner: options.runner } : {}) });
  const entry = options.entry ?? process.argv[1] ?? "";

  const requireDaemon = async () => {
    const info = await ensureDaemon(env, entry);
    if (info === null) throw new Error("The background daemon is unavailable. Unset SHEYNA_NO_DAEMON and try again.");
    return info;
  };

  const staleDaemonError = (err: unknown): Error => {
    const message = err instanceof Error ? err.message : String(err);
    if (/not found|unknown/i.test(message)) {
      return new Error("The running background daemon is from an older build. Restart it (close running sessions or run `sheyna --daemon-stop-all`), then try again.");
    }
    return err instanceof Error ? err : new Error(message);
  };

  const statusFromDisk = async (): Promise<DaemonRemoteStatus> => {
    const state = await loadRemoteState(paths);
    return {
      enabled: state.enabled,
      port: state.port,
      httpsPort: state.httpsPort,
      running: false,
      devices: publicDevices(state),
    };
  };

  try {
    if (action === "on" || action === "enable" || action === "start") {
      const ts = await tailscale.status();
      if (!ts.installed) {
        throw new Error("Tailscale CLI was not found. Install Tailscale on this machine, sign in to your tailnet, then run `sheyna remote on` again.");
      }
      if (ts.backendState !== "Running") {
        const hint =
          ts.backendState === "NeedsLogin" || ts.backendState === "NoState" || ts.backendState === "Stopped"
            ? "Open Tailscale on this machine and sign in to your tailnet, then try again."
            : `${ts.error ?? "Tailscale reported " + ts.backendState}.`;
        throw new Error(`Tailscale is not connected. ${hint}`);
      }
      const persisted = await loadRemoteState(paths);
      const port = options.port ?? persisted.port;
      const httpsPort = options.httpsPort ?? persisted.httpsPort;
      const info = await requireDaemon();
      let status: DaemonRemoteStatus;
      try {
        status = await daemonRemoteEnable(info, { port, httpsPort });
      } catch (err) {
        throw staleDaemonError(err);
      }
      try {
        await tailscale.enableServe(status.port, status.httpsPort);
      } catch (err) {
        await daemonRemoteDisable(info).catch(() => {});
        throw err;
      }
      const issued = await daemonRemotePair(info);
      const url = tailscale.url(status.httpsPort, ts);
      if (json) {
        const pairingUrl = url !== null ? `${url}/?pair=${encodeURIComponent(issued.code)}` : null;
        const qr = pairingUrl !== null ? await renderQr(pairingUrl) : null;
        write(
          JSON.stringify({
            enabled: true,
            url,
            port: status.port,
            httpsPort: status.httpsPort,
            pairing: issued,
            ...(pairingUrl !== null ? { pairingUrl } : {}),
            ...(qr !== null ? { qr } : {}),
          }),
        );
        return 0;
      }
      write(`Remote access is on.${url !== null ? " " + url : ""}`);
      if (url === null) write("Tailscale did not report a MagicDNS name; run `sheyna remote status` after MagicDNS is enabled.");
      await printPairing(write, issued.code, issued.expiresAt, url, json);
      write("Keep this PC awake and Tailscale connected. Open the URL on Android (sheyna app or Chrome) or on a desktop browser; each gets the right interface automatically.");
      return 0;
    }

    if (action === "off" || action === "disable" || action === "stop") {
      const info = await liveDaemon(env);
      let state: RemoteState = await loadRemoteState(paths);
      let httpsPort = state.httpsPort;
      if (info !== null) {
        const before = await daemonRemoteStatus(info).catch(() => null);
        if (before !== null) httpsPort = before.httpsPort;
        const disabled = await daemonRemoteDisable(info).catch(() => null);
        if (disabled !== null) httpsPort = disabled.httpsPort;
        else state = await saveRemoteState(paths, { ...state, enabled: false });
      } else {
        state = await saveRemoteState(paths, { ...state, enabled: false });
      }
      await tailscale.disableServe(httpsPort).catch(() => {});
      if (json) {
        write(JSON.stringify({ enabled: false, httpsPort }));
        return 0;
      }
      write("Remote access is off.");
      return 0;
    }

    if (action === "status" || action === "") {
      const info = await liveDaemon(env);
      const status = info !== null ? await daemonRemoteStatus(info).catch(() => statusFromDisk()) : await statusFromDisk();
      const ts = await tailscale.status();
      const url = tailscale.url(status.httpsPort, ts);
      if (json) {
        write(JSON.stringify({ ...status, url, tailscale: ts }));
        return 0;
      }
      write(`Remote access: ${status.enabled ? "on" : "off"}`);
      if (url !== null) write(`URL: ${url}`);
      write(`Listener: 127.0.0.1:${status.port} (${status.running ? "running" : "stopped"})`);
      write(`Tailscale: ${tailscaleSummary(ts)}`);
      const devices = status.devices;
      write(`Paired devices: ${devices.length}${devices.length > 0 ? " (" + devices.map((d) => `${d.name} [${d.id.slice(0, 8)}]`).join(", ") + ")" : ""}`);
      if (status.error) write(`Error: ${status.error}`);
      return 0;
    }

    if (action === "pair" || action === "pairing") {
      const info = await requireDaemon();
      const status = await daemonRemoteStatus(info).catch((err) => {
        throw staleDaemonError(err);
      });
      if (!status.enabled || !status.running) throw new Error("Remote access is not enabled. Run `sheyna remote on` first.");
      const issued = await daemonRemotePair(info);
      const ts = await tailscale.status();
      const url = tailscale.url(status.httpsPort, ts);
      if (json) {
        const pairingUrl = url !== null ? `${url}/?pair=${encodeURIComponent(issued.code)}` : null;
        const qr = pairingUrl !== null ? await renderQr(pairingUrl) : null;
        write(
          JSON.stringify({
            pairing: issued,
            url,
            ...(pairingUrl !== null ? { pairingUrl } : {}),
            ...(qr !== null ? { qr } : {}),
          }),
        );
        return 0;
      }
      await printPairing(write, issued.code, issued.expiresAt, url, json);
      return 0;
    }

    if (action === "devices" || action === "list") {
      const info = await liveDaemon(env);
      let devices = publicDevices(await loadRemoteState(paths));
      if (info !== null) {
        try {
          devices = (await daemonRemoteDevices(info)).devices;
        } catch {
          /* older daemon: read the state file */
        }
      }
      if (json) {
        write(JSON.stringify({ devices }));
        return 0;
      }
      if (devices.length === 0) {
        write("No paired devices.");
        return 0;
      }
      for (const device of devices) {
        write(`${device.id}  ${device.name}  paired ${formatDate(device.createdAt)}  last seen ${formatDate(device.lastSeenAt)}`);
      }
      return 0;
    }

    if (action === "revoke") {
      const target = (options.arg ?? "").trim();
      if (target.length === 0) {
        writeErr("Usage: sheyna remote revoke <id|all>");
        return 1;
      }
      const info = await liveDaemon(env);
      let removed = 0;
      let devices: DaemonRemoteStatus["devices"];
      if (info !== null) {
        try {
          const result = await daemonRemoteRevoke(info, target);
          removed = result.removed;
          devices = result.devices;
        } catch {
          const state = await loadRemoteState(paths);
          const result = revokeDevices(state, target);
          removed = result.removed;
          await saveRemoteState(paths, result.state);
          devices = publicDevices(result.state);
        }
      } else {
        const state = await loadRemoteState(paths);
        const result = revokeDevices(state, target);
        removed = result.removed;
        await saveRemoteState(paths, result.state);
        devices = publicDevices(result.state);
      }
      if (json) {
        write(JSON.stringify({ removed, devices }));
        return 0;
      }
      write(`Revoked ${removed} device${removed === 1 ? "" : "s"}. ${devices.length} remaining.`);
      return 0;
    }

    writeErr(usage());
    return 1;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (json) write(JSON.stringify({ error: message }));
    else writeErr(`sheyna remote: ${message}`);
    return 1;
  }
}
