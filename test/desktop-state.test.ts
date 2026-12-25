import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { initialStore, reduceStore, type LiveStore } from "../desktop/src/state.js";

const catalog = (provider: string) => ({
  type: "catalog",
  model: "sarvam-105b",
  mode: "edit",
  effort: "medium",
  thinking: false,
  sessionId: null,
  saved: false,
  provider,
  providerKind: "sarvam",
  baseUrl: "https://api.sarvam.ai/v2",
  workspace: "/work",
  models: [{ id: "sarvam-105b", name: "Sarvam 105B", contextWindow: 128000 }],
  providers: ["sarvam", "local"],
  sessions: [],
  commands: [],
});

describe("desktop store", () => {
  it("stores the provider catalog and keeps the last one across sessions", () => {
    let store: LiveStore = initialStore;
    store = reduceStore(store, { type: "start", key: 1, cwd: "/work" });
    store = reduceStore(store, { type: "bridge", key: 1, event: catalog("sarvam") });
    assert.equal(store.sessions[1]?.state.catalog?.provider, "sarvam");
    assert.equal(store.lastCatalog?.provider, "sarvam");
    assert.deepEqual(store.lastCatalog?.providers, ["sarvam", "local"]);

    store = reduceStore(store, { type: "start", key: 2, cwd: "/work" });
    store = reduceStore(store, { type: "bridge", key: 2, event: catalog("local") });
    assert.equal(store.sessions[2]?.state.catalog?.provider, "local");
    assert.equal(store.lastCatalog?.provider, "local");
    assert.equal(store.sessions[1]?.state.catalog?.provider, "sarvam");
  });

  it("applies session settling responses to every live catalog and the shared list", () => {
    let store: LiveStore = initialStore;
    const initialSessions = [
      { id: "a", title: "A", updatedAt: "2026-12-20T00:00:00.000Z", workspace: "/work", settled: false },
      { id: "b", title: "B", updatedAt: "2026-12-21T00:00:00.000Z", workspace: "/work", settled: false },
    ];
    store = reduceStore(store, { type: "start", key: 1, cwd: "/work" });
    store = reduceStore(store, { type: "bridge", key: 1, event: { ...catalog("sarvam"), sessions: initialSessions } });
    store = reduceStore(store, { type: "start", key: 2, cwd: "/work" });
    store = reduceStore(store, { type: "bridge", key: 2, event: catalog("sarvam") });

    const updated = initialSessions.map((s) => (s.id === "a" ? { ...s, settled: true } : s));
    store = reduceStore(store, {
      type: "bridge",
      key: 1,
      event: { type: "response", id: 9, result: { sessions: updated, sessionId: null, id: "a", settled: true } },
    });
    assert.equal(store.sessions[1]!.state.catalog!.sessions[0]!.settled, true);
    assert.equal(store.sessions[2]!.state.catalog!.sessions[0]!.settled, true);
    assert.equal(store.lastCatalog!.sessions[0]!.settled, true);
  });

  it("does not inherit the last live provider groups when loading a preview", () => {
    let store: LiveStore = initialStore;
    store = reduceStore(store, { type: "start", key: 1, cwd: "/work" });
    store = reduceStore(store, {
      type: "bridge",
      key: 1,
      event: {
        ...catalog("sarvam"),
        providerGroups: [
          { provider: "sarvam", kind: "sarvam", baseUrl: "https://api.sarvam.ai/v2", selected: true, models: [{ id: "sarvam-105b", name: "Sarvam 105B" }] },
        ],
        selection: { provider: "sarvam", model: "sarvam-105b" },
      },
    });
    store = reduceStore(store, { type: "openPreview", key: 2, cwd: "/work", id: "saved-1" });
    store = reduceStore(store, {
      type: "previewLoaded",
      key: 2,
      result: {
        id: "saved-1",
        title: "Old session",
        workspace: "/work",
        updatedAt: "2026-01-01T00:00:00.000Z",
        mode: "edit",
        model: "deepseek-v4.1-flash:free",
        provider: "tokenharbour",
        effort: "medium",
        history: [{ kind: "user", text: "hi" }],
      },
    });
    const preview = store.sessions[2]!.state.catalog!;
    assert.equal(preview.provider, "tokenharbour");
    assert.equal(preview.model, "deepseek-v4.1-flash:free");
    assert.equal(preview.providerGroups, undefined);
    assert.equal(preview.selection, undefined);
    assert.deepEqual(preview.models, []);

    store = reduceStore(store, { type: "openPreview", key: 3, cwd: "/work", id: "saved-2" });
    store = reduceStore(store, { type: "previewLoaded", key: 3, result: null, error: "missing" });
    const failed = store.sessions[3]!.state.catalog!;
    assert.equal(failed.providerGroups, undefined);
    assert.equal(failed.selection, undefined);
    assert.equal(failed.provider, "");
  });

  it("ignores duplicate exit events for an already-ended session", () => {
    let store: LiveStore = initialStore;
    store = reduceStore(store, { type: "start", key: 1, cwd: "/work" });
    store = reduceStore(store, { type: "bridge", key: 1, event: { type: "exit" } });
    const countAfterFirst = store.sessions[1]!.state.items.length;
    store = reduceStore(store, { type: "bridge", key: 1, event: { type: "exit" } });
    assert.equal(store.sessions[1]!.state.items.length, countAfterFirst);
  });
});
