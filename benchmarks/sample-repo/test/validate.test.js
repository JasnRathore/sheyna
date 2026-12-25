import assert from "node:assert/strict";
import { test } from "node:test";
import { isValidEmail, isValidPhone } from "../src/validate.js";

test("isValidEmail accepts normal addresses and rejects bad ones", () => {
  assert.equal(isValidEmail("student@example.com"), true);
  assert.equal(isValidEmail("not-an-email"), false);
  assert.equal(isValidEmail("name@"), false);
});

test("isValidPhone accepts 10 digit numbers, with or without +91", () => {
  assert.equal(isValidPhone("9876543210"), true);
  assert.equal(isValidPhone("+919876543210"), true);
  assert.equal(isValidPhone("12345"), false);
  assert.equal(isValidPhone("phone"), false);
});
