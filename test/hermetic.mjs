// Preloaded by `npm test` / `npm run test:unit`. Keeps automated runs from
// touching a real provider account or the user's real config directory.
process.env.SHEYNA_TEST = "1";
process.env.NODE_ENV ??= "test";
