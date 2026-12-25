import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { getConfigPaths, loadConfig, loadVoiceSettings, saveDefaultModel, saveProvider, saveVoiceSettings } from "../src/config.js";
import { SARVAM_BASE_URL } from "../src/providers.js";

let root = "";
before(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), "sheyna-voice-config-"));
});
after(async () => {
  await fsp.rm(root, { recursive: true, force: true });
});

const paths = (name: string) => getConfigPaths({ SHEYNA_HOME: path.join(root, name) }, path.join(root, "user"));

describe("voice settings in config.json", () => {
  it("saves, loads and validates language and spoken replies", async () => {
    const p = paths("one");
    assert.deepEqual(await loadVoiceSettings(p), {});
    await saveVoiceSettings(p, { lang: "mr-IN", tts: true });
    assert.deepEqual(await loadVoiceSettings(p), { lang: "mr-IN", tts: true });
    const config = await loadConfig(p);
    assert.equal(config?.voice?.lang, "mr-IN");
    assert.equal(config?.voice?.tts, true);
    assert.equal(config?.defaultModel, undefined);
  });

  it("keeps providers and defaultModel intact when voice settings change, and clears when empty", async () => {
    const p = paths("two");
    await saveProvider(p, {
      name: "sarvam",
      kind: "sarvam",
      baseUrl: SARVAM_BASE_URL,
      keys: [{ id: "one", apiKey: "sk_one" }],
      activeKeyId: "one",
      model: "sarvam-105b",
    });
    await saveDefaultModel(p, { provider: "sarvam", model: "sarvam-105b" });
    await saveVoiceSettings(p, { lang: "hi-IN" });
    await saveVoiceSettings(p, { lang: "hi-IN", tts: true });
    const config = await loadConfig(p);
    assert.equal(config?.providers?.["sarvam"]?.model, "sarvam-105b");
    assert.deepEqual(config?.defaultModel, { provider: "sarvam", model: "sarvam-105b" });
    assert.deepEqual(config?.voice, { lang: "hi-IN", tts: true });

    await saveVoiceSettings(p, {});
    const cleared = await loadConfig(p);
    assert.equal(cleared?.voice, undefined);
    assert.ok(cleared?.providers?.["sarvam"]);
  });

  it("stores the auto-detect language setting", async () => {
    const p = paths("auto");
    await saveVoiceSettings(p, { lang: "auto" });
    assert.deepEqual(await loadVoiceSettings(p), { lang: "auto" });
    await saveVoiceSettings(p, { lang: "mr-IN" });
    assert.deepEqual(await loadVoiceSettings(p), { lang: "mr-IN" });
  });

  it("ignores malformed and legacy voice sections", async () => {
    const p = paths("three");
    await fsp.mkdir(p.home, { recursive: true });
    await fsp.writeFile(
      path.join(p.home, "config.json"),
      JSON.stringify({ voice: { lang: "fr-FR", routes: { "a/b": "native" }, teachLevel: "expert", tts: "yes" } }),
      "utf8",
    );
    assert.deepEqual(await loadVoiceSettings(p), {});
    await fsp.writeFile(path.join(p.home, "config.json"), JSON.stringify({ voice: { lang: "hi-IN", routes: { "a/b": "native" }, teachLevel: "beginner", tts: true } }), "utf8");
    assert.deepEqual(await loadVoiceSettings(p), { lang: "hi-IN", tts: true });
  });
});
