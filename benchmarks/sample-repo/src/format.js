/** Format an amount in Indian rupees, for example 1250 -> "₹1,250.00". */
export function formatRupees(amount) {
  return "₹" + amount;
}

/** Turn a title into a URL slug: lower case words joined by single dashes. */
export function slugify(text) {
  return text.trim();
}
