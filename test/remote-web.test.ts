import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { escapeHtml, initialUi, reduceUi, renderMarkdown, visibleItems } from "../src/remote/web/model.js";

describe("mobile remote UI model", () => {
  it("keeps tool cards and only shows actions for actual replies between calls", () => {
    let state = initialUi();
    for (const file of ["a.ts", "b.ts"]) {
      state = reduceUi(state, { type: "delta", text: "\n" });
      state = reduceUi(state, { type: "textEnd" });
      state = reduceUi(state, { type: "exec", code: "read()" });
      state = reduceUi(state, { type: "tool", text: "read " + file, ok: true, diff: [] });
      state = reduceUi(state, { type: "exec_result", ok: true, output: "ok" });
    }
    state = reduceUi(state, { type: "assistant", text: "Done" });
    const items = visibleItems(state.items);
    assert.deepEqual(items.map((item) => item.kind), ["step", "step", "assistant"]);
    assert.deepEqual(items.flatMap((item) => item.kind === "step" ? item.rows.filter((r) => r.kind === "tool").map((r) => r.text) : []),
      ["read a.ts", "read b.ts"]);
  });

  it("hides blank replies and preserves indentation when streaming resumes", () => {
    let state = reduceUi(initialUi(), { type: "assistant", text: " \n", seq: 1 });
    state = reduceUi(state, { type: "delta", text: "  ", seq: 2 });
    assert.deepEqual(visibleItems(state.items), []);
    state = reduceUi(state, { type: "delta", text: "Hello", seq: 3 });
    state = reduceUi(state, { type: "textEnd", seq: 4 });
    state = reduceUi(state, { type: "assistant", text: "", seq: 5 });
    const items = visibleItems(state.items);
    assert.equal(items.length, 1);
    assert.equal(items[0]?.kind === "assistant" && items[0].text, "  Hello");
    assert.equal(state.lastSeq, 5);
  });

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
