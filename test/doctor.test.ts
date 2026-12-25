import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ChatClient } from "../src/openai-compat.js";
import { doctorExitCode, formatDoctor, runDoctor, type DoctorCheck } from "../src/doctor.js";
import type { ResolvedProvider } from "../src/config.js";
import { startFakeChat } from "./fake-chat.js";

const KEY = "sk-test-key";
const find = (checks: DoctorCheck[], name: string): DoctorCheck | undefined => checks.find((c) => c.name === name);

function providerFor(baseUrl: string, apiKey = KEY): ResolvedProvider {
  return {
    name: "environment",
    savedName: null,
    kind: "openai-compatible",
    baseUrl,
    apiKey,
    models: [],
    source: "env",
  };
}

describe("runDoctor", () => {
  it("fails fast and skips the rest when there is no provider", async () => {
    const checks = await runDoctor({ provider: null, client: null, model: "", ping: false });
    assert.equal(find(checks, "provider")?.status, "fail");
    assert.equal(find(checks, "models")?.status, "skip");
    assert.equal(doctorExitCode(checks), 1);
  });

  it("checks the provider and models without sending a message by default", async () => {
    const fake = await startFakeChat([]);
    try {
      const provider = providerFor(fake.url);
      const client = new ChatClient({ baseUrl: fake.url, apiKey: KEY });
      const checks = await runDoctor({ provider, client, model: "", ping: false });
      assert.equal(find(checks, "provider")?.status, "ok");
      assert.equal(find(checks, "models")?.status, "ok");
      assert.match(find(checks, "models")?.detail ?? "", /fake-large/);
      assert.equal(find(checks, "model")?.status, "ok");
      assert.match(find(checks, "model")?.detail ?? "", /fake-large/);
      assert.equal(find(checks, "stream")?.status, "skip");
      assert.equal(fake.completions().length, 0, "no completion was requested");
      assert.equal(doctorExitCode(checks), 0);
    } finally {
      await fake.close();
    }
  });

  it("reports a rejected API key as a failed models check", async () => {
    const fake = await startFakeChat([], { apiKeys: ["sk-good"] });
    try {
      const provider = providerFor(fake.url, "sk-wrong");
      const client = new ChatClient({ baseUrl: fake.url, apiKey: "sk-wrong" });
      const checks = await runDoctor({ provider, client, model: "test-model", ping: true });
      assert.equal(find(checks, "models")?.status, "fail");
      assert.equal(find(checks, "stream")?.status, "fail");
      assert.equal(doctorExitCode(checks), 1);
    } finally {
      await fake.close();
    }
  });

  it("--ping sends one message, inspects the stream and reports tokens", async () => {
    const fake = await startFakeChat([{ text: "pong", usage: { prompt_tokens: 12, completion_tokens: 1, total_tokens: 13 } }]);
    try {
      const provider = providerFor(fake.url);
      const client = new ChatClient({ baseUrl: fake.url, apiKey: KEY });
      const checks = await runDoctor({ provider, client, model: "", ping: true });
      assert.equal(find(checks, "stream")?.status, "ok");
      assert.equal(find(checks, "reply")?.status, "ok");
      assert.equal(find(checks, "usage")?.status, "ok");
      assert.match(find(checks, "usage")?.detail ?? "", /12 input, 1 output/);
      assert.equal(find(checks, "stop reason")?.status, "ok");
      assert.equal(fake.completions().length, 1);
      assert.equal(doctorExitCode(checks), 0);
    } finally {
      await fake.close();
    }
  });

  it("warns when the stream has no usage report", async () => {
    const fake = await startFakeChat([{ text: "pong", omitUsage: true }]);
    try {
      const provider = providerFor(fake.url);
      const client = new ChatClient({ baseUrl: fake.url, apiKey: KEY });
      const checks = await runDoctor({ provider, client, model: "", ping: true });
      assert.equal(find(checks, "stream")?.status, "ok");
      assert.equal(find(checks, "usage")?.status, "warn");
      assert.equal(doctorExitCode(checks), 0, "warnings alone do not fail the run");
    } finally {
      await fake.close();
    }
  });

  it("fails the stream check when the reply has no text", async () => {
    const fake = await startFakeChat([{ text: "" }]);
    try {
      const provider = providerFor(fake.url);
      const client = new ChatClient({ baseUrl: fake.url, apiKey: KEY });
      const checks = await runDoctor({ provider, client, model: "", ping: true });
      assert.equal(find(checks, "stream")?.status, "fail");
      assert.equal(doctorExitCode(checks), 1);
    } finally {
      await fake.close();
    }
  });
});

describe("formatDoctor", () => {
  it("lists every check and ends with a summary", () => {
    const text = formatDoctor([
      { name: "node", status: "ok", detail: "Node 22" },
      { name: "stream", status: "warn", detail: "slow", ms: 1200 },
    ]);
    assert.match(text, /sheyna doctor/);
    assert.match(text, /node\s+Node 22/);
    assert.match(text, /\(1200 ms\)/);
    assert.match(text, /Works, with 1 warning\./);
    assert.match(formatDoctor([{ name: "a", status: "fail", detail: "x" }]), /1 problem found\./);
  });
});
