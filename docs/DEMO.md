# Demo script (60 seconds)

Sample app: a small Node project whose login check rejects the right password (or accepts an empty one). The tests in the sample app fail until the check is fixed.

1. **(0-10 s)** Open the sample app in the sheyna desktop app. Keep the voice language on **Auto** (or pick मराठी / हिन्दी).
2. **(10-25 s)** Hold the mic button and say in Marathi: "login फाइल ठीक कर" (fix the failing login check in `src/auth.js`). Release. The transcript appears in the composer and can be edited. If a repo term is ambiguous, pick the right chip.
3. **(25-45 s)** Send the message. It goes through the normal agent loop and permission mode: the agent edits `src/auth.js`, runs `npm test`, and the tests turn green. Approve any shell command card as usual.
4. **(45-60 s)** Turn on the speaker button in the composer, send a follow-up, and show the reply being read aloud. Turn it off again; spoken replies stay off unless enabled. Spoken replies strip code blocks and read only live completed replies, never replayed history.

If Sarvam TTS is unavailable on the demo machine, replies still appear as normal text.
