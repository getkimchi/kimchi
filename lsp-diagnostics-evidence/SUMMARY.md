# LSP stale diagnostics — evidence runs for PR 2277

## Real-model sessions (headless CLI, real provider kimchi-dev / model auto, real gopls 0.22)

Same prompt to both binaries, in a fresh Go module (`go.mod`, `broken.go` with `var x int = "bad-0"`):

> Use the codemode tool exactly once to rewrite broken.go five times in a loop. In iteration i (1..5) write `var x int = "bad-i"` inside main(), keeping the rest of the file identical, so the type error stays. Do not fix the type error. Do not call any other tool. After the codemode call, reply with the single word: done.

| | base `0aa07dfa7` | fix `e391128da` |
| --- | --- | --- |
| Session log | `session-base-01a2cb47-e058.jsonl` | `session-fix-01a2cb47-3ae8.jsonl` |
| Working dir | `/Users/tautvydas/code/lsp-real-base` | `/Users/tautvydas/code/lsp-real-fix` |
| `lsp_diagnostics` messages delivered | 5: `bad-1`, `bad-2`, `bad-3`, `bad-4`, `bad-5` | 1: `bad-5` |
| Assistant turns | 10 (5 of them "done" turns woken only by a reminder; exploration-guard fired 3 times on the no-op streak) | 3 (tool turn, "done", one post-turn confirmation) |
| Final `broken.go` | `var x int = "bad-5"` | `var x int = "bad-5"` |

In the base session the file was already `bad-5` when the `bad-1` … `bad-4` reminders were delivered
(08:47:15 → 08:47:22, one per turn after the codemode call finished at 08:47:14).
The fix session delivered one message at 08:46:30 containing `bad-5`.

## Unit tests (same tests on both trees)

| Run | Result |
| --- | --- |
| fix branch, focused suites | 135 passed (`lsp.test.ts` 83, `lsp-lazy-activation.test.ts` 33, `lsp-file-sync.test.ts` 19) |
| `tsc --noEmit` | 0 errors |
| `biome check` on the 3 changed files | clean |
| `pnpm run test` (branch) | 28772 passed, 11 failed in `command-process-lifecycle`, `sso`, `review-runner/runner` — same three files fail on base in this environment |

## Live TMUX lab (fake provider, built binary per tree, real gopls 0.22)

Same scripted workflow on both binaries, driven live in the TUI through the `kimchi-cost-per-pr-lab` harness (`scripts/lab.mjs` + `harness-live.mjs`): bash writes `go.mod` + `broken.go` (`bad-0`), a `write` re-saves `broken.go`, one `codemode` call does five serial `tools.write` rewrites `bad-1`…`bad-5`, then the scripted reply `done`. `/permissions mode yolo` was set inside each isolated lab before sending the prompt.

| | base `0aa07dfa7` | fix `e391128da` |
| --- | --- | --- |
| Session log | `lab/session-base-lab-01a2cb99-d33c.jsonl` | `lab/session-fix-lab-01a2cb9b-0db3.jsonl` |
| Fake-provider requests | `lab/fake-requests-base.json` | `lab/fake-requests-fix.json` |
| TUI screen capture | `lab/base-tui.log` | `lab/fix-tui.txt` |
| Agent chat requests | 14 | 7 |
| `lsp_diagnostics` messages | 6: `bad-0`, then `bad-1`…`bad-5` one per turn | 2: `bad-0`, then `bad-5` |
| Assistant turns | 14 (five woken only by an LSP reminder, plus todo and exploration-guard steers) | 7 (extra turns from todo/exploration-guard steers; LSP contributes one) |

The base requests show the stale ramp: request 4 carries `bad-0`, request 5 adds `bad-1`, request 6 `bad-2`, request 7 `bad-3`, request 9 `bad-4`, and only request 10 adds `bad-5` — by then `broken.go` on disk had been `bad-5` since the codemode call. The fix shows `bad-0` in requests 4–5 and one `bad-5` message from request 6 on.

## Scripted-provider harness (kept for local smoke runs only, not evidence)

`tests/e2e/tui/zz-lsp-evidence.test.ts` + `zz-evidence.config.ts` in both worktrees; `run-base.json`, `run-fix.json`, `run-fix-turnend.json`.
