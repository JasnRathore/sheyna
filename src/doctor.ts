import { envVar } from "./env.js";
import { ChatClient, describeApiError } from "./openai-compat.js";
import { getConfigPaths, loadConfig, resolveProvider, type ResolvedProvider } from "./config.js";
import { buildModelCatalog, pickDefaultModel, type ModelInfo } from "./providers.js";

const identity = (s: string): string => s;
const paint = { green: identity, yellow: identity, red: identity, dim: identity, bold: identity };

export type CheckStatus = "ok" | "warn" | "fail" | "skip";

export interface DoctorCheck {
  name: string;
  status: CheckStatus;
  detail: string;
  ms?: number;
}

const PING_PROMPT = "This is a connectivity check from sheyna. Reply with exactly one word: pong";

export interface DoctorOptions {
  provider: ResolvedProvider | null;
  client: ChatClient | null;
  /** Requested model; empty picks the provider default. */
  model: string;
  /** Also send one short message and inspect the reply stream. */
  ping: boolean;
  nodeVersion?: string;
  signal?: AbortSignal;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function chunkKind(data: string): string {
  if (data === "[DONE]") return "[DONE]";
  try {
    const json: unknown = JSON.parse(data);
    if (json !== null && typeof json === "object") {
      const obj = json as Record<string, unknown>;
      if (obj["error"] !== undefined) return "error";
      const choices = obj["choices"];
      if (Array.isArray(choices) && choices.length === 0) return obj["usage"] !== undefined ? "usage" : "empty";
      const choice = Array.isArray(choices) && choices[0] !== null && typeof choices[0] === "object" ? (choices[0] as Record<string, unknown>) : null;
      if (choice !== null && choice["finish_reason"] !== null && choice["finish_reason"] !== undefined) return "finish";
      if (choice !== null && choice["delta"] !== null && typeof choice["delta"] === "object") {
        const delta = choice["delta"] as Record<string, unknown>;
        if (typeof delta["content"] === "string") return "content";
        if (delta["reasoning_content"] !== undefined || delta["reasoning"] !== undefined) return "reasoning";
        return "delta";
      }
      return "chunk";
    }
  } catch {
    /* not JSON */
  }
  return "raw";
}

export async function runDoctor(opts: DoctorOptions): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const add = (name: string, status: CheckStatus, detail: string, ms?: number): void => {
    checks.push(ms === undefined ? { name, status, detail } : { name, status, detail, ms });
  };

  const nodeVersion = opts.nodeVersion ?? process.versions.node;
  const major = Number(nodeVersion.split(".")[0]);
  if (Number.isFinite(major) && major >= 20) add("node", "ok", "Node " + nodeVersion);
  else add("node", "fail", "Node " + nodeVersion + " is too old; sheyna needs Node 20 or newer");

  const { provider, client } = opts;
  if (provider === null || client === null) {
    add("provider", "fail", 'no provider configured. Set SARVAM_API_KEY, or SHEYNA_BASE_URL and SHEYNA_API_KEY, or run "sheyna" once to set one up');
    for (const name of ["models", "model", "stream"]) add(name, "skip", "needs a provider");
    return checks;
  }
  add(
    "provider",
    "ok",
    `${provider.name} - ${provider.kind === "sarvam" ? "Sarvam AI" : provider.baseUrl} (from ${provider.source === "env" ? "environment" : "config"}; key ${provider.apiKey.length > 0 ? "set" : "not set"})`,
  );

  const modelsStart = Date.now();
  let models: ModelInfo[];
  let listed = true;
  try {
    models = await client.listModels(opts.signal);
    if (models.length === 0) {
      listed = false;
      add("models", "warn", "the provider returned no models; add a model id to the profile or pass --model", Date.now() - modelsStart);
    } else {
      const shown = models.slice(0, 6).map((m) => m.id).join(", ");
      add("models", "ok", `${models.length} model${models.length === 1 ? "" : "s"}: ${shown}${models.length > 6 ? ", ..." : ""}`, Date.now() - modelsStart);
    }
  } catch (err) {
    listed = false;
    models = buildModelCatalog(provider.kind, [], provider.models);
    add("models", "fail", describeApiError(err).split("\n")[0] ?? messageOf(err), Date.now() - modelsStart);
  }

  const model = opts.model.trim().length > 0 ? opts.model.trim() : (pickDefaultModel(provider.kind, models) ?? "");
  if (model.length === 0) {
    add("model", "fail", "no model selected; pass --model <id> or set SHEYNA_MODEL");
  } else {
    const known = models.find((m) => m.id === model);
    if (known !== undefined) {
      const ctx = known.contextWindow !== undefined ? `, ${Math.round(known.contextWindow / 1000)}k context` : "";
      add("model", "ok", `${model}${ctx}`);
    } else if (listed) {
      add("model", "warn", `${model} is not in the provider's model list; it will be sent as-is`);
    } else {
      add("model", "ok", `${model} (model list unavailable; will be sent as-is)`);
    }
  }

  if (!opts.ping) {
    add("stream", "skip", 'not tested. Run "sheyna doctor --ping" to send one short message (uses a few tokens)');
    return checks;
  }
  if (model.length === 0) {
    add("stream", "skip", "needs a model");
    return checks;
  }

  try {
    const started = Date.now();
    const kinds = new Set<string>();
    let events = 0;
    const result = await client.streamCompletion({
      messages: [{ role: "user", content: PING_PROMPT }],
      model,
      ...(opts.signal ? { signal: opts.signal } : {}),
      onRawEvent: (_eventName, data) => {
        events++;
        kinds.add(chunkKind(data));
      },
      ...(provider.kind === "sarvam" ? { sessionId: "sheyna-doctor" } : {}),
    });
    const ms = Date.now() - started;
    const reply = result.text.trim();
    if (reply.length === 0) {
      add("stream", "fail", "the stream finished without any text (" + events + " events: " + [...kinds].join(", ") + ")", ms);
    } else {
      add("stream", "ok", events + " events (" + [...kinds].join(", ") + ")", ms);
      if (/pong/i.test(reply)) add("reply", "ok", "got " + JSON.stringify(reply.slice(0, 40)));
      else add("reply", "warn", 'expected "pong" but got ' + JSON.stringify(reply.slice(0, 60)));
    }
    if (result.stopReason === "end_turn") add("stop reason", "ok", "end_turn");
    else add("stop reason", "warn", "got " + JSON.stringify(result.stopReason) + " instead of end_turn");
    if (result.usage !== null) {
      add("usage", "ok", `${result.usage.promptTokens} input, ${result.usage.completionTokens} output tokens`);
    } else {
      add("usage", "warn", "no token usage in the stream; /usage will stay blank until the provider reports it");
    }
  } catch (err) {
    add("stream", "fail", describeApiError(err, { models }).split("\n").join(" "));
  }
  return checks;
}

export function doctorExitCode(checks: DoctorCheck[]): number {
  return checks.some((c) => c.status === "fail") ? 1 : 0;
}

export function formatDoctor(checks: DoctorCheck[]): string {
  const icon: Record<CheckStatus, string> = {
    ok: paint.green("\u2713"),
    warn: paint.yellow("!"),
    fail: paint.red("\u2717"),
    skip: paint.dim("-"),
  };
  const width = Math.max(...checks.map((c) => c.name.length));
  const lines = checks.map(
    (c) => "  " + icon[c.status] + " " + c.name.padEnd(width) + "  " + c.detail + (c.ms !== undefined ? paint.dim(" (" + c.ms + " ms)") : ""),
  );
  const fails = checks.filter((c) => c.status === "fail").length;
  const warns = checks.filter((c) => c.status === "warn").length;
  const summary =
    fails > 0
      ? paint.red(fails + " problem" + (fails === 1 ? "" : "s") + " found.")
      : warns > 0
        ? paint.yellow("Works, with " + warns + " warning" + (warns === 1 ? "" : "s") + ".")
        : paint.green("All checks passed.");
  return [paint.bold("sheyna doctor"), "", ...lines, "", summary].join("\n") + "\n";
}

/** Entry point for the "sheyna doctor" subcommand. Returns the process exit code. */
export async function runDoctorCommand(ping: boolean, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const paths = getConfigPaths(env);
  const stored = await loadConfig(paths);
  const provider = resolveProvider(env, stored);
  let checks: DoctorCheck[];
  try {
    if (provider === null) {
      checks = await runDoctor({ provider: null, client: null, model: "", ping, signal: AbortSignal.timeout(60_000) });
    } else {
      const client = new ChatClient({
        baseUrl: provider.baseUrl,
        kind: provider.kind,
        ...(provider.apiKey.length > 0 ? { apiKey: provider.apiKey } : {}),
        env,
      });
      const requested = envVar(env, "MODEL")?.trim() || provider.model?.trim() || "";
      checks = await runDoctor({
        provider,
        client,
        model: requested,
        ping,
        signal: AbortSignal.timeout(60_000),
      });
    }
  } catch (err) {
    checks = [{ name: "doctor", status: "fail", detail: describeApiError(err) }];
  }
  process.stdout.write(formatDoctor(checks));
  return doctorExitCode(checks);
}
