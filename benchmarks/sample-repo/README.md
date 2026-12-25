# shop-sample

A tiny shop app used by the sheyna voice demo and benchmark.

- `src/auth.js` — users and the login check
- `src/cart.js` — cart items, totals and discounts
- `src/format.js` — rupee formatting and slugs
- `src/validate.js` — email and phone checks
- `src/search.js` — product search and categories

Run the tests with `npm test`. The login check currently accepts a known username without checking the password, so `test/auth.test.js` fails until it is fixed.
