import assert from "node:assert/strict";
import { test } from "node:test";
import { formatRupees, slugify } from "../src/format.js";

test("formatRupees formats an amount with two decimals", () => {
  assert.equal(formatRupees(1250), "₹1,250.00");
});

test("slugify joins lower case words with single dashes", () => {
  assert.equal(slugify("  My First Notebook  "), "my-first-notebook");
});
