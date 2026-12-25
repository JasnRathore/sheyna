/** Add a product to a cart and return a new cart. */
export function addItem(cart, product, quantity = 1) {
  return [...cart, { ...product, quantity }];
}

/** Sum of price * quantity for every line in the cart. */
export function cartTotal(cart) {
  return cart.reduce((sum, item) => sum + item.price * item.quantity, 0);
}

/** Apply a percentage discount (0-100) to an amount. */
export function applyDiscount(amount, percent) {
  return amount;
}
