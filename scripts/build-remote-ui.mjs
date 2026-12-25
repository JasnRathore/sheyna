#!/usr/bin/env node
/** Build the mobile remote web client into dist/remote-web and inline assets for bundles. */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = process.cwd();
const webDir = path.join(root, "src", "remote", "web");

const TYPES = {
  "/index.html": "text/html; charset=utf-8",
  "/app.js": "text/javascript; charset=utf-8",
  "/app.css": "text/css; charset=utf-8",
  "/manifest.webmanifest": "application/manifest+json; charset=utf-8",
  "/sw.js": "text/javascript; charset=utf-8",
  "/icon-192.png": "image/png",
  "/icon-512.png": "image/png",
};

export async function buildRemoteUi(rootDir = root) {
  const sourceDir = path.join(rootDir, "src", "remote", "web");
  const outDir = path.join(rootDir, "dist", "remote-web");
  const jsBuild = await build({
    entryPoints: [path.join(sourceDir, "main.ts")],
    bundle: true,
    platform: "browser",
    format: "iife",
    target: "es2020",
    minify: true,
    write: false,
    legalComments: "none",
    logLevel: "silent",
  });
  const js = jsBuild.outputFiles?.[0]?.text ?? "";
  if (js.length === 0) throw new Error("Could not bundle the remote web client.");
  const cssBuild = await build({
    entryPoints: [path.join(sourceDir, "style.css")],
    bundle: true,
    minify: true,
    write: false,
    logLevel: "silent",
  });
  const css = cssBuild.outputFiles?.[0]?.text ?? "";
  if (css.length === 0) throw new Error("Could not bundle the remote web styles.");

  const files = {
    "index.html": readFileSync(path.join(sourceDir, "index.html"), "utf8"),
    "app.js": js,
    "app.css": css,
    "manifest.webmanifest": readFileSync(path.join(sourceDir, "manifest.webmanifest"), "utf8"),
    "sw.js": readFileSync(path.join(sourceDir, "sw.js"), "utf8"),
    "icon-192.png": readFileSync(path.join(sourceDir, "icon-192.png")),
    "icon-512.png": readFileSync(path.join(sourceDir, "icon-512.png")),
  };

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const manifest = { files: {} };
  const assets = {};
  for (const [name, value] of Object.entries(files)) {
    writeFileSync(path.join(outDir, name), value);
    const route = "/" + name;
    const type = TYPES[route] ?? "application/octet-stream";
    manifest.files[route] = { file: name, type };
    assets[route] = Buffer.isBuffer(value) ? { type, base64: value.toString("base64") } : { type, text: value };
  }
  // "/" serves index.html too.
  manifest.files["/"] = { file: "index.html", type: TYPES["/index.html"] };
  writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return { outDir, assets };
}

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  const { outDir } = await buildRemoteUi(root);
  console.log(`Built remote web client in ${path.relative(root, outDir)}`);
}
