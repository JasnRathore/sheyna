/**
 * Loads the mobile web client assets. Release bundles inline them through the
 * __SHEYNA_REMOTE_ASSETS__ define; source/dev builds read dist/remote-web.
 */
import { promises as fsp } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface RemoteAsset {
  body: Buffer;
  contentType: string;
}

export type RemoteAssets = Map<string, RemoteAsset>;

declare const __SHEYNA_REMOTE_ASSETS__: Record<string, { type: string; text?: string; base64?: string }> | undefined;

function contentTypeFor(file: string): string {
  const ext = path.extname(file).toLowerCase();
  switch (ext) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".webmanifest":
    case ".json":
      return "application/manifest+json; charset=utf-8";
    case ".png":
      return "image/png";
    case ".ico":
      return "image/x-icon";
    case ".svg":
      return "image/svg+xml";
    default:
      return "application/octet-stream";
  }
}

let cached: RemoteAssets | null = null;

export async function loadRemoteAssets(): Promise<RemoteAssets> {
  if (cached !== null) return cached;
  const out: RemoteAssets = new Map();
  if (typeof __SHEYNA_REMOTE_ASSETS__ !== "undefined") {
    for (const [route, asset] of Object.entries(__SHEYNA_REMOTE_ASSETS__)) {
      const body = asset.base64 !== undefined ? Buffer.from(asset.base64, "base64") : Buffer.from(asset.text ?? "", "utf8");
      out.set(route, { body, contentType: asset.type });
    }
    cached = out;
    return out;
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.join(here, "..", "remote-web"), path.join(here, "..", "..", "dist", "remote-web")];
  for (const dir of candidates) {
    try {
      const raw = await fsp.readFile(path.join(dir, "manifest.json"), "utf8");
      const parsed = JSON.parse(raw) as { files?: Record<string, { file: string; type?: string }> };
      const files = parsed.files ?? {};
      for (const [route, entry] of Object.entries(files)) {
        const body = await fsp.readFile(path.join(dir, entry.file));
        out.set(route, { body, contentType: entry.type ?? contentTypeFor(entry.file) });
      }
      if (out.size > 0) {
        cached = out;
        return out;
      }
    } catch {
      /* try next candidate */
    }
  }
  throw new Error("The mobile web client assets were not built. Run `npm run build:remote`.");
}
