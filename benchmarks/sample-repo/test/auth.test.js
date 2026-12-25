import assert from "node:assert/strict";
import { test } from "node:test";
import { canLogin, findUser } from "../src/auth.js";

test("a known user with the right password can log in", () => {
  assert.equal(canLogin("student", "s3cret"), true);
  assert.equal(canLogin("teacher", "teach123"), true);
});

test("a wrong password is rejected", () => {
  assert.equal(canLogin("student", "wrong"), false);
  assert.equal(canLogin("student", ""), false);
});

test("an unknown user is rejected", () => {
  assert.equal(canLogin("nobody", "s3cret"), false);
});

test("findUser finds a user by name", () => {
  assert.equal(findUser("teacher").role, "teacher");
  assert.equal(findUser("nobody"), undefined);
});
