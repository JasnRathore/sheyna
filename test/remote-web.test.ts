import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { escapeHtml, initialUi, reduceUi, renderMarkdown } from "../src/remote/web/model.js";

describe("mobile remote UI model", () => {
  it("reduces streamed replies, tool steps, approvals and catalogs", () => {
    let state = initialUi();
    state = reduceUi(state, { type: "catalog", model: "sarvam-105b", mode: "edit", providerGroups: [{ provider: "sarvam", models: [{ id: "sarvam-105b", name: "Sarvam" }] }] } as never);
    assert.equal(state.catalog?.model, "sarvam-105b");
    state = reduceUi(state, { type: "user", text: "Fix it", seq: 1 });
    state = reduceUi(state, { type: "busy", seq: 2 });
    assert.equal(state.busy, true);
    state = reduceUi(state, { type: "exec", code: "tools.fs.readFile({ path: 'a' })", seq: 3 });
    state = reduceUi(state, { type: "tool", ok: true, text: "read a.ts", seq: 4 });
    state = reduceUi(state, { type: "exec_result", ok: true, output: "ok", seq: 5 });
    state = reduceUi(state, { type: "delta", text: "Hello ", seq: 6 });
    state = reduceUi(state, { type: "delta", text: "world", seq: 7 });
    state = reduceUi(state, { type: "textEnd", seq: 8 });
    state = reduceUi(state, { type: "question", id: 4, kind: "approval", context: { command: "npm test" }, seq: 9 });
    assert.equal(state.question?.id, 4);
    state = reduceUi(state, { type: "questionClosed", id: 4, seq: 10 });
    assert.equal(state.question, null);
    state = reduceUi(state, { type: "idle", seq: 11 });
    assert.equal(state.busy, false);
    const assistant = state.items.find((item) => item.kind === "assistant");
    assert.equal(assistant?.kind, "assistant");
    if (assistant?.kind === "assistant") assert.equal(assistant.text, "Hello world");
    const step = state.items.find((item) => item.kind === "step");
    assert.equal(step?.kind, "step");
    if (step?.kind === "step") assert.equal(step.done, true);
    assert.equal(state.lastSeq, 11);
  });

  it("renders safe Markdown without raw HTML or javascript links", () => {
    assert.equal(escapeHtml('<script>"x"</script>'), "&lt;script&gt;&quot;x&quot;&lt;/script&gt;");
    const html = renderMarkdown("# Title\n\n**bold** and `code`\n\n```ts\nconst x = 1;\n```\n\n- one\n- two\n\n[bad](javascript:alert(1)) [good](https://example.com)");
    assert.match(html, /<h2>Title<\/h2>/);
    assert.match(html, /<strong>bold<\/strong>/);
    assert.match(html, /<code>code<\/code>/);
    assert.match(html, /<pre><code>const x = 1;<\/code><\/pre>/);
    assert.match(html, /<ul><li>one<\/li><li>two<\/li><\/ul>/);
    assert.ok(!html.includes("javascript:"));
    assert.match(html, /<a href="https:\/\/example.com" target="_blank" rel="noopener noreferrer">good<\/a>/);
    const script = renderMarkdown("<img src=x onerror=alert(1)>");
    assert.ok(!script.includes("<img"));
    assert.match(script, /&lt;img/);
  });
});
