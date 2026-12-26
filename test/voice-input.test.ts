import assert from "node:assert/strict";
import { test } from "node:test";
import { SpeechGate } from "../src/remote/web/voice-input.js";

test("hands-free waits for the speaker and ignores a brief tap", () => {
  const gate = new SpeechGate();
  assert.equal(gate.sample(0.002, 0), "waiting");
  assert.equal(gate.sample(0.08, 200), "waiting");
  assert.equal(gate.sample(0.002, 250), "waiting");
  assert.equal(gate.sample(0.002, 9950), "waiting");
  assert.equal(gate.sample(0.002, 10000), "empty");
});

test("a short pause mid-prompt resets the deadline when speech resumes", () => {
  const gate = new SpeechGate();
  assert.equal(gate.sample(0.04, 2100), "waiting");
  assert.equal(gate.sample(0.04, 2150), "waiting");
  assert.equal(gate.sample(0.04, 2200), "speaking");
  assert.equal(gate.sample(0.001, 3600), "speaking");
  assert.equal(gate.sample(0.03, 3650), "speaking");
  assert.equal(gate.sample(0.001, 5100), "speaking");
  assert.equal(gate.sample(0.001, 5150), "done");
});
