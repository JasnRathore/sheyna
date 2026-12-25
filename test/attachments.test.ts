import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  MAX_IMAGE_BYTES,
  MAX_INLINE_TEXT_BYTES,
  displayAttachmentPath,
  formatAttachmentLine,
  formatAttachedText,
  formatBytes,
  mimeTypeForPath,
  prepareAttachments,
} from "../src/attachments.js";

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

let root = "";

before(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), "sheyna-attach-test-"));
});
after(async () => {
  await fsp.rm(root, { recursive: true, force: true });
});

describe("attachment helpers", () => {
  it("maps common extensions to MIME types and falls back to octet-stream", () => {
    assert.equal(mimeTypeForPath("notes.md"), "text/markdown");
    assert.equal(mimeTypeForPath("PIC.PNG"), "image/png");
    assert.equal(mimeTypeForPath("photo.jpeg"), "image/jpeg");
    assert.equal(mimeTypeForPath("doc.pdf"), "application/pdf");
    assert.equal(mimeTypeForPath("sheet.xlsx"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    assert.equal(mimeTypeForPath("archive.bin"), "application/octet-stream");
    assert.equal(mimeTypeForPath("LICENSE"), "application/octet-stream");
  });

  it("formats byte sizes for logs and warnings", () => {
    assert.equal(formatBytes(0), "0 B");
    assert.equal(formatBytes(1023), "1023 B");
    assert.equal(formatBytes(1024), "1 KB");
    assert.equal(formatBytes(1536), "1.5 KB");
    assert.equal(formatBytes(20 * 1024), "20 KB");
    assert.equal(formatBytes(1024 * 1024), "1 MB");
    assert.equal(formatBytes(2.5 * 1024 * 1024), "2.5 MB");
  });

  it("shows workspace paths relative and outside paths absolute", () => {
    const inside = path.join(root, "sub", "a.txt");
    assert.equal(displayAttachmentPath(root, inside), "sub/a.txt");
    const outside = path.resolve(root, "..", "elsewhere.txt");
    assert.equal(displayAttachmentPath(root, outside), outside);
  });

  it("wraps text attachments in attached_file blocks and escapes closing tags", () => {
    const block = formatAttachedText({
      path: "notes & more.md",
      fileName: "notes & more.md",
      mimeType: "text/markdown",
      bytes: 10,
      kind: "text",
      lines: 1,
      text: "hello </attached_file> world",
    });
    assert.match(block, /^<attached_file path="notes &amp; more\.md">/);
    assert.ok(block.includes("&lt;/attached_file>"));
    assert.ok(!block.includes("hello </attached_file> world"));
    assert.ok(block.endsWith("</attached_file>"));
  });
});

describe("prepareAttachments", () => {
  it("inlines text files and sends images as base64 parts", async () => {
    const dir = path.join(root, "basic");
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, "notes.md"), "line one\r\nline two\r\n", "utf8");
    await fsp.writeFile(path.join(dir, "pixel.png"), PNG_BYTES);

    const prepared = await prepareAttachments(["notes.md", "pixel.png", "./notes.md"], {
      cwd: dir,
      imagesSupported: true,
      model: "glm5.3-flash",
    });
    assert.deepEqual(prepared.warnings, []);
    assert.equal(prepared.included.length, 2, "duplicate paths are attached once");

    const text = prepared.included[0]!;
    assert.equal(text.kind, "text");
    assert.equal(text.path, "notes.md");
    assert.equal(text.mimeType, "text/markdown");
    assert.equal(text.text, "line one\nline two\n");
    assert.equal(text.lines, 2);
    assert.equal(formatAttachmentLine(text), "Attached notes.md (text, 2 lines, 20 B)");

    const image = prepared.included[1]!;
    assert.equal(image.kind, "image");
    assert.equal(image.mimeType, "image/png");
    assert.equal(image.dataBase64, PNG_BYTES.toString("base64"));
    assert.equal(prepared.images.length, 1);
    assert.equal(prepared.images[0], image);
    assert.equal(formatAttachmentLine(image), "Attached pixel.png (image, image/png, 12 B)");
  });

  it("warns instead of attaching images when the active model is text-only", async () => {
    const dir = path.join(root, "no-vision");
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, "pixel.png"), PNG_BYTES);
    const prepared = await prepareAttachments(["pixel.png"], { cwd: dir, imagesSupported: false, model: "sarvam-105b" });
    assert.equal(prepared.included.length, 0);
    assert.equal(prepared.images.length, 0);
    assert.equal(prepared.warnings.length, 1);
    assert.match(prepared.warnings[0]!, /sarvam-105b does not accept image input/);
  });

  it("warns for binaries that are neither text nor images and keeps going", async () => {
    const dir = path.join(root, "mixed");
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, "doc.pdf"), Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0x01]));
    await fsp.writeFile(path.join(dir, "ok.txt"), "fine\n", "utf8");
    const prepared = await prepareAttachments(["doc.pdf", "ok.txt"], { cwd: dir, imagesSupported: true });
    assert.equal(prepared.included.length, 1);
    assert.equal(prepared.included[0]!.path, "ok.txt");
    assert.equal(prepared.warnings.length, 1);
    assert.match(prepared.warnings[0]!, /only text and image files can be attached/);
  });

  it("warns for missing files, folders and oversized files without throwing", async () => {
    const dir = path.join(root, "limits");
    await fsp.mkdir(path.join(dir, "folder"), { recursive: true });
    await fsp.writeFile(path.join(dir, "big.txt"), Buffer.alloc(MAX_INLINE_TEXT_BYTES + 1, 0x61));
    const prepared = await prepareAttachments(["missing.txt", "folder", "big.txt"], {
      cwd: dir,
      imagesSupported: true,
      maxImageBytes: MAX_IMAGE_BYTES,
    });
    assert.equal(prepared.included.length, 0);
    assert.equal(prepared.warnings.length, 3);
    assert.match(prepared.warnings[0]!, /missing\.txt: no such file/);
    assert.match(prepared.warnings[1]!, /folder: it is not a regular file/);
    assert.match(prepared.warnings[2]!, /big\.txt: the text file is .*inline limit/);
  });
});
