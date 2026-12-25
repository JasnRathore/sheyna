# Demo script (90 seconds)

Sample app: a small Node project whose login check rejects the right password (or accepts an empty one). The tests in the sample app fail until the check is fixed. The same app is used by the benchmark.

1. **(0-10 s)** Open the sample app in the sheyna desktop app. Pick **मराठी** in the composer, toggle **Learn** on.
2. **(10-25 s)** Hold the mic button and say in Marathi: "login ची फाइल बदल" (fix the failing login check in `src/auth.js`). Release. The transcript appears in the composer and can be edited.
3. **(25-40 s)** A plan card appears in Marathi naming `src/auth.js` ("No files change until you say yes"). Show that the file is still untouched. Click **होय / Yes**.
4. **(40-55 s)** The agent runs through the existing `exec` code tool, edits `src/auth.js`, runs `npm test`, and the tests turn green. Show the tool step and result.
5. **(55-70 s)** The result card shows the diff and a short explanation in Marathi; it reads the 2-3 sentence summary aloud (no code read aloud).
6. **(70-82 s)** Click **Teach me about this change**. Answer the question (by typing or mic). Show the hint first, then "Show the explanation"; mention there are no scores and Skip is always available.
7. **(82-90 s)** Show **Undo this change** restores the file in one click, then close with one benchmark result (from `docs/BENCHMARK.md`).

If Marathi TTS is unavailable on the demo machine, the summary is still shown as text and the flow continues.
