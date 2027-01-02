# CI time: where it went

The collector, reporter and snapshot behind these numbers (`docs/measurements/ci-time/`) were removed in PR-S14 and live at `2d9400c`.

Per-file times are measured on `win32` at test concurrency 2: the ranking carries over to the CI runner, the absolute seconds do not. Baseline `0c986eb` (last main commit on 2026-12-08 CST, which is 2026-12-09 05:52 UTC, so the UTC-day trend table below already counts about six hours of the Dec 9 growth), head `8b815f1`. Suite size: 3440 tests at `0c986eb`, 4778 at `8b815f1` (skipped and todo tests are counted as tests, so this is a little above the passing count). A file's time is the sum of its top-level tests: module import and setup before the first test are not in it.

## Run time per day
Successful CI runs only, start to last update, by UTC day. 17 failed and 2 cancelled runs are left out.

| Day | Runs | Median | Mean |
|---|---|---|---|
| 2026-11-21 | 3 | 72s | 84s |
| 2026-11-23 | 2 | 60s | 60s |
| 2026-11-30 | 2 | 65.5s | 65.5s |
| 2026-12-02 | 8 | 64.5s | 64s |
| 2026-12-03 | 3 | 61s | 57.3s |
| 2026-12-04 | 53 | 63s | 64.5s |
| 2026-12-05 | 8 | 65.5s | 67.5s |
| 2026-12-06 | 8 | 73s | 72.3s |
| 2026-12-07 | 50 | 75.5s | 76.2s |
| 2026-12-08 | 56 | 90.5s | 94.5s |
| 2026-12-09 | 31 | 129s | 130.1s |
| 2026-12-10 | 16 | 153.5s | 165.6s |
| 2026-12-11 | 51 | 163s | 173.7s |
| 2026-12-12 | 38 | 173s | 178.9s |
| 2026-12-13 | 31 | 173s | 184.9s |

## Step split
Median of each step over the latest 9 successful main runs on 2026-12-08 against the latest 9 on 2026-12-13, so one slow or fast run does not decide the table. The step split uses main runs only while the trend above counts every successful run (pull-request branches too), so the two differences do not add up exactly.

| Step | 2026-12-08 | 2026-12-13 | Change |
|---|---|---|---|
| Queue before the job starts | 3s | 3s | +0s |
| Set up job | 1s | 2s | +1s |
| actions/checkout | 1s | 3s | +2s |
| actions/setup-node | 3s | 6s | +3s |
| git config --global user.name "ci" | 0s | 0s | +0s |
| npm ci | 8s | 7s | -1s |
| npm run typecheck | 10s | 10s | +0s |
| npm test | 63s | 107s | +44s |
| Post Run actions/setup-node | 0s | 0s | +0s |
| Post Run actions/checkout | 0s | 0s | +0s |
| Complete job | 0s | 0s | +0s |
| npx playwright-core install --with-deps chromium-headless-shell | 27s | 25s | -2s |

## 15 slowest test files

| # | File | Time |
|---|---|---|
| 1 | server/initiative-loop.test.ts | 83.2s |
| 2 | server/factory-tick.test.ts | 83s |
| 3 | scripts/harness-sync.test.mjs | 45.6s |
| 4 | server/plugin-live.test.ts | 43.2s |
| 5 | server/initiative-loop.second-review.test.ts | 34.5s |
| 6 | web/page.e2e.test.mjs | 21.9s |
| 7 | test-orchestrator/package.test.ts | 21.5s |
| 8 | server/initiative-loop.tree.test.ts | 20.5s |
| 9 | server/initiative-loop/verify-node.test.ts | 18.3s |
| 10 | test-orchestrator/core.test.ts | 17.4s |
| 11 | skills/implement/run-the-app/scripts/run-the-app.test.mjs | 17.2s |
| 12 | server/story-git.test.ts | 13.3s |
| 13 | index.server.test.ts | 12.6s |
| 14 | server/repo-facts.test.ts | 12s |
| 15 | server/pipeline-advance.test.ts | 11.5s |

## Files that added the most time since the baseline

| File | Baseline | Head | Added |
|---|---|---|---|
| server/plugin-live.test.ts | 0s | 43.2s | +43.2s |
| server/initiative-loop.second-review.test.ts | 0s | 34.5s | +34.5s |
| scripts/harness-sync.test.mjs | 11.2s | 45.6s | +34.4s |
| web/page.e2e.test.mjs | 0s | 21.9s | +21.9s |
| server/initiative-loop.tree.test.ts | 0s | 20.5s | +20.5s |
| server/initiative-loop/verify-node.test.ts | 0s | 18.3s | +18.3s |
| server/initiative-loop.test.ts | 66.2s | 83.2s | +17s |
| server/repo-facts.test.ts | 0s | 12s | +12s |
| server/factory-tick.test.ts | 71.2s | 83s | +11.8s |
| server/verify-run.git.test.ts | 0s | 10.3s | +10.3s |
| server/second-review-gate.test.ts | 0s | 9.6s | +9.6s |
| server/coverage-snapshot.test.ts | 0s | 8.8s | +8.8s |
| server/verify-gate.test.ts | 0s | 6s | +6s |
| server/coverage-parity.test.ts | 0s | 4.8s | +4.8s |
| index.server.test.ts | 8.5s | 12.6s | +4s |

## Areas

| Area | Files | Baseline | Head | Added |
|---|---|---|---|---|
| server/ | 182 | 229.7s | 459.7s | +230s |
| scripts/ | 8 | 17.8s | 53.4s | +35.6s |
| web/ | 3 | 0s | 23.8s | +23.8s |
| (root) | 2 | 8.5s | 12.6s | +4.1s |
| test-support/ | 1 | 0s | 2.2s | +2.2s |
| shared/ | 56 | 0.4s | 0.5s | +0.1s |
| docs/ | 12 | 0.3s | 0.3s | +0s |
| skills/ | 7 | 23.2s | 23.2s | -0s |
| client/ | 56 | 1.9s | 1.8s | -0.1s |
| test-orchestrator/ | 40 | 70.9s | 59.1s | -11.9s |

## Is the growth justified?
Yes, mostly. The `npm test` step grew from a median 63s to 107s (+44s) while the suite grew from 3440 to 4778 tests, about 39%, and the measured file times grew by about 280s in total, and nearly all of that is new test files for new features: plugin-live, the second-review loop and gate, the page end-to-end test, the initiative tree, verify-node, repo-facts and the verify/coverage gates. That is new coverage, not waste. Two existing files also grew with their features (scripts/harness-sync.test.mjs +34s, server/initiative-loop.test.ts +17s). Nothing in the top growth list is slow for a reason other than the work it covers (see the slow-file check below). The one fixed cost that did not shrink is the Playwright install, a median 25s every run, which cannot be removed without a cache that still leaves the system packages to install.

## Candidates

| Candidate | Expected saving | Risk | Decision |
|---|---|---|---|
| Test concurrency 4 in CI only (local stays 2) | up to ~30s of the ~109s test step; the runner has 4 vCPUs and uses 2 | tests that share ports or temp dirs could flake; local run at 4 must pass 3 times first | reverted 2026-12-14: 9 green main runs after the change had a median test step of 108s (89–137s) against the 107s baseline, under the 20s bar. The suite also grew in that window, so the saving may be hidden, but there was no clear win |
| Cache the Playwright browser | at most 25s, the whole install step median; in practice less, because `--with-deps` still installs the system packages every run | stale or partial cache | do not: the 25s is the ceiling and the system-package part stays, so a 20s median saving is not realistic; revisit only if the install grows |
| Fix slow test files | none found | changing sims can hide real regressions | do not: searched the five slowest files (initiative-loop, factory-tick, harness-sync, plugin-live, second-review) for sleeps, real timers and repeated `git init`. The only sleeps are two 30ms waits in plugin-live. They create real git repos and bare remotes per test (initiative-loop.test.ts has 15 `git init` calls), which is the behaviour under test, and the fixtures are per test, not repeated needlessly. Nothing to remove without losing coverage |
| Shard CI into a matrix | cuts wall time but every shard repeats setup, npm ci and Playwright | billed minutes about double | do not: revisit only if the test step stays above ~120s |
