import assert from "node:assert/strict";
import { test } from "node:test";
import { productsInCategory, searchProducts } from "../src/search.js";

test("searchProducts ignores case", () => {
  assert.deepEqual(searchProducts("book").map((p) => p.name), ["Notebook"]);
  assert.deepEqual(searchProducts("PEN").map((p) => p.name), ["Pen"]);
});

test("productsInCategory returns only that category", () => {
  assert.deepEqual(productsInCategory("stationery").map((p) => p.name), ["Notebook", "Pen"]);
});
