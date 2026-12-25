import { promises as fsp } from "node:fs";
import path from "node:path";

/**
 * Files attached to a user message.
 *
 * Text files are inlined into the user message as `<attached_file path="...">`
 * blocks. Images are sent as `image_url` content parts with inline base64 data
 * URLs, which OpenAI-compatible providers (including Sarvam vision models)
 * accept. Other binary files have no chat-completions equivalent and are
 * skipped with a warning.
 */

/** Text documents up to this size are inlined into the user message. */
export const MAX_INLINE_TEXT_BYTES = 5 * 1024 * 1024;
/** Images up to this size are sent inline as base64 data URLs. */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
/** Largest attachment accepted at all (used for the queued-file size check). */
export const MAX_UPLOAD_BYTES = MAX_IMAGE_BYTES;

const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

const MIME_BY_EXTENSION: Record<string, string> = {
  ".txt": "text/plain",
  ".log": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".html": "text/html",
  ".htm": "text/html",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

/** Best-effort MIME type from a file's extension. */
export function mimeTypeForPath(fileName: string): string {
  return MIME_BY_EXTENSION[path.extname(fileName).toLowerCase()] ?? "application/octet-stream";
}

function textMimeType(fileName: string): string {
  const mime = mimeTypeForPath(fileName);
  return mime.startsWith("text/") || /^application\/(json|xml|yaml)$/.test(mime) ? mime : "text/plain";
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes + " B";
  const kb = bytes / 1024;
  if (kb < 1024) return trimZero((kb < 10 ? kb.toFixed(1) : String(Math.round(kb)))) + " KB";
  return trimZero((kb / 1024).toFixed(1)) + " MB";
}

function trimZero(value: string): string {
  return value.endsWith(".0") ? value.slice(0, -2) : value;
}

/** Workspace-relative display path when inside `cwd`, else the absolute path. */
export function displayAttachmentPath(cwd: string, abs: string): string {
  const rel = path.relative(cwd, abs);
  if (rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)) {
    return rel.split(path.sep).join("/");
  }
  return abs;
}

/** UTF-8 text (BOM stripped, CRLF normalised to LF), or null for binary data. */
function decodeTextFile(bytes: Buffer): string | null {
  if (bytes.subarray(0, Math.min(bytes.length, 8192)).includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true })
      .decode(bytes)
      .replace(/^\uFEFF/, "")
      .replace(/\r\n?/g, "\n");
  } catch {
    return null;
  }
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  return body.split("\n").length;
}

function escapeAttachedContent(text: string): string {
  return text.replace(/<(\/?)(attached_file)/gi, "&lt;$1$2");
}

function escapeXmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export interface PreparedAttachment {
  /** Display path: workspace-relative when inside the working directory, absolute otherwise. */
  path: string;
  fileName: string;
  mimeType: string;
  bytes: number;
  /** "text" is inlined into the user message; "image" is sent as an image content part. */
  kind: "text" | "image";
  /** Lines of text in a text attachment. */
  lines?: number;
  /** UTF-8 body of a text attachment. */
  text?: string;
  /** Base64 bytes of an image attachment. */
  dataBase64?: string;
}

export interface PreparedAttachments {
  included: PreparedAttachment[];
  images: PreparedAttachment[];
  warnings: string[];
}

export interface PrepareAttachmentsOptions {
  /** Directory relative paths are resolved against (the workspace root). */
  cwd: string;
  /** False when the active model does not accept image input. */
  imagesSupported: boolean;
  /** Model id used in warnings. */
  model?: string;
  maxTextBytes?: number;
  maxImageBytes?: number;
}

/**
 * Read attached files. Text becomes inline blocks, images become base64
 * content parts. Never throws for a bad file: each problem becomes a warning
 * and the remaining files proceed.
 */
export async function prepareAttachments(
  rawPaths: string[],
  options: PrepareAttachmentsOptions,
): Promise<PreparedAttachments> {
  const cwd = path.resolve(options.cwd);
  const maxText = options.maxTextBytes ?? MAX_INLINE_TEXT_BYTES;
  const maxImage = options.maxImageBytes ?? MAX_IMAGE_BYTES;
  const result: PreparedAttachments = { included: [], images: [], warnings: [] };
  const seen = new Set<string>();

  for (const rawPath of rawPaths) {
    const abs = path.resolve(cwd, rawPath);
    const display = displayAttachmentPath(cwd, abs);
    const key = process.platform === "win32" ? abs.toLowerCase() : abs;
    if (seen.has(key)) continue;
    seen.add(key);

    let stat: import("node:fs").Stats;
    try {
      stat = await fsp.stat(abs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      result.warnings.push(
        "Not attaching " + display + ": " + (code === "ENOENT" || code === "ENOTDIR" ? "no such file." : errorText(err)),
      );
      continue;
    }
    if (!stat.isFile()) {
      result.warnings.push("Not attaching " + display + ": it is not a regular file.");
      continue;
    }
    const limit = Math.max(maxText, maxImage);
    if (stat.size > limit) {
      result.warnings.push(
        "Not attaching " + display + ": it is " + formatBytes(stat.size) + " (the attachment limit is " + formatBytes(limit) + ").",
      );
      continue;
    }
    let bytes: Buffer;
    try {
      bytes = await fsp.readFile(abs);
    } catch (err) {
      result.warnings.push("Not attaching " + display + ": " + errorText(err));
      continue;
    }

    const fileName = path.basename(abs);
    const text = decodeTextFile(bytes);
    if (text !== null) {
      if (bytes.length > maxText) {
        result.warnings.push(
          "Not attaching " +
            display +
            ": the text file is " +
            formatBytes(bytes.length) +
            " (inline limit is " +
            formatBytes(maxText) +
            "); use @file for a truncated excerpt or split the file.",
        );
        continue;
      }
      const mimeType = textMimeType(fileName);
      const lines = countLines(text);
      result.included.push({ path: display, fileName, mimeType, bytes: bytes.length, kind: "text", lines, text });
      continue;
    }

    const imageMime = IMAGE_MIME_BY_EXTENSION[path.extname(fileName).toLowerCase()];
    if (imageMime !== undefined) {
      if (!options.imagesSupported) {
        result.warnings.push(
          "Not attaching " +
            display +
            ": " +
            (options.model !== undefined ? "model " + options.model : "the active model") +
            " does not accept image input. Use a vision model such as glm5.3-flash or gemma4 on Sarvam.",
        );
        continue;
      }
      if (bytes.length > maxImage) {
        result.warnings.push(
          "Not attaching " + display + ": the image is " + formatBytes(bytes.length) + " (image limit is " + formatBytes(maxImage) + ").",
        );
        continue;
      }
      result.included.push({
        path: display,
        fileName,
        mimeType: imageMime,
        bytes: bytes.length,
        kind: "image",
        dataBase64: bytes.toString("base64"),
      });
      result.images.push(result.included[result.included.length - 1] as PreparedAttachment);
      continue;
    }

    result.warnings.push(
      "Not attaching " + display + ": only text and image files can be attached. Convert the file to text or read it with tools.fs.",
    );
  }
  return result;
}

/** Inline block sent in the user message for a text attachment. */
export function formatAttachedText(item: PreparedAttachment): string {
  const body = item.text ?? "";
  return '<attached_file path="' + escapeXmlAttr(item.path) + '">\n' + escapeAttachedContent(body) + (body.endsWith("\n") ? "" : "\n") + "</attached_file>";
}

/** One info line for a prepared attachment. */
export function formatAttachmentLine(item: PreparedAttachment): string {
  const size = formatBytes(item.bytes);
  if (item.kind === "text") {
    const lines = item.lines ?? 0;
    return "Attached " + item.path + " (text, " + (lines === 1 ? "1 line" : lines + " lines") + ", " + size + ")";
  }
  return "Attached " + item.path + " (image, " + item.mimeType + ", " + size + ")";
}
