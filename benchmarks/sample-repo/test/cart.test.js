import assert from "node:assert/strict";
import { test } from "node:test";
import { addItem, applyDiscount, cartTotal } from "../src/cart.js";

test("addItem returns a new cart with the product", () => {
  const cart = [];
  const next = addItem(cart, { name: "Pen", price: 10 }, 2);
  assert.equal(cart.length, 0);
  assert.equal(next.length, 1);
  assert.equal(next[0].quantity, 2);
});

test("cartTotal sums price times quantity", () => {
  assert.equal(cartTotal([{ price: 10, quantity: 3 }, { price: 60, quantity: 1 }]), 90);
});

test("applyDiscount applies a percentage discount", () => {
  assert.equal(applyDiscount(200, 10), 180);
});
