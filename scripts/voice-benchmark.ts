/**
 * Voice benchmark runner (see docs/BENCHMARK.md).
 *
 * Usage:
 *   npm run benchmark:voice -- [--provider sarvam] [--model sarvam-105b]
 *     [--languages hi-IN,mr-IN] [--routes native,english] [--limit 5] [--tasks 01-login-password]
 *
 * Requires `npm run build` first and a saved provider profile (or env provider).
 * Writes benchmarks/results/voice-<timestamp>.json and prints a Markdown table.
 */
import { spawnSync } from "node:child_process";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getConfigPaths, loadConfig, resolveProvider } from "../src/config.js";
import { ChatClient } from "../src/openai-compat.js";
import { createGlossaryCache } from "../src/voice/glossary.js";
import { requestIntent } from "../src/voice/intent.js";
import { resolveUtterance } from "../src/voice/match.js";
import { resolveModelProfile, routeUtterance } from "../src/voice/router.js";
import { createSarvamSpeech, resolveSarvamKey } from "../src/voice/sarvam-speech.js";
import { isLang, type Lang } from "../src/voice/types.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const cliPath = path.join(repoRoot, "dist", "cli.js");
const sampleRepo = path.join(repoRoot, "benchmarks", "sample-repo");
const tasksPath = path.join(repoRoot, "benchmarks", "tasks.json");
const resultsDir = path.join(repoRoot, "benchmarks", "results");

type Task = { id: string; prompt: Record<Lang, string>; files: string[]; test: string };
type Route = "native" | "english";

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf("--" + name);
  return at >= 0 && process.argv[at + 1] !== undefined ? process.argv[at + 1]! : fallback;
}

const modelArg = arg("model", "");
const providerName = arg("provider", "");
const languages = arg("languages", "hi-IN,mr-IN").split(",").filter((v): v is Lang => isLang(v));
const routes = arg("routes", "native,english").split(",").filter((v): v is Route => v === "native" || v === "english");
const taskFilter = arg("tasks", "").split(",").filter((v) => v.length > 0);
const limit = Number(arg("limit", "0"));

const stored = await loadConfig(getConfigPaths());
const env: NodeJS.ProcessEnv = { ...process.env };
if (providerName.length > 0) env.SHEYNA_PROVIDER = providerName;
if (modelArg.length > 0) env.SHEYNA_MODEL = modelArg;
const provider = resolveProvider(env, stored);
if (provider === null) {
  console.error("No provider configured. Save a provider profile in sheyna first (Settings > Providers), then rerun.");
  process.exit(1);
}
const model = modelArg.length > 0 ? modelArg : provider.model ?? "";
if (model.length === 0) {
  console.error("No model selected. Pass --model <id>.");
  process.exit(1);
}
const client = new ChatClient({ baseUrl: provider.baseUrl, apiKey: provider.apiKey, kind: provider.kind });
const voiceComplete = async (messages: Parameters<ChatClient["streamCompletion"]>[0]["messages"], signal?: AbortSignal): Promise<string> => {
  const result = await client.streamCompletion({ messages, model, sessionId: "voice-benchmark", ...(signal ? { signal } : {}) });
  return result.text;
};
const sarvamKey = resolveSarvamKey(process.env, stored);
const sarvam = sarvamKey.length > 0 ? createSarvamSpeech({ apiKey: sarvamKey }) : null;
const translate = sarvam !== null ? async (text: string, o: { from: Lang; to: Lang }) => (await sarvam.translate(text, o)).text : undefined;

const tasks = JSON.parse(await fsp.readFile(tasksPath, "utf8")) as Task[];
const selected = tasks.filter((t) => (taskFilter.length === 0 || taskFilter.some((f) => t.id === f || t.id.startsWith(f)))).slice(0, limit > 0 ? limit : undefined);

type Row = {
  task: string;
  lang: Lang;
  route: Route;
  model: string;
  intentOk: boolean;
  intentFiles: string[];
  resolvedFiles: boolean;
  testsPassed: boolean;
  ms: number;
  error?: string;
};

const rows: Row[] = [];
for (const task of selected) {
  for (const lang of languages) {
    for (const route of routes) {
      const prompt = task.prompt[lang];
      const started = Date.now();
      const work = await fsp.mkdtemp(path.join(os.tmpdir(), "sheyna-bench-"));
      const row: Row = { task: task.id, lang, route, model, intentOk: false, intentFiles: [], resolvedFiles: false, testsPassed: false, ms: 0 };
      try {
        await fsp.cp(sampleRepo, work, { recursive: true });
        const glossary = createGlossaryCache(work);
        const g = await glossary.get();
        const utterance = resolveUtterance(prompt, g, { langHint: lang }).utterance;
        const profile = resolveModelProfile({ provider: provider.name, model, providerKind: provider.kind, routes: { [`${provider.name}/${model}`]: route } });
        const t = translate !== undefined && route === "english" && lang !== "en-IN"
          ? async (text: string, o: { from: Lang; to: Lang }) => translate(text, o)
          : route === "english" && lang === "en-IN"
            ? async (text: string) => text
            : undefined;
        const routed = await routeUtterance(utterance, profile, t);
        const vocabulary = g.entries.filter((e) => e.kind === "file" || e.kind === "symbol").map((e) => e.term).slice(0, 400);
        try {
          const { intent } = await requestIntent(voiceComplete, { text: utterance.resolved, original: prompt, lang, vocabulary });
          row.intentOk = true;
          row.intentFiles = intent.files;
          row.resolvedFiles = intent.files.some((f) => task.files.some((want) => f === want || f.endsWith("/" + want)));
        } catch (err) {
          row.error = "intent: " + (err instanceof Error ? err.message : String(err));
        }
        const cli = spawnSync(
          process.execPath,
          [cliPath, "--provider", provider.name, "-m", model, "--mode", "auto", "--no-session", routed.text],
          { cwd: work, encoding: "utf8", timeout: 240_000, env: { ...process.env, SHEYNA_NOTIFY: "off" } },
        );
        const test = spawnSync(task.test, { cwd: work, encoding: "utf8", shell: true, timeout: 60_000 });
        row.testsPassed = cli.status === 0 && test.status === 0;
        if (!row.testsPassed && row.error === undefined) row.error = (cli.stderr || test.stderr || "").replace(/\x1b\[[0-9;]*m/g, "").trim().split("\n").slice(-3).join(" | ").slice(0, 300);
      } catch (err) {
        row.error = err instanceof Error ? err.message : String(err);
      } finally {
        row.ms = Date.now() - started;
        await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
      }
      rows.push(row);
      console.log(`${row.task} ${lang} ${route} tests=${row.testsPassed} intent=${row.intentOk} files=${row.resolvedFiles} ${row.ms}ms${row.error ? " · " + row.error : ""}`);
    }
  }
}

await fsp.mkdir(resultsDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outFile = path.join(resultsDir, `voice-${stamp}.json`);
await fsp.writeFile(outFile, JSON.stringify({ model, provider: provider.name, startedAt: stamp, rows }, null, 2) + "\n", "utf8");

const pct = (n: number, d: number) => (d === 0 ? "0%" : Math.round((n / d) * 100) + "%");
for (const route of routes) {
  const set = rows.filter((r) => r.route === route);
  const pass = set.filter((r) => r.testsPassed).length;
  const files = set.filter((r) => r.resolvedFiles).length;
  const avgMs = set.length === 0 ? 0 : Math.round(set.reduce((a, r) => a + r.ms, 0) / set.length);
  console.log(`ROUTE ${route}: tests ${pass}/${set.length} (${pct(pass, set.length)}), file resolution ${files}/${set.length} (${pct(files, set.length)}), avg ${avgMs}ms`);
}
console.log(`Results: ${outFile}`);
