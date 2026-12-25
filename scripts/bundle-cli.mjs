#!/usr/bin/env node
/** Build a single-file, self-contained CLI release asset (dist-release/sheyna-cli.js). */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { build } from "esbuild";
import { buildRemoteUi } from "./build-remote-ui.mjs";

const root = process.cwd();
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const version = (process.env.SHEYNA_VERSION ?? pkg.version).trim().replace(/^v/i, "");
const outfile = path.resolve(root, process.env.SHEYNA_BUNDLE_OUT ?? path.join("dist-release", "sheyna-cli.js"));
mkdirSync(path.dirname(outfile), { recursive: true });

const workerBuild = await build({
  entryPoints: [path.join(root, "src", "sandbox-worker.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  outfile: path.join(root, "dist-release", "sandbox-worker.js"),
  write: false,
  legalComments: "none",
  logLevel: "silent",
});
const sandboxWorkerSource = workerBuild.outputFiles?.[0]?.text ?? "";
if (sandboxWorkerSource.length === 0) throw new Error("Could not bundle the sandbox worker.");
const { assets: remoteAssets } = await buildRemoteUi(root);

await build({
  entryPoints: [path.join(root, "src", "cli.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  outfile,
  define: {
    __SHEYNA_VERSION__: JSON.stringify(version),
    __SHEYNA_SANDBOX_WORKER_SOURCE__: JSON.stringify(sandboxWorkerSource),
    __SHEYNA_REMOTE_ASSETS__: JSON.stringify(remoteAssets),
  },
  legalComments: "none",
  logLevel: "info",
});

const bytes = readFileSync(outfile);
const hash = createHash("sha256").update(bytes).digest("hex");
console.log(`Bundled ${outfile} (${bytes.length} bytes, sha256 ${hash})`);
