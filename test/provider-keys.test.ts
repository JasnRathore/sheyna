import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  addProviderKey,
  getConfigPaths,
  loadConfig,
  parseProviderProfile,
  removeProviderKey,
  saveDefaultModel,
  saveProvider,
  setActiveProviderKey,
  uniqueKeyId,
} from "../src/config.js";
import { activeKeyOf, activeKeyValue, SARVAM_BASE_URL, type ProviderProfile } from "../src/providers.js";

let tmpRoot = "";
let seq = 0;

before(async () => {
  tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "sheyna-keys-"));
});

after(async () => {
  await fsp.rm(tmpRoot, { recursive: true, force: true });
});

function freshPaths(name: string) {
  return getConfigPaths({ SHEYNA_HOME: path.join(tmpRoot, `${name}-${seq++}`) }, path.join(tmpRoot, "user"));
}

const profile = (overrides: Partial<ProviderProfile> = {}): ProviderProfile => ({
  name: "sarvam",
  kind: "sarvam",
  baseUrl: SARVAM_BASE_URL,
  apiKey: "sk_one",
  model: "sarvam-105b",
  ...overrides,
});

describe("multiple keys per provider", () => {
  it("reads a legacy single apiKey as one key with id default", () => {
    const parsed = parseProviderProfile("sarvam", { kind: "sarvam", baseUrl: SARVAM_BASE_URL, apiKey: "sk_old" });
    assert.deepEqual(parsed?.keys, [{ id: "default", apiKey: "sk_old" }]);
    assert.equal(parsed?.activeKeyId, "default");
    assert.equal(parsed?.apiKey, "sk_old");
    assert.equal(activeKeyValue(parsed!), "sk_old");
  });

  it("parses keys and the active key, dropping malformed entries", () => {
    const parsed = parseProviderProfile("sarvam", {
      kind: "sarvam",
      baseUrl: SARVAM_BASE_URL,
      keys: [
        { id: "work", label: "Work", apiKey: "sk_work" },
        { id: "work", apiKey: "sk_dup" },
        { id: "bad id", apiKey: "sk_bad" },
        { id: "personal", apiKey: "sk_personal", lastUsedAt: 42 },
        { id: "empty", apiKey: "" },
      ],
      activeKeyId: "personal",
    });
    assert.deepEqual(parsed?.keys?.map((k) => k.id), ["work", "personal"]);
    assert.equal(parsed?.keys?.[0]?.label, "Work");
    assert.equal(parsed?.keys?.[1]?.lastUsedAt, 42);
    assert.equal(parsed?.activeKeyId, "personal");
    assert.equal(parsed?.apiKey, "sk_personal", "the legacy field mirrors the active key");
  });

  it("falls back to the first key when activeKeyId points at a missing key", () => {
    const parsed = parseProviderProfile("sarvam", {
      kind: "sarvam",
      baseUrl: SARVAM_BASE_URL,
      keys: [{ id: "a", apiKey: "sk_a" }, { id: "b", apiKey: "sk_b" }],
      activeKeyId: "missing",
    });
    assert.equal(parsed?.activeKeyId, "a");
    assert.equal(activeKeyOf(parsed!), parsed!.keys![0]);
  });

  it("adds, selects and removes keys on a saved profile", async () => {
    const paths = freshPaths("keys");
    await saveProvider(paths, profile());
    let updated = await addProviderKey(paths, "sarvam", { id: "work", apiKey: "sk_work", label: "Work" });
    assert.deepEqual(updated?.keys?.map((k) => k.id), ["default", "work"]);
    assert.equal(updated?.activeKeyId, "default");

    updated = await setActiveProviderKey(paths, "sarvam", "work");
    assert.equal(updated?.activeKeyId, "work");
    assert.equal(updated?.apiKey, "sk_work");
    assert.equal(activeKeyValue(updated!), "sk_work");

    // Replacing an existing key keeps its position.
    updated = await addProviderKey(paths, "sarvam", { id: "work", apiKey: "sk_work_2", label: "Work" });
    assert.deepEqual(updated?.keys?.map((k) => k.apiKey), ["sk_one", "sk_work_2"]);
    assert.equal(updated?.activeKeyId, "work");

    // Removing the active key moves the selection to the remaining one.
    updated = await removeProviderKey(paths, "sarvam", "work");
    assert.deepEqual(updated?.keys?.map((k) => k.id), ["default"]);
    assert.equal(updated?.activeKeyId, "default");
    assert.equal(updated?.apiKey, "sk_one");

    // The last key cannot be removed.
    assert.equal(await removeProviderKey(paths, "sarvam", "default"), null);
    assert.deepEqual((await loadConfig(paths))?.providers?.["sarvam"]?.keys?.map((k) => k.id), ["default"]);
  });

  it("ignores keys for unknown providers", async () => {
    const paths = freshPaths("missing");
    assert.equal(await addProviderKey(paths, "nope", { id: "x", apiKey: "sk_x" }), null);
    assert.equal(await setActiveProviderKey(paths, "nope", "x"), null);
    assert.equal(await removeProviderKey(paths, "nope", "x"), null);
  });

  it("generates unique key ids", () => {
    const existing: ProviderProfile = { ...profile(), keys: [{ id: "key", apiKey: "a" }, { id: "key-2", apiKey: "b" }] };
    assert.equal(uniqueKeyId(existing, "key"), "key-3");
    assert.equal(uniqueKeyId(null, "work"), "work");
    assert.equal(uniqueKeyId(existing, "bad id"), "key-3");
  });

  it("saves and reads the last used default model without an active provider", async () => {
    const paths = freshPaths("default");
    await saveProvider(paths, profile());
    await saveDefaultModel(paths, { provider: "sarvam", model: "glm5.3" });
    const cfg = await loadConfig(paths);
    assert.deepEqual(cfg?.defaultModel, { provider: "sarvam", model: "glm5.3" });
    assert.equal(cfg?.activeProvider, undefined);
    const raw = JSON.parse(await fsp.readFile(paths.file, "utf8")) as Record<string, unknown>;
    assert.equal(raw["activeProvider"], undefined);
    await saveDefaultModel(paths, null);
    assert.equal((await loadConfig(paths))?.defaultModel, undefined);
  });
});
