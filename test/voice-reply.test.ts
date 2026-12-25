import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { chooseReplyLanguage, detectReplyPreference } from "../src/voice/reply.js";
import { formatReplyForSpeech, speechLangForText } from "../src/voice/reply-speech.js";

describe("reply language preference (speak Hindi, reply in English or Hinglish)", () => {
  it("detects how the user asked the reply to be written", () => {
    assert.equal(detectReplyPreference("fix login check, reply in English"), "en-IN");
    assert.equal(detectReplyPreference("explain in simple English"), "en-IN");
    assert.equal(
      detectReplyPreference("मेरे लिए जवाब ये respond कर रहे हैं English में कर even though मैं हिंदी में बोल रहा हूँ"),
      "en-IN",
    );
    assert.equal(detectReplyPreference("login ठीक करो और Hinglish में समझाओ"), "hinglish");
    assert.equal(detectReplyPreference("reply in hinglish"), "hinglish");
    assert.equal(detectReplyPreference("mala login fix karaycha ahe, marathi madhe sanga"), "mr-IN");
    assert.equal(detectReplyPreference("mujhe login fix karna hai, hindi me batao"), "hi-IN");
    assert.equal(detectReplyPreference("fix the login check"), undefined);
    assert.equal(detectReplyPreference("the error message is in English"), undefined);
  });

  it("remembers the asked reply language for later turns until it is changed", () => {
    assert.deepEqual(chooseReplyLanguage("en-IN", null, "hi-IN"), { reply: "en-IN", remembered: "en-IN" });
    assert.deepEqual(chooseReplyLanguage(undefined, "en-IN", "hi-IN"), { reply: "en-IN", remembered: "en-IN" });
    assert.deepEqual(chooseReplyLanguage(undefined, "hinglish", "hi-IN"), { reply: "hinglish", remembered: "hinglish" });
    assert.deepEqual(chooseReplyLanguage(undefined, null, "mr-IN"), { reply: "mr-IN", remembered: null });
    assert.deepEqual(chooseReplyLanguage("hi-IN", "en-IN", "en-IN"), { reply: "hi-IN", remembered: "hi-IN" });
  });
});

describe("reply text for text-to-speech", () => {
  it("removes fenced code, Markdown syntax and links while keeping prose", () => {
    const text = "# Fixed login\n\nUpdated `src/login.ts` and [the tests](https://example.com).\n\n```ts\nconst x = 1;\n```\n\n- It passes now.";
    assert.equal(formatReplyForSpeech(text), "Fixed login\n\nUpdated src/login.ts and the tests.\n\nIt passes now.");
  });

  it("returns empty text for code-only replies and caps long replies at a sentence boundary", () => {
    assert.equal(formatReplyForSpeech("```ts\nconst x = 1;\n```"), "");
    const long = "First sentence is here. " + "word ".repeat(800);
    const out = formatReplyForSpeech(long, 100);
    assert.ok(out.length <= 100);
    assert.equal(out, "First sentence is here.");
  });

  it("picks the voice language from the setting or script", () => {
    assert.equal(speechLangForText("hello", "mr-IN"), "mr-IN");
    assert.equal(speechLangForText("नमस्ते", "auto"), "hi-IN");
    assert.equal(speechLangForText("hello", "auto"), "en-IN");
    assert.equal(speechLangForText("reply in hinglish", "hinglish"), "hi-IN");
  });
});
