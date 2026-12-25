import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { ApiError, ChatClient, parseUsage } from "../src/openai-compat.js";
import {
  DEFAULT_SARVAM_MODEL,
  SARVAM_BASE_URL,
  SARVAM_MODELS,
  buildModelCatalog,
  effortForModel,
  modelInfoOf,
  pickDefaultModel,
  presetFor,
  sarvamModelSpec,
} from "../src/providers.js";
import { startFakeChat } from "./fake-chat.js";

async function rawServer(handler: http.RequestListener): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

describe("Sarvam preset and model catalogue", () => {
  it("ships Sarvam as the built-in provider with its V2 base URL", () => {
    const preset = presetFor("sarvam");
    assert.equal(preset.defaultBaseUrl, SARVAM_BASE_URL);
    assert.equal(SARVAM_BASE_URL, "https://api.sarvam.ai/v2");
    assert.equal(preset.envKey, "SARVAM_API_KEY");
    assert.equal(preset.keyOptional, false);
  });

  it("lists the current Sarvam chat models with metadata and picks sarvam-105b by default", () => {
    const ids = SARVAM_MODELS.map((m) => m.id);
    for (const expected of [
      "sarvam-105b",
      "sarvam-105b-conversations",
      "glm5.3",
      "glm5.3-flash",
      "gemma4",
      "deepseekv4.1-flash-1017",
      "deepseekv4.1-flash-1214",
      "deepseekv4-pro",
      "kimi-k3.1-pro",
      "qwen38-27b",
    ]) {
      assert.ok(ids.includes(expected), "missing " + expected);
    }
    assert.equal(pickDefaultModel("sarvam", SARVAM_MODELS), DEFAULT_SARVAM_MODEL);
    assert.equal(DEFAULT_SARVAM_MODEL, "sarvam-105b");
    assert.equal(sarvamModelSpec("sarvam-105b")?.contextWindow, 128_000);
    assert.equal(sarvamModelSpec("glm5.3-flash")?.supportsImages, true);
    assert.equal(sarvamModelSpec("sarvam-105b")?.supportsImages, false);
    assert.equal(pickDefaultModel("openai-compatible", [{ id: "gpt-x" }]), "gpt-x");
  });

  it("maps effort levels to the closest level each model accepts", () => {
    const sarvam = modelInfoOf(buildModelCatalog("sarvam", []), "sarvam-105b");
    assert.equal(effortForModel("low", sarvam), "low");
    assert.equal(effortForModel("medium", sarvam), "medium");
    assert.equal(effortForModel("high", sarvam), "high");
    const glm = modelInfoOf(buildModelCatalog("sarvam", []), "glm5.3");
    assert.equal(effortForModel("low", glm), "low");
    assert.equal(effortForModel("medium", glm), "high");
    assert.equal(effortForModel("high", glm), "high");
    const conversations = modelInfoOf(buildModelCatalog("sarvam", []), "sarvam-105b-conversations");
    assert.equal(conversations?.reasoning, undefined);
    assert.equal(effortForModel("high", undefined), "high", "generic compatible models receive the level unchanged");
  });

  it("enriches fetched models with built-in metadata and keeps manual ids", () => {
    const catalog = buildModelCatalog("sarvam", [{ id: "glm5.3-flash", name: "GLM 5.3 Flash" }], ["custom-id"]);
    const glm = modelInfoOf(catalog, "glm5.3-flash");
    assert.equal(glm?.contextWindow, 1_048_576);
    assert.equal(glm?.supportsImages, true);
    assert.ok(modelInfoOf(catalog, "custom-id"));
  });
});

describe("ChatClient", () => {
  it("sends Sarvam headers, session affinity, max_tokens and reasoning_effort", async () => {
    const fake = await startFakeChat([{ text: "Hello.", thinking: "hidden reasoning" }]);
    try {
      const client = new ChatClient({ baseUrl: fake.url, kind: "sarvam", apiKey: "sk_sarvam_test" });
      const deltas: string[] = [];
      const result = await client.streamCompletion({
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: "hi" },
        ],
        model: "sarvam-105b",
        sessionId: "conv-affinity-1",
        maxTokens: 4096,
        reasoningEffort: "medium",
        onTextDelta: (d) => deltas.push(d),
      });
      assert.equal(result.text, "Hello.");
      assert.equal(deltas.join(""), "Hello.", "reasoning_content is not mixed into prose");
      assert.equal(result.stopReason, "end_turn");
      assert.ok(result.usage !== null && result.usage.totalTokens > 0);
      const request = fake.completions()[0]!;
      assert.equal(request.headers.authorization, "Bearer sk_sarvam_test");
      assert.equal(request.headers["api-subscription-key"], "sk_sarvam_test");
      assert.equal(request.headers["x-session-affinity"], "conv-affinity-1");
      assert.equal(request.body.model, "sarvam-105b");
      assert.equal(request.body.max_tokens, 4096);
      assert.equal(request.body.reasoning_effort, "medium");
      assert.equal(request.body.stream, true);
      assert.deepEqual(request.body.stream_options, { include_usage: true });
      assert.deepEqual(request.body.messages, [
        { role: "system", content: "sys" },
        { role: "user", content: "hi" },
      ]);
    } finally {
      await fake.close();
    }
  });

  it("does not send x-session-affinity to generic OpenAI-compatible endpoints", async () => {
    const fake = await startFakeChat([{ text: "ok" }]);
    try {
      const client = new ChatClient({ baseUrl: fake.url, apiKey: "sk-generic" });
      await client.streamCompletion({
        messages: [{ role: "user", content: "hi" }],
        model: "gpt-x",
        sessionId: "conv-1",
      });
      const request = fake.completions()[0]!;
      assert.equal(request.headers["x-session-affinity"], undefined);
      assert.equal(request.headers["api-subscription-key"], undefined);
      assert.equal(request.headers.authorization, "Bearer sk-generic");
      assert.equal(request.body.max_tokens, undefined);
      assert.equal(request.body.reasoning_effort, undefined);
    } finally {
      await fake.close();
    }
  });

  it("lists Sarvam models from the V2 shape, skips non-chat models and keeps built-in metadata", async () => {
    const server = await rawServer((req, res) => {
      if (req.method === "GET" && req.url === "/v2/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              { id: "sarvam-105b", object: "model", type: "chat", display_name: "Sarvam 105B", context_length: 128000 },
              { id: "glm5.3-flash", object: "model", type: "chat", display_name: "GLM 5.3 Flash", context_length: 1048576 },
              { id: "embeddinggemma-2", object: "model", type: "embedding", display_name: "EmbeddingGemma 2" },
              { id: "sarvam-prism", object: "model", type: "decision", display_name: "Sarvam Prism" },
            ],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    try {
      const client = new ChatClient({ baseUrl: server.url + "/v2", kind: "sarvam", apiKey: "sk_sarvam_test" });
      const models = await client.listModels();
      assert.deepEqual(models.map((m) => m.id), ["sarvam-105b", "glm5.3-flash"]);
      assert.equal(models[1]?.supportsImages, true);
      assert.equal(models[1]?.reasoning?.efforts.includes("high"), true);
    } finally {
      await server.close();
    }
  });

  it("parses a non-streaming JSON chat completion response", async () => {
    const server = await rawServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-1",
          object: "chat.completion",
          model: "test-model",
          choices: [{ index: 0, message: { role: "assistant", content: "Plain reply." }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
        }),
      );
    });
    try {
      const client = new ChatClient({ baseUrl: server.url });
      const deltas: string[] = [];
      const result = await client.streamCompletion({
        messages: [{ role: "user", content: "hi" }],
        model: "test-model",
        onTextDelta: (d) => deltas.push(d),
      });
      assert.equal(result.text, "Plain reply.");
      assert.equal(result.stopReason, "end_turn");
      assert.equal(result.usage?.totalTokens, 13);
      assert.deepEqual(deltas, ["Plain reply."]);
    } finally {
      await server.close();
    }
  });

  it("maps HTTP errors to ApiError kinds", async () => {
    const server = await rawServer(async (req, res) => {
      if (req.url?.endsWith("/models")) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Invalid API key", type: "authentication_error", code: "invalid_api_key_error" } }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { model?: string };
      const body = parsed.model === "rate" ? "rate" : parsed.model === "missing-model" ? "missing-model" : "boom";
      if (body === "rate") {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "3" });
        res.end(JSON.stringify({ error: { message: "Too many requests" } }));
      } else if (body === "missing-model") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "model not found", type: "not_found_error", code: "not_found_error" } }));
      } else {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "server error" } }));
      }
    });
    try {
      const client = new ChatClient({ baseUrl: server.url, apiKey: "bad" });
      await assert.rejects(
        () => client.listModels(),
        (err: unknown) => err instanceof ApiError && err.kind === "auth" && err.status === 401,
      );
      await assert.rejects(
        () => client.streamCompletion({ messages: [{ role: "user", content: "hi" }], model: "rate" }),
        (err: unknown) => err instanceof ApiError && err.kind === "rate_limit" && err.status === 429 && typeof err.retryAfterMs === "number",
      );
      await assert.rejects(
        () => client.streamCompletion({ messages: [{ role: "user", content: "hi" }], model: "missing-model" }),
        (err: unknown) => err instanceof ApiError && err.kind === "model_unavailable" && err.status === 404,
      );
      await assert.rejects(
        () => client.streamCompletion({ messages: [{ role: "user", content: "hi" }], model: "boom" }),
        (err: unknown) => err instanceof ApiError && err.kind === "http" && err.status === 500,
      );
    } finally {
      await server.close();
    }
  });

  it("surfaces an error payload inside an SSE stream", async () => {
    const fake = await startFakeChat([{ streamError: { type: "server_error", message: "upstream failed" } }]);
    try {
      const client = new ChatClient({ baseUrl: fake.url });
      await assert.rejects(
        () => client.streamCompletion({ messages: [{ role: "user", content: "hi" }], model: "m" }),
        (err: unknown) => err instanceof ApiError && err.kind === "stream" && /upstream failed/.test(err.message),
      );
    } finally {
      await fake.close();
    }
  });

  it("refuses non-loopback endpoints in hermetic test runs", () => {
    assert.throws(
      () => new ChatClient({ baseUrl: "https://api.sarvam.ai/v2", apiKey: "sk", env: { SHEYNA_TEST: "1" } }),
      (err: unknown) => err instanceof ApiError && err.kind === "network" && /Refusing to contact/.test(err.message),
    );
  });

  it("parses token usage variants including reasoning and cached tokens", () => {
    assert.equal(parseUsage(null), null);
    assert.equal(parseUsage({}), null);
    assert.deepEqual(parseUsage({ prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }), {
      promptTokens: 10,
      completionTokens: 4,
      totalTokens: 14,
    });
    assert.deepEqual(
      parseUsage({
        input_tokens: 100,
        output_tokens: 20,
        prompt_tokens_details: { cached_tokens: 60 },
        completion_tokens_details: { reasoning_tokens: 8 },
      }),
      {
        promptTokens: 100,
        completionTokens: 20,
        totalTokens: 120,
        reasoningTokens: 8,
        cachedPromptTokens: 60,
      },
    );
  });
});
