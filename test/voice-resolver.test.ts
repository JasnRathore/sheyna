import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  buildGlossary,
  createGlossaryCache,
  glossaryKeyterms,
  splitIdentifier,
  type Glossary,
} from "../src/voice/glossary.js";
import { detectLang, phoneticSkeleton, resolveUtterance, transliterateDevanagari, withChoice } from "../src/voice/match.js";
import { protectText, placeholderFor, restoreText, translateWithProtection } from "../src/voice/protect.js";

let root = "";
let glossary: Glossary;

async function write(rel: string, content: string): Promise<void> {
  const abs = path.join(root, rel);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, content, "utf8");
}

before(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), "sheyna-glossary-"));
  await write(
    "package.json",
    JSON.stringify({ name: "shop-app", scripts: { test: "node --test", dev: "tsx src/main.ts" }, dependencies: { express: "1" } }),
  );
  await write(
    "src/userService.ts",
    `export function getUser(id: string) { return id; }\nexport class UserService {}\nexport default UserService;\n`,
  );
  await write("src/authService.ts", `export const loginUser = () => true;\n`);
  await write("src/file.ts", `export function readThing() { return 1; }\n`);
  await write("src/components/LoginForm.tsx", `export function LoginForm() { return null; }\n`);
  await write("src/legacy/login.ts", `export const changePassword = () => true;\n`);
  await write("src/new/login.ts", `export const verifySession = () => true;\n`);
  await write("docs/guide.md", "# guide\n");
  await write("node_modules/left-pad/index.js", "module.exports = {};\n");
  glossary = await buildGlossary(root);
});

after(async () => {
  await fsp.rm(root, { recursive: true, force: true });
});

describe("glossary", () => {
  it("splits camelCase, snake_case and kebab-case identifiers", () => {
    assert.deepEqual(splitIdentifier("userService.ts"), ["user", "service"]);
    assert.deepEqual(splitIdentifier("login_check.py"), ["login", "check"]);
    assert.deepEqual(splitIdentifier("HTMLParser-test"), ["html", "parser", "test"]);
  });

  it("collects files, folders, exported symbols, packages and scripts", () => {
    const terms = new Set(glossary.entries.map((e) => `${e.kind}:${e.term}`));
    assert.ok(terms.has("file:src/userService.ts"));
    assert.ok(terms.has("dir:src/"));
    assert.ok(terms.has("symbol:getUser"));
    assert.ok(terms.has("symbol:UserService"));
    assert.ok(terms.has("symbol:loginUser"));
    assert.ok(terms.has("symbol:LoginForm"));
    assert.ok(terms.has("package:shop-app"));
    assert.ok(terms.has("script:npm run test"));
    assert.ok(terms.has("script:npm run dev"));
  });

  it("keeps noise folders out and does not list dependencies as symbols", () => {
    assert.ok(!glossary.entries.some((e) => e.term.includes("node_modules")));
    const file = glossary.entries.find((e) => e.kind === "file" && e.term === "src/userService.ts");
    assert.ok(file);
    assert.ok(file.aliases.includes("userService.ts"));
    assert.ok(file.aliases.includes("user service"));
    assert.deepEqual(file.aliases.filter((a) => a === "user service").length, 1);
  });

  it("caps keyterms at 50 unique short strings", () => {
    const keyterms = glossaryKeyterms(glossary);
    assert.ok(keyterms.length > 0 && keyterms.length <= 50);
    assert.ok(keyterms.every((k) => k.length <= 64));
    assert.equal(new Set(keyterms).size, keyterms.length);
  });

  it("refreshes after invalidate when a new file appears", async () => {
    const cache = createGlossaryCache(root);
    const first = await cache.get();
    assert.ok(!first.entries.some((e) => e.term === "src/paymentGateway.ts"));
    await write("src/paymentGateway.ts", "export function chargeCard() {}\n");
    cache.invalidate();
    const second = await cache.get();
    assert.ok(second.entries.some((e) => e.term === "src/paymentGateway.ts"));
    assert.ok(second.entries.some((e) => e.term === "chargeCard"));
    await fsp.rm(path.join(root, "src/paymentGateway.ts"));
    cache.invalidate();
  });
});

describe("language detection", () => {
  it("separates Hindi, Marathi, English and mixed input", () => {
    assert.equal(detectLang("मुझे यह फाइल बदलनी है"), "hi-IN");
    assert.equal(detectLang("मला ही फाइल बदलायची आहे"), "mr-IN");
    assert.equal(detectLang("change the login check"), "en-IN");
    assert.equal(detectLang("login check बदल", "mr-IN"), "mr-IN");
    assert.equal(detectLang("login check बदल", "hi-IN"), "hi-IN");
    // The language the student picked for the session wins over weak word evidence.
    assert.equal(detectLang("rename getUser", "mr-IN"), "mr-IN");
    assert.equal(detectLang("rename getUser"), "en-IN");
  });

  it("auto-detects romanized Hinglish (Hindi and Marathi)", () => {
    assert.equal(detectLang("mujhe login check fix karna hai"), "hi-IN");
    assert.equal(detectLang("login file change kar do"), "hi-IN");
    assert.equal(detectLang("yaar login check theek karo"), "hi-IN");
    assert.equal(detectLang("mala login check fix karaycha ahe"), "mr-IN");
    assert.equal(detectLang("login check theek kara"), "mr-IN");
    assert.equal(detectLang("login file badla"), "mr-IN");
    // No hint and no Indian markers stays English.
    assert.equal(detectLang("fix the login check in src/auth.js"), "en-IN");
    // Mixed Devanagari + English keeps the detected language.
    assert.equal(detectLang("login फाइल change kar do"), "hi-IN");
  });

  it("auto detection flows through resolveUtterance without a hint", () => {
    const hi = resolveUtterance("mujhe user service file change karna hai", glossary);
    assert.equal(hi.utterance.lang, "hi-IN");
    assert.ok(hi.utterance.resolved.includes("src/userService.ts"), hi.utterance.resolved);
    const mr = resolveUtterance("mala user service file badli", glossary);
    assert.equal(mr.utterance.lang, "mr-IN");
    assert.ok(mr.utterance.resolved.includes("src/userService.ts"), mr.utterance.resolved);
  });
});

describe("term resolver", () => {
  it("resolves a spoken phrase to a file with a 2-word base name", () => {
    const result = resolveUtterance("user service chi file बदल", glossary, { langHint: "mr-IN" });
    assert.equal(result.utterance.lang, "mr-IN");
    assert.equal(result.ambiguous.length, 0);
    assert.ok(result.utterance.resolved.includes("src/userService.ts"), result.utterance.resolved);
    assert.equal(result.matched[0]?.term, "src/userService.ts");
    assert.ok(result.utterance.protected.includes("src/userService.ts"));
  });

  it("resolves symbols, camelCase words, paths and Devanagari", () => {
    const direct = resolveUtterance("src/userService.ts मध्ये getUser फंक्शन बदल", glossary, { langHint: "mr-IN" });
    const terms = direct.matched.map((m) => m.term);
    assert.ok(terms.includes("src/userService.ts"));
    assert.ok(terms.includes("getUser"));
    assert.equal(direct.ambiguous.length, 0);

    const camel = resolveUtterance("login user function बदलो", glossary, { langHint: "hi-IN" });
    assert.ok(camel.utterance.resolved.includes("loginUser"), camel.utterance.resolved);
  });

  it("matches Devanagari renderings by phonetic skeleton", () => {
    assert.equal(transliterateDevanagari("फाइल"), "faaila");
    assert.equal(phoneticSkeleton("फाइल"), phoneticSkeleton("file"));
    assert.equal(phoneticSkeleton("सर्विस"), phoneticSkeleton("service"));
    assert.equal(phoneticSkeleton("लॉगिन"), phoneticSkeleton("login"));

    const result = resolveUtterance("फाइल बदल", glossary, { langHint: "hi-IN" });
    assert.ok(result.utterance.resolved.includes("src/file.ts"), result.utterance.resolved);
  });

  it("asks instead of guessing when two entries are equally close", () => {
    // src/legacy/login.ts and src/new/login.ts share the same base name.
    const result = resolveUtterance("login बदल", glossary, { langHint: "hi-IN" });
    assert.equal(result.matched.length, 0);
    assert.equal(result.ambiguous.length, 1);
    const ambiguous = result.ambiguous[0]!;
    const terms = ambiguous.candidates.map((c) => c.term).sort();
    assert.deepEqual(terms, ["src/legacy/login.ts", "src/new/login.ts"]);
    assert.ok(!result.utterance.resolved.includes("src/legacy/login.ts"));
    assert.ok(!result.utterance.resolved.includes("src/new/login.ts"));

    const choices = withChoice(undefined, ambiguous, "src/new/login.ts");
    const resolved = resolveUtterance("login बदल", glossary, { langHint: "hi-IN", choices });
    assert.equal(resolved.ambiguous.length, 0);
    assert.ok(resolved.utterance.resolved.includes("src/new/login.ts"), resolved.utterance.resolved);
  });

  it("keeps the words as said once the student chooses to, and does not ask again", () => {
    const first = resolveUtterance("login बदल", glossary, { langHint: "hi-IN" });
    const choices = withChoice(undefined, first.ambiguous[0]!, "");
    const kept = resolveUtterance("login बदल", glossary, { langHint: "hi-IN", choices });
    assert.equal(kept.ambiguous.length, 0);
    assert.equal(kept.matched.length, 0);
    assert.equal(kept.utterance.resolved, "login बदल");
  });

  it("leaves installed tool folders out of the glossary", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "sheyna-glossary-skills-"));
    try {
      for (const file of [".agents/skills/a/header.js", ".claude/skills/b/header.js", "site/header.js"]) {
        await fsp.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
        await fsp.writeFile(path.join(dir, file), "export const x = 1;\n");
      }
      const terms = (await buildGlossary(dir)).entries.map((e) => e.term);
      assert.ok(terms.includes("site/header.js"), terms.join());
      assert.ok(!terms.some((t) => t.startsWith(".agents") || t.startsWith(".claude")), terms.join());
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it("prefers an exact file name over a partial word match", () => {
    const result = resolveUtterance("userService.ts बदल", glossary, { langHint: "hi-IN" });
    assert.equal(result.ambiguous.length, 0);
    assert.equal(result.matched[0]?.term, "src/userService.ts");
  });

  it("protects code, paths and commands in the utterance", () => {
    const result = resolveUtterance("`getUser` in src/userService.ts ठीक करो", glossary, { langHint: "hi-IN" });
    assert.ok(result.utterance.protected.includes("src/userService.ts"));
    assert.ok(result.utterance.protected.includes("`getUser`"));
  });

  it("does not phonetically match Hindi/Marathi function words to short Latin names", () => {
    // Regression: "मैं" (I) shares the consonant skeleton "mn" with menu, mono, main, min...
    const names = ["menuCSS", "menuJS", "MONO", "BEAT_MIN", "CHANGE_MIN", "HOLD_MIN", "src/main.ts", "src/menu.ts", "src/min.ts"];
    const manual: Glossary = {
      root: "/repo",
      builtAt: 0,
      entries: names.map((term) => ({ term, kind: term.includes("/") ? "file" : "symbol", aliases: [term, ...splitIdentifier(term)], ...(term.includes("/") ? { path: term } : {}) })),
    };
    for (const text of ["मैं English में respond करूँ।", "मैं यह फाइल बदलूँ", "में बदलाव करो", "है क्या हो", "menuCSS बदलो"]) {
      const result = resolveUtterance(text, manual, { langHint: "hi-IN" });
      if (text.startsWith("menuCSS")) {
        assert.equal(result.ambiguous.length, 0, text);
        assert.equal(result.matched[0]?.term, "menuCSS", text);
      } else {
        // menuCSS/menu.ts may still match if the student actually says "menuCSS", but "मैं"/"में" must never trigger it.
        assert.ok(!result.ambiguous.some((a) => a.phrase === "मैं" || a.phrase === "में"), JSON.stringify(result.ambiguous));
        assert.ok(!result.matched.some((m) => m.matched === "मैं" || m.matched === "में"), text + " -> " + JSON.stringify(result.matched));
      }
    }
    const sentence = resolveUtterance("मैं English में respond करूँ।", manual, { langHint: "hi-IN" });
    assert.equal(sentence.ambiguous.length, 0);
    assert.equal(sentence.matched.length, 0);
    assert.equal(sentence.utterance.resolved, "मैं English में respond करूँ।");
  });

  it("caps ambiguity choices to the five closest candidates", () => {
    const manual: Glossary = {
      root: "/repo",
      builtAt: 0,
      entries: Array.from({ length: 9 }, (_, i) => ({
        term: `src/service${i}.ts`,
        kind: "file" as const,
        aliases: ["service", `service ${i}`],
        path: `src/service${i}.ts`,
      })),
    };
    const result = resolveUtterance("service बदल", manual, { langHint: "hi-IN" });
    assert.equal(result.ambiguous.length, 1);
    assert.equal(result.ambiguous[0]!.candidates.length, 5);
  });
});

describe("placeholder protection", () => {
  it("protects code spans, paths, commands, error lines and explicit terms", () => {
    const text = "`getUser` in src/userService.ts fails; npm test shows TypeError: x is not a function; keep getUser";
    const masked = protectText(text, ["getUser", "src/userService.ts"]);
    assert.ok(masked.tokens.length >= 4);
    assert.ok(!masked.masked.includes("src/userService.ts"));
    assert.ok(!masked.masked.includes("npm test"));
    assert.ok(!masked.masked.includes("TypeError:"));
    assert.ok(masked.masked.includes(placeholderFor(0)));
    const restored = restoreText("बदलें " + masked.masked, masked);
    assert.equal(restored, "बदलें " + text);
  });

  it("returns the translated text with placeholders restored", async () => {
    const out = await translateWithProtection("change `getUser` in src/userService.ts", {
      terms: ["getUser", "src/userService.ts"],
      translate: async (masked) => "बदलें " + masked,
    });
    assert.equal(out.usedOriginal, false);
    assert.equal(out.text, "बदलें change `getUser` in src/userService.ts");
  });

  it("discards a translation that lost a placeholder", async () => {
    const out = await translateWithProtection("change src/userService.ts", {
      translate: async () => "बदलें", // dropped every placeholder
    });
    assert.equal(out.usedOriginal, true);
    assert.equal(out.reason, "placeholder_lost");
    assert.equal(out.text, "change src/userService.ts");
  });

  it("discards a translation that duplicated a placeholder", async () => {
    const out = await translateWithProtection("open src/userService.ts", {
      translate: async (masked) => `${masked} ${masked}`,
    });
    assert.equal(out.usedOriginal, true);
    assert.equal(out.reason, "placeholder_lost");
  });

  it("falls back to the original when the translator throws or returns empty text", async () => {
    const threw = await translateWithProtection("hello world", {
      translate: async () => {
        throw new Error("offline");
      },
    });
    assert.equal(threw.usedOriginal, true);
    assert.equal(threw.reason, "translation_failed");
    assert.equal(threw.text, "hello world");
    const empty = await translateWithProtection("hello world", { translate: async () => "   " });
    assert.equal(empty.usedOriginal, true);
    assert.equal(empty.text, "hello world");
  });

  it("restores nothing and keeps the translation when there are no protected spans", async () => {
    const out = await translateWithProtection("hello world", { translate: async () => "नमस्ते दुनिया" });
    assert.deepEqual(out, { text: "नमस्ते दुनिया", usedOriginal: false, protected: [] });
  });
});
