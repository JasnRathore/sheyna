# Voice benchmark

Status: harness and task set are in `benchmarks/`; real recorded runs are still pending because they consume API credits and human recordings.

## Method

- Sample app: `benchmarks/sample-repo/` (a tiny Node project with a failing login check and tests; the same app is used for the demo).
- Task set: `benchmarks/tasks.json` — 20 small tasks, each with a Hindi, Marathi and English prompt, the expected files to touch, and the automated test command.
- Runner: `scripts/voice-benchmark.ts` (`npm run benchmark:voice -- [--model sarvam-105b] [--provider sarvam] [--languages hi-IN,mr-IN] [--routes native,english]`).
  - For each task and language it starts from a fresh copy of the sample repo, resolves repo terms with `src/voice/glossary.ts` + `src/voice/match.ts`, routes the input with `resolveModelProfile` + `routeUtterance` (the `native` route sends the resolved original; the `english` route sends the translated brief with protected placeholders), asks the model for the `Intent` with `src/voice/intent.ts`, then runs the existing CLI (`sheyna --mode auto --no-session`) on the routed text, and finally runs the task's test command.
  - It records per run: task, language, route, model, test pass/fail, whether the intent named the expected file, wall time, and the raw CLI output tail. Results go to `benchmarks/results/<timestamp>.json` and a Markdown table is printed.
- Recording: the doc calls for 20 tasks recorded in Hindi and Marathi. Until those recordings exist the runner can be given `--audio-dir <dir>` with files `<task-id>-<lang>.wav`; without them it uses the prompt text from `tasks.json` through the same resolver/router path (not a substitute for real speech; report it as text-prompt results).

## Reporting

For every model and route report:

- task pass rate (automated tests after the agent turn);
- correct file resolution (intent `files` intersects the expected file);
- input and output tokens when available from the provider response (the runner records them when the CLI exposes usage; otherwise mark N/A rather than guessing);
- time per task and estimated cost;
- failures, published as they are.

With 20 tasks these numbers are **indications, not proof**. Publish failures with the task id, language and route.

## Harness validation (25 Dec 2026)

One real run through the harness: task `01-login-password`, `en-IN`, `native` route, `sarvam-105b`: tests passed, the Intent named `src/auth.js`, 7.5 s (`benchmarks/results/voice-2026-12-25T11-11-55-749Z.json`). The full 20-task Hindi/Marathi comparison has **not** been run yet; it needs recorded prompts and API budget. Treat the single row as a harness check only.

## Provider smoke (`sarvam-105b`, 25 Dec 2026)

Five small tasks through the existing code tool (`--provider sarvam -m sarvam-105b --mode auto --no-session`) in a fresh temp project on 25 Dec 2026. All five passed (5/5, 15.0 s total wall time):

| # | Task | Result | Wall time | Notes |
| -- | -- | -- | -- | -- |
| 1 | Read `hello.txt` and reply with its contents only | Pass | 1.1 s | 2 requests, 1 exec; answered `hello from sheyna` |
| 2 | Create `greet.js` exporting `greet(name)` and verify `greet('sheyna')` prints `hi sheyna` | Pass | 3.2 s | 3 requests, 2 exec; module written and run with node |
| 3 | Run `npm test` and say whether it passes | Pass | 2.8 s | Correctly reported the failing test before it was fixed |
| 4 | Fix `sum.js` so the failing test passes, then run `npm test` | Pass | 3.6 s | 6 requests, 5 exec; test output changed to `PASS` |
| 5 | Add a short `README.md` describing the project | Pass | 4.2 s | 7 requests, 6 exec; README written with project files |

The existing loop handled tool calls, multi-step edits and verification on `sarvam-105b` without changes. Speech round-trip results (Hindi + Marathi TTS/STT and translation) are in `docs/SARVAM.md`.
