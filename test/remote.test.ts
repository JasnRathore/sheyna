import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { getConfigPaths } from "../src/config.js";
import { readDaemonInfo, type DaemonInfo } from "../src/daemon.js";
import { renderQr, runRemoteCommand } from "../src/remote/cli.js";
import {
  addRemoteDevice,
  loadRemoteState,
  PairingStore,
  parseCookies,
  parseRemoteState,
  remoteCookieHeader,
  revokeDevices,
  verifyDeviceToken,
} from "../src/remote/state.js";
import { TailscaleCli, type TailscaleRunResult } from "../src/remote/tailscale.js";

const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("remote state and pairing", () => {
  it("stores devices hashed, verifies tokens and revokes by id prefix or all", () => {
    const base = parseRemoteState(null);
    const added = addRemoteDevice(base, "Android");
    assert.notEqual(added.token, added.device.tokenHash);
    assert.equal(added.device.tokenHash.length, 64);
    assert.equal(verifyDeviceToken(added.state, added.token)?.id, added.device.id);
    assert.equal(verifyDeviceToken(added.state, "wrong"), null);
    const revoked = revokeDevices(added.state, added.device.id.slice(0, 8));
    assert.equal(revoked.removed, 1);
    assert.equal(revoked.state.devices.length, 0);
    const two = addRemoteDevice(addRemoteDevice(base, "One").state, "Two").state;
    const all = revokeDevices(two, "all");
    assert.equal(all.removed, 2);
    assert.equal(all.state.devices.length, 0);
  });

  it("issues single-use expiring pairing codes and rate-limits bad guesses", () => {
    let now = 1_000_000;
    const store = new PairingStore(() => now);
    const issued = store.issue(1000);
    assert.match(issued.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    assert.equal(store.consume("AAAA-AAAA"), false);
    assert.equal(store.consume(issued.code.toLowerCase().replace("-", "")), true);
    assert.equal(store.consume(issued.code), false, "code is single use");
    const expired = store.issue(100);
    now += 200;
    assert.equal(store.consume(expired.code), false, "expired code is rejected");
    const fresh = store.issue(60_000);
    for (let i = 0; i < 10; i++) assert.equal(store.consume("ZZZZ-ZZZZ"), false);
    assert.equal(store.consume(fresh.code), false, "rate limited after repeated failures");
  });

  it("parses cookies and builds a strict secure cookie", () => {
    assert.deepEqual(parseCookies("a=1; sheyna_remote=abc%2Fdef; b=x=y"), { a: "1", sheyna_remote: "abc/def", b: "x=y" });
    const header = remoteCookieHeader("tok");
    assert.match(header, /HttpOnly/);
    assert.match(header, /Secure/);
    assert.match(header, /SameSite=Strict/);
    assert.match(header, /Path=\//);
  });

  it("ignores malformed remote.json values", () => {
    const parsed = parseRemoteState({ enabled: true, port: -1, httpsPort: 99999, devices: [{ id: "x" }] });
    assert.equal(parsed.enabled, true);
    assert.equal(parsed.port, 43110);
    assert.equal(parsed.httpsPort, 443);
    assert.deepEqual(parsed.devices, []);
  });

  it("renders terminal QR codes for pairing links", async () => {
    const qr = await renderQr("https://pc.tail.ts.net/?pair=ABCD-EFGH");
    assert.ok(qr !== null);
    assert.match(qr, /[▄▀█ ]/);
    assert.ok(qr.split("\n").length > 8);
  });
});

describe("tailscale wrapper", () => {
  const fakeRunner = (calls: string[][], responses: TailscaleRunResult[]) => async (args: string[]) => {
    calls.push(args);
    return responses.shift() ?? { code: 0, stdout: "", stderr: "" };
  };

  it("parses status and manages only the Serve HTTPS handler", async () => {
    const calls: string[][] = [];
    const runner = async (args: string[]): Promise<TailscaleRunResult> => {
      calls.push(args);
      if (args[0] === "status") {
        return {
          code: 0,
          stdout: JSON.stringify({ BackendState: "Running", Self: { DNSName: "pc.tail.ts.net.", TailscaleIPs: ["100.1.2.3"] } }),
          stderr: "",
        };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const cli = new TailscaleCli({ env: { TAILSCALE_BIN: "tailscale" }, runner });
    const status = await cli.status();
    assert.equal(status.backendState, "Running");
    assert.equal(status.dnsName, "pc.tail.ts.net.");
    assert.equal(cli.url(443, status), "https://pc.tail.ts.net");
    await cli.enableServe(43110, 443);
    assert.ok(calls.some((args) => JSON.stringify(args) === JSON.stringify(["serve", "--bg", "--https=443", "--yes", "http://127.0.0.1:43110"])));
    await cli.disableServe(443);
    assert.ok(calls.some((args) => JSON.stringify(args) === JSON.stringify(["serve", "--https=443", "off"])));
    assert.ok(!calls.flat().includes("reset"), "never resets the user's other Serve config");
  });

  it("refuses to enable Serve when Tailscale is not running", async () => {
    const calls: string[][] = [];
    const runner = fakeRunner(calls, [{ code: 0, stdout: JSON.stringify({ BackendState: "NeedsLogin" }), stderr: "" }]);
    const cli = new TailscaleCli({ env: { TAILSCALE_BIN: "tailscale" }, runner });
    await assert.rejects(cli.enableServe(43110, 443), /sign-in/i);
    assert.equal(calls.length, 1);
  });
});

describe("daemon remote access over loopback", () => {
  it("serves the PWA, pairs a device once and gates remote API calls", async () => {
    const home = await fsp.mkdtemp(path.join(os.tmpdir(), "sheyna-remote-home-"));
    const env: NodeJS.ProcessEnv = {
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(SHEYNA_|SARVAM_|OPENAI_|ANTHROPIC_|CLAUDE_)/i.test(k))),
      SHEYNA_HOME: home,
      SHEYNA_TEST: "1",
      NODE_ENV: "test",
      SHEYNA_NOTIFY: "off",
      SHEYNA_DAEMON_IDLE_MS: "200",
    };
    const calls: string[][] = [];
    const runner = async (args: string[]): Promise<TailscaleRunResult> => {
      calls.push(args);
      if (args[0] === "status") {
        return { code: 0, stdout: JSON.stringify({ BackendState: "Running", Self: { DNSName: "pc.tail.ts.net.", TailscaleIPs: [] } }), stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    let info: DaemonInfo | null = null;
    try {
      const code = await runRemoteCommand({ action: "on", env, entry: cliPath, runner, httpsPort: 8443 });
      assert.equal(code, 0);
      info = await readDaemonInfo(env);
      assert.ok(info !== null, "daemon started");
      const state = await loadRemoteState(getConfigPaths(env));
      assert.equal(state.enabled, true);
      assert.equal(state.httpsPort, 8443);
      const port = state.port;
      assert.ok(calls.some((args) => args[0] === "serve" && args.includes("--https=8443") && args.includes("http://127.0.0.1:" + port)));

      // One URL serves the right interface per device: mobile UA gets the mobile PWA.
      const html = await fetch(`http://127.0.0.1:${port}/`, {
        headers: { "user-agent": "Mozilla/5.0 (Linux; Android 15; SM-A356E) AppleWebKit/537.36 Mobile Safari/537.36" },
      });
      assert.equal(html.status, 200);
      assert.match(html.headers.get("content-type") ?? "", /text\/html/);
      assert.match(html.headers.get("content-security-policy") ?? "", /default-src 'self'/);
      const htmlText = await html.text();
      assert.match(htmlText, /Pair with sheyna/);
      assert.match(htmlText, /id="pair-scan-btn"/);

      // Desktop UA on the same URL gets the full desktop web UI.
      const rootDesktop = await fetch(`http://127.0.0.1:${port}/`, {
        headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36" },
      });
      assert.equal(rootDesktop.status, 200);
      assert.match(await rootDesktop.text(), /<div id="root"><\/div>/);

      // Remote API rejects requests without a paired cookie.
      const unauth = await fetch(`http://127.0.0.1:${port}/v1/sessions`);
      assert.equal(unauth.status, 401);
      const sessionBefore = (await (await fetch(`http://127.0.0.1:${port}/remote/session`)).json()) as { paired: boolean };
      assert.equal(sessionBefore.paired, false);

      // Pair using the code created for `remote on`.
      const stateFile = JSON.parse(await fsp.readFile(path.join(home, "remote.json"), "utf8")) as { devices: unknown[] };
      assert.equal(stateFile.devices.length, 0);
      // A fresh pairing code is needed by the user; create one through the CLI and read it via daemon control.
      const enable = await fetch(`http://127.0.0.1:${info.port}/v1/remote/pair`, {
        method: "POST",
        headers: { authorization: "Bearer " + info.token, "content-type": "application/json" },
        body: "{}",
      });
      const issued = (await enable.json()) as { code: string };
      const pair = await fetch(`http://127.0.0.1:${port}/remote/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: issued.code, name: "Test phone" }),
      });
      assert.equal(pair.status, 200);
      const cookie = pair.headers.get("set-cookie") ?? "";
      assert.match(cookie, /HttpOnly/);
      assert.match(cookie, /Secure/);
      const token = `${cookie.split(";")[0] ?? ""}`;
      const paired = (await (await fetch(`http://127.0.0.1:${port}/remote/session`, { headers: { cookie: token } })).json()) as { paired: boolean; device: { name: string } };
      assert.equal(paired.paired, true);
      assert.equal(paired.device.name, "Test phone");

      // The same code cannot be reused.
      const again = await fetch(`http://127.0.0.1:${port}/remote/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: issued.code }),
      });
      assert.equal(again.status, 401);

      // Paired cookie reaches the API; remote control routes stay local-only.
      const sessions = await fetch(`http://127.0.0.1:${port}/v1/sessions`, { headers: { cookie: token } });
      assert.equal(sessions.status, 200);
      const remoteControl = await fetch(`http://127.0.0.1:${port}/v1/remote/status`, { headers: { cookie: token } });
      assert.equal(remoteControl.status, 404);

      // Full desktop web client is served under /desktop/.
      const desktopHtml = await fetch(`http://127.0.0.1:${port}/desktop/`);
      assert.equal(desktopHtml.status, 200);
      assert.match(desktopHtml.headers.get("content-type") ?? "", /text\/html/);
      assert.match(await desktopHtml.text(), /<div id="root"><\/div>/);

      // Host filesystem browser and upload endpoint work for paired devices.
      const fsList = await fetch(`http://127.0.0.1:${port}/v1/fs/list`, { headers: { cookie: token } });
      assert.equal(fsList.status, 200);
      const listed = (await fsList.json()) as { path: string; dirs: unknown[]; files: unknown[] };
      assert.ok(typeof listed.path === "string" && listed.path.length > 0);
      assert.ok(Array.isArray(listed.dirs) && Array.isArray(listed.files));
      const upload = await fetch(`http://127.0.0.1:${port}/v1/fs/upload`, {
        method: "POST",
        headers: { cookie: token, "content-type": "application/json" },
        body: JSON.stringify({ name: "note.txt", data: Buffer.from("hello").toString("base64") }),
      });
      assert.equal(upload.status, 200);
      const uploaded = (await upload.json()) as { path: string; name: string };
      assert.equal(uploaded.name, "note.txt");
      assert.equal(await fsp.readFile(uploaded.path, "utf8"), "hello");
      await fsp.rm(path.dirname(uploaded.path), { recursive: true, force: true });

      // Revoke removes device access.
      const revoke = await fetch(`http://127.0.0.1:${info.port}/v1/remote/revoke`, {
        method: "POST",
        headers: { authorization: "Bearer " + info.token, "content-type": "application/json" },
        body: JSON.stringify({ id: "all" }),
      });
      assert.equal(revoke.status, 200);
      const afterRevoke = await fetch(`http://127.0.0.1:${port}/v1/sessions`, { headers: { cookie: token } });
      assert.equal(afterRevoke.status, 401);

      const off = await runRemoteCommand({ action: "off", env, entry: cliPath, runner });
      assert.equal(off, 0);
      assert.ok(calls.some((args) => args[0] === "serve" && args.includes("--https=8443") && args.includes("off")));
      const disabled = await loadRemoteState(getConfigPaths(env));
      assert.equal(disabled.enabled, false);
    } finally {
      const live = info ?? (await readDaemonInfo(env));
      if (live !== null) {
        try {
          process.kill(live.pid);
        } catch {
          /* already gone */
        }
      }
      await delay(150);
      await fsp.rm(home, { recursive: true, force: true }).catch(() => {});
    }
  });
});
