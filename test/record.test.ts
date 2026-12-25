import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { ChatClient } from "../src/openai-compat.js";
import { StreamRecorder, formatSseEvent, sanitizeSse } from "../src/record.js";
import { startFakeChat } from "./fake-chat.js";

const KEY = "sk-test-key";
const U1 = "11111111-2222-4333-8444-555555555555";
const U2 = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

describe("sanitizeSse", () => {
  it("redacts Anthropic, OpenAI-style and Sarvam keys and maps each uuid to a stable placeholder", () => {
    const ids = new Map<string, string>();
    const openaiKey = "sk-proj-abcdefghijklmnop";
    const sarvamKey = "sk_sarvam_test_key";
    const out = sanitizeSse(
      "data: {\"a\":\"" + U1 + "\",\"k\":\"" + KEY + "\",\"o\":\"" + openaiKey + "\",\"s\":\"" + sarvamKey + "\"}\ndata: {\"b\":\"" + U2 + "\",\"again\":\"" + U1.toUpperCase() + "\"}\n",
      ids,
    );
    assert.ok(!out.includes(KEY));
    assert.ok(!out.includes(openaiKey));
    assert.ok(!out.includes(sarvamKey));
    assert.ok(!out.includes(U1) && !out.includes(U2));
    assert.match(out, /\[REDACTED_API_KEY\]/);
    const placeholders = out.match(/00000000-0000-4000-8000-\d{12}/g) ?? [];
    assert.equal(placeholders.length, 3);
    assert.equal(placeholders[0], placeholders[2], "the same id maps to the same placeholder");
    assert.notEqual(placeholders[0], placeholders[1]);
  });

  it("uses one mapping across calls that share the map", () => {
    const ids = new Map<string, string>();
    const a = sanitizeSse(U1, ids);
    const b = sanitizeSse(U1, ids);
    assert.equal(a, b);
  });
});

describe("formatSseEvent", () => {
  it("writes the event name and splits multi-line data", () => {
    assert.equal(formatSseEvent("ping", "{}"), "event: ping\ndata: {}\n\n");
    assert.equal(formatSseEvent("", "a\nb"), "data: a\ndata: b\n\n");
  });
});

describe("StreamRecorder", () => {
  const dirs: string[] = [];
  after(async () => {
    for (const d of dirs) await fsp.rm(d, { recursive: true, force: true });
  });

  it("records a real client stream and the file replays to the same reply", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "sheyna-rec-"));
    dirs.push(dir);
    const out = path.join(dir, "streams");

    const first = await startFakeChat([{ text: "Hello from the recorder.", usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 } }]);
    let recorded: string | null = null;
    let live;
    try {
      const client = new ChatClient({ baseUrl: first.url, apiKey: KEY });
      const recorder = new StreamRecorder(out);
      const rec = recorder.begin();
      live = await client.streamCompletion({ messages: [{ role: "user", content: "hi" }], model: "fake-large", onRawEvent: rec.push });
      recorded = await rec.end();
    } finally {
      await first.close();
    }

    assert.ok(recorded !== null, "a file was written");
    assert.match(path.basename(recorded as string), /-001\.sse$/);
    const body = await fsp.readFile(recorded as string, "utf8");
    assert.ok(body.includes("chat.completion.chunk"));
    assert.ok(body.includes("[DONE]"));
    assert.ok(!body.includes(KEY), "no API key in the file");
    assert.equal(live.text, "Hello from the recorder.");

    // Replay the saved file through a second fake server.
    const second = await startFakeChat([{ rawSse: body }]);
    try {
      const client = new ChatClient({ baseUrl: second.url, apiKey: KEY });
      const replayed = await client.streamCompletion({ messages: [{ role: "user", content: "hi" }], model: "fake-large" });
      assert.equal(replayed.text, live.text);
      assert.equal(replayed.stopReason, live.stopReason);
      assert.equal(replayed.usage?.totalTokens, live.usage?.totalTokens);
      assert.equal(replayed.usage?.promptTokens, 12);
    } finally {
      await second.close();
    }
  });

  it("writes nothing for a stream with no events and numbers files per request", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "sheyna-rec-"));
    dirs.push(dir);
    const recorder = new StreamRecorder(path.join(dir, "s"));
    assert.equal(await recorder.begin().end(), null);
    const rec = recorder.begin();
    rec.push("ping", "{}");
    const file = await rec.end();
    assert.match(path.basename(file ?? ""), /-002\.sse$/);
  });
});
