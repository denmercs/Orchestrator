# Staged rounds and attempt cap

Standing factory policy (Den t513u / t514u, updated 2026-12-03). Applies to QuickPress factory stories. This file in the Orchestrator repo is the source of truth so the same rule holds on the PC and the Mac. The round cap and stuck hold are enforced by the plugin (`server/factory/stuck-cap.ts`) and the nudger.

## Ship the proven part (default when a story is stuck)

When a ship slice stops for `rounds` or `no-progress`, the manager ships what is proven instead of looping. Example (RIB-157): open a QuickPress PR with only the proven RIB-157 work; the failing sticky test is skipped as a to-do pointing at the follow-up, so the PR ships no known-red test; run the full browser suite; merge once everything is green; then a small `rib-157-group-position-e2e` slice for just the sticky check runs after the RIB-158 scout, capped at 3 rounds.

1. **Create the follow-up slice** for the open list in `stuck.md` (normal round cap; `depends` on whatever should run first, such as the next scout).
2. **Write** `resolve: ship-proven`, `follow_up: <follow-up slice id>` and `run: on` in the stuck slice's `state.md`. The plugin checks that the follow-up exists, links it back (`follow_up_of`), and runs exactly one more round:
   - the builder skips each failing test **this story added** as `TODO(<follow-up>)` and makes the proven change work on its own;
   - the repo's **full browser suite** runs, not only the spec's checks (by the plugin on the PR head when the mission sets `e2e_full`, else by QA);
   - the reviewer accepts those skips, rejects any other skipped test, and checks the PR does not close the ticket.
3. The slice then ships as usual: the plugin opens the PR and watches CI, and the manager merges once everything is green (`gh pr merge --merge --match-head-commit`), unless the slice has `hold: no-pr`.

The skipped tests are tracked until the follow-up lands. When the PR merges, the nudger sends the Grok bot one summary: the PR, each skipped `TODO(<follow-up>)` test, and the follow-up's status. While any follow-up is open, it sends a daily skip-debt list. A follow-up that hasn't moved for 3 days (`followUpStaleDays`) raises a `followup-stale` alert.

Guards: a test that passes on the base branch and now fails is a regression and is never skipped (the slice blocks instead). Scouts don't open PRs: close a stuck scout with its proven pack and record the rest as unknowns or a follow-up scout.

### Before auto-split: supervisor targeted fix (Den 2026-12-11 12:52 AM CST)

When a ship slice (parent **or** follow-up) is stuck at **round cap** or **no-progress** and would **auto-split** because it has **new passing work** since its parent PR (or since creation for a parent ship slice), **do not split immediately**:

1. **Brief hold** while **Quick Builder (supervisor)** reads `stuck.md`, `proof.md`, and `logs/` **read-only** (saved traces and step logs) for a product or setup root cause.
2. If a plausible fix is clear, the supervisor has the manager run **one targeted fix round** (`resolve: retry`, `resolved_by: supervisor`, `run: on`). The plugin allows **one** supervisor retry for `rounds` and `no-progress` holds (same one-retry cap as `stalls`).
3. If that round **unstucks** the slice (QA/review pass, or real progress), continue the story normally.
4. If the slice is **still stuck** after that pass, **auto-split without asking Den**: ship the proven part, merge under the **local-CI gate**, and open a **fresh 3-round follow-up** for the remainder (`run: off` until the split PR merges).

**Escalate to Den only** when the cap hits with **zero new passing work** (prevents infinite split loops), or when a **product decision** is required (scope, UX tradeoff, `hold: no-pr`, etc.). Den may still use `resolve: split` explicitly when needed.

### Ship-proven on follow-ups (Den 2026-12-11, extends RIB-157)

Follow-up slices use the **supervisor targeted fix** step above, then the same auto-split as a parent ship slice when still stuck with new passing work:

1. Ship the proven part as a QuickPress PR; merge under the **local-CI gate** (`--match-head-commit`, `--admin` only when GitHub Actions is exhausted).
2. Open a **fresh 3-round follow-up** (`follow_up_of` the slice just split) for the remaining open items; set `run: off` until the parent split PR merges, then `run: on`.

### GRID slices (`grid-*`) — mission repo (Den 2026-12-11 1:03 AM CST)

Every **`grid-*`** slice `state.md` must set **`repo: C:/Users/denme/Studio/wiscodes-QuickPress`** (or the mission’s QuickPress checkout on that machine). Evidence paths may live under Orchestrator `.harness/factory/...`, but **factory seats (build, test, review) always run in the QuickPress worktree** — never default to the Orchestrator repo. When creating a new `grid-*` slice, set `repo` and `worktree` before `run: on`.

### GRID / PAR parity sign-off (Den 2026-12-11, delegated to Quick Builder)

Den delegated **QuickPress parity sign-offs** (including the **Section spec gate** after `grid-001b-section-captures-fu`) to **Quick Builder (supervisor)**. Factory lanes **do not block on Den** for these sign-offs unless a **product decision** or `hold: no-pr` applies.

When **`grid-001b-section-captures-fu`** finishes (and again at each **Phase 2** milestone), the manager ensures the E-002 evidence pack includes:

1. A **recorded walkthrough video** (e.g. Playwright test video or `@evidence` clip).
2. A **control-by-control pass/fail checklist** (Section groups in scope).

Then, in the slice **QuickPress worktree** (mission repo), use the existing skillsync belt — skill **`review-handoff-evidence`**, command **`/ss-review-handoff`** (see QuickPress `AGENTS.md` and `skillsync.config.json`):

- Run **`/ss-review-handoff`** so `node .cursor/vendor/skillsync/tools/review-handoff-evidence.cjs .` produces **`.harness/code-handoff.html`** plus **`.harness/review-handoff-evidence.md`** (HTML embeds or links the video and checklist).
- Record the absolute **`.html`** path in the slice `proof.md` and E-002 `contract.md` **Phase 1c** (or milestone) row.
- **Notify Quick Builder** with that path; Quick Builder **reviews**, **delivers the HTML artifact to Den**, and **unlocks the next phase** without waiting on Den.

**Phase 2** (after Phase 1c): one factory story per control group on Section — **Layout**, **Typography**, **Background**, **Border**, **Gradient**, **Shape dividers**, **Transform**, **CSS**, **Attributes**, plus **left icon rail** and **full-white canvas** — each milestone uses the same **`/ss-review-handoff`** HTML handoff when it closes.

### Anti-stall habits (supervisor / QA / builder)

1. **Run-evidence at HEAD:** refresh and **commit** repo-root run-evidence JSON (and matching `sha`/`tree`) at the **final HEAD before QA**, so stale-SHA verifier failures do not burn rounds.
2. **Repeat test failures:** when the **same** test fails twice in a row, read the saved error/trace for a **product root cause** (e.g. maxWidth 400 in #1161) before splitting or skipping; do not split around a fixable product bug without diagnosis.

## Plugin-owned slice state (e2e and head)

The factory manager and watcher **must not** hand-edit `e2e_sha`, `e2e_state`, `e2e_pid`, `e2e_log`, `e2e_summary`, or `head` in a slice's `state.md`. The plugin writes those when it starts or finishes the local full browser suite and when it records the PR head. Merge watch runs `leaveShip` every tick so `ready: ci` ship slices still poll GitHub CI and `e2e-local` until merged.

## Guards against the usual failures

Most stuck QuickPress stories failed on the evidence, the setup or blind retries, not on the builder's code. The plugin now guards each:

- **Pack consistency before review.** A scout's evidence pack is checked when QA passes, before a Grok review round is spent (`server/quickpress-rea-pack-check.ts`):
  - every sign-off check marked pass cites an `ev_*` id;
  - every cited `unk_*` is recorded, and the Open unknowns count matches the ids listed;
  - every cited facts file exists;
  - every cited PNG is in `capture-viewports.json` with its real size;
  - no unknown says a field was not written while a facts file stores a value for it;
  - `unknowns.json` is present (`[]` when none), `capture-viewports.json` is present when PNGs are cited, and the Open unknowns row states its count, so no check passes because its file is missing;
  - every file and key the spec's `## Pack must show` section lists is in the pack with a non-empty value, or named by an unknown. One line per item: `` - `front-render.html` `` or `` - `settings.json`: `_cssId`, `_cssClasses` ``. This replaces the hand-written pack spec per story.
  
  - **Capture stamps (opt-in).** Capture scripts write facts files through the kit's `rea-capture` helper (`skills/implement/rea-capture/scripts/write-facts.mjs`), which appends `{file, sha256, script, written_at}` to `capture-manifest.json` in the pack. When the mission sets `capture_stamps: on`, or the pack already has a `capture-manifest.json`, every facts `*.json` the contract cites must be in the manifest with a matching sha256; a typed file or a hand edit after capture fails, naming the file. `unknowns.json`, `capture-viewports.json` and `capture-manifest.json` are exempt. `rea-evidence-bundle.json` is not: it holds every `ev_*` id the sign-off cites, so the exported bundle goes through the same helper and must match its stamp whether or not the contract names it. Reviewers treat an unstamped facts file as typed, not captured. Off by default, so slices already in flight are unaffected.
  - **No ran or pass stamp without a tool record (always on).** Navigation, Typography, Spacing and Borders each spent their full scout rounds on evidence paperwork the reviewer sent back, not on product problems. The pack check now catches it before review:
    - A facts object that says a tool ran (`invoked`/`ran`/`executed: true`) must name its `ev_*` record in `record_evidence_id`. That record must be in the bundle and come from that tool's operation, and the object must carry no error from the run.
    - A result status (`unchanged`, `pass`, `ok`, ...) fails when it sits next to the tool's error, or next to a record id that is empty or not in the bundle.
    - Placeholder ids (`ev_pending_*`) fail.
    - A sign-off pass row may not rest on a facts file that records `status: deferred`/`blocked`/`failed` (or `blocked: true`, `invoked: false`).
    - D1 cannot pass unless C1 (the VF-REF-EDITOR capture) passes.

  A failing pack goes back to the scout's builder with the list (`fix-list.md`) and counts as a failed round.
- **Pack guard proof** (`server/factory/pack-guard.ts`). The scout's builder writes `pack_guard: <command>` in the slice's state.md (the guard spec's test command, run from the slice's repo root). The guard spec must read its evidence directory from `process.env.PACK_EVIDENCE_DIR`, falling back to the normal pack path. Once the pack otherwise passes, and before a review round is spent, the plugin runs the command twice with the rest of the environment inherited: with `PACK_EVIDENCE_DIR` set to the real pack (the slice's `evidence:` path, else the pack in the worktree; must exit 0), then with it set to a fresh empty temp directory (must exit non-zero). Problems, each sending the slice back to its builder like any other pack problem: `pack guard fails with the evidence present`, `pack guard still passes with the evidence removed, so it does not test the evidence` (add: read the evidence directory from `PACK_EVIDENCE_DIR` when it is set), or a run that does not finish in 5 minutes. The runs happen in the background and the tick never waits on them: it spawns the guard program (`server/pack-guard-program.ts`, started as `node -e` because the plugin is one bundle) detached (output in `logs/pack-guard.log`), answers `waiting` ("pack guard running"), and reads `logs/pack-guard.json` in the slice folder, which the script writes atomically: `{head, command, started_at, finished_at, pid, status: "running"|"done", ok, problems, tails}`. A result belongs to one head and one command; a new head or command runs again, and a result is consumed when read (a fix that changes the evidence without a new commit runs again). A `running` result whose pid is gone, or that started more than twice the run timeout plus a minute ago, is respawned; after 3 runs on one head (the first plus two respawns) it is the problem `pack guard did not finish`. Nothing in the repo is renamed or deleted: the real evidence is never touched (two slices may share an `evidence:` path), and only the temp directory is removed afterwards. The check is skipped when no evidence directory exists. No `pack_guard:` skips the check; `pack_guard_required: on` in mission.md makes a scout without one a pack problem ("name your pack guard command"). It is off by default so slices in flight are unaffected; `pack_guard: off` in a slice's state.md opts that slice out.
- **Setup check.** `preflight:` in mission.md lists the URLs the seats need, comma separated (e.g. `http://127.0.0.1:8888/, http://127.0.0.1:9444/json/version`). Before a build or test seat starts, each must answer below HTTP 500 and its page body must not hold a known broken-setup marker (defaults: `Stylesheet is missing`, `There has been a critical error on this website`, `Error establishing a database connection`; add more with `preflight_fail_text:` in mission.md, comma separated). A site that answers 200 but renders a broken theme fails with the marker named. If one fails:
  - no seat starts and no round is spent;
  - the slice gets `setup_hold`, the manager hears once, and the nudger tells the Grok bot (`setup-blocked`);
  - the hold clears itself once every URL answers and the page is healthy.
  
  `preflight: off` in a slice's state.md skips it.
- **No blind retries.** QA saves a failing browser check's error context and trace under `logs/`. The builder must write a `Diagnosis: <cause> (<logs/file>)` line in proof.md before changing code. A Diagnosis line counts only when a file it cites exists in the slice folder or worktree. If the same check (test file or `-g` title) fails again with no new Diagnosis line, the round counts as no progress, even when the error message differs.
- **Fails on base.** QA runs each failing check that already exists on `origin/main` once on a clean base checkout and ends its line with `base: fail` or `base: pass`. When every failing check also fails on base, the slice is held as `stuck_reason: fails-on-base`: no round is spent, the verdict is cleared, and `resolve: retry` runs QA again once the environment or the existing test is fixed.
- **Verify timeout.** When the build gate's Verify run has a command killed by its time limit (and no other row failed for real, such as a lint failure), the cause is the host, not the code: the slice is held as `stuck_reason: setup` naming the command, no round is spent and no Implement starts; the full run is in `logs/verify-gate.json`. `resolve: retry` with `run: on` runs Verify again. Known limit: on a mission without stuck caps (`round_cap: off`) there is no hold, so a verify timeout stays one problem line and still spends a round.
- **Build gate before QA** (`server/factory/build-gate.ts`). A finished build goes to QA only when these code checks pass; a failure keeps it in build with `fix-list.md`, tells the builder, and needs a new `build-done` (no round spent; on the loop's Implement path it is a restart in the round):
  - `format_check:` in mission.md, a shell command run in the worktree, `{base}` filled with the merge base with `origin/main`. QuickPress: `cd quickpress-builder && npx biome check --changed --since={base} --no-errors-on-unmatched`. `format_check: off` in a slice's state.md skips it.
  - `verify_gate` (`server/factory/verify-gate.ts`): on a `kind: ship` slice, once the checks above pass, the repo's own Verify (`verify` in `.orchestrator/pipeline.json`, the story loop's runner) runs detached on the slice head in a fresh checkout; the tick answers `waiting` ("verify running") and polls it, and only the run is polled while one is live. A failing command or lint row goes back to the builder with its command, exit and output tail (lint says it ran on the changed files). A denied command blocks the slice as `guardrail`. `verify_gate: off` in a slice's state.md or mission.md skips it (the slice wins); a repo with no verify block passes as `no verify config`. Recorded as `verify_result` and `verify_result_sha` in the slice's state.md, and the full result in `logs/verify-gate.json`.
  - `second_review` (`server/factory/second-review.ts`): on a `kind: ship` slice, once the first Review is clean and the branch touches the repo's `secondReview.paths`, Review runs once more on the repo's `secondReview.profile`, the story loop's own decision (`secondReviewDecision`); a mission pin, the small-story lever and the Review r2 step-down never replace that profile. Open findings go back to the builder like any Review failure and count `second_review_blocks`; the second block makes the slice `ready: blocked` and sends one alert with cause `second-review`. A second Review that passed is recorded at its head, and in ship a commit on the high-risk paths since then (a CI fix, a merge from main) holds the slice before the PR opens or is reported ready: it goes back to `review` for a second Review on the new head, and findings there with a PR open block with the alert. `second_review: off` in a slice's state.md or mission.md skips it (the slice wins, read with `verify_gate` by `shipSwitchOn`). Recorded as `second_review_result` (`ran`, `passed`, `blocked`, `not needed`, `off`) and `second_review_result_sha` in the slice's state.md. Scout slices keep one Review.
  - `subtraction_gate` (`server/factory/subtraction-gate.ts`, SC-7): at a ship slice's merge, its net non-test source lines are recorded as `net_lines` on its state.md (and on its linked story with `net_from: factory`), then the mission's lines since its last merged subtraction slice are summed. Over the repo's `subtractLine` (`.orchestrator/pipeline.json`; unset or 0 = off for the factory) one `kind: ship`, `run: on`, `shape: subtract` slice is filed (`subtract`, `subtract-2`, ...), the manager hears once, and the mission's not-yet-started slices are held (`open subtraction slice <id>`) until it merges; started slices keep running. `subtraction_gate: off` in mission.md skips it.
  - While a slice ships its proven part (`ship_proven: on`), every test skip it adds must carry `TODO(<follow_up>)`, and may not skip a test that already exists on the base branch.
- **Delta re-reviews.** A failed review saves its open findings (`review-last.md`) and the commit it reviewed (`reviewed_head`). The next reviewer re-checks those findings against `git diff <reviewed_head>..HEAD` and raises new blocking findings only on changed lines or a failed acceptance criterion.
- **Digest.** `digest.md` lists `hold: stuck` slices under Needs you (with the reason) and `setup_hold` slices under Blocked.
- **Telemetry.** Rows carry `mission` and `role`. A seat's come from its labels, and a manager's from `~/.orchestrator/factory-agents.json`, which the tick keeps current. Rows also carry the provider's token counts, so Cursor turns, which report no cost, can still be priced.
- **Scout routing.** An REA scout (`kind: scout` in quickpress-rea) never runs the loop's Plan or Implement steps:
  - its builder seat captures evidence, and a new `build-done` line ends each round (bullets count);
  - a failed test, pack check or review sends it back to that builder with only the open items.
- **Formatting.** QuickPress builders run the formatter and linter on changed files (`npx biome check --write`) before `build-done`.

## Browser tests: tiers, and the local full suite

The full browser (e2e) suite is a must, but it is slow (about 99 tests, one at a time, roughly half an hour) and it does not run in GitHub CI. So it runs once per PR and once a night, by the plugin, not inside every round (`server/factory/e2e.ts`):

1. **Build round:** the builder runs only the story's own browser test (its spec, or `-g` with its title).
2. **QA (before review):** the story's browser tests plus the specs for the areas it touches (`quick-builder.inspector*` for inspector work, `quick-builder.reference-import-<element>*` for an import). Never the full suite.
3. **Ship:** the PR opens as a draft, and the plugin starts the full suite on its head commit as a plain background command, so no agent waits and no usage is spent. GitHub CI runs at the same time.
   - The result is posted as a commit status (`e2e-local`), so the CI watch reads it like any check.
   - Pending keeps the PR from counting as green.
   - A failure starts the Fix step with the failing tests listed.
   - Green, with CI green, marks the PR ready and the manager merges at that head.
   - Any new head (a fix) reruns the suite.
   - A run that died (PC asleep, plugin restarted) is rerun twice, then the manager hears.
4. **Nightly:** after `e2e_nightly`, the plugin runs the suite on the mission repo's checkout (main). It saves the failing tests in `e2e-nightly.json` and tells the manager which are new, so it can make follow-up slices. A ship run whose only failures already fail on main passes, and its status says so.

All browser tests share the preview site and its post, so there is one full run at a time per mission (`e2e.lock`). Build and test seats wait while a full run holds the site, and the setup check runs before each full run.

Mission config (mission.md frontmatter):

```yaml
e2e_full: npx playwright test
e2e_cwd: quickpress-builder
e2e_before: yarn build:builder   # optional: build or mount the code under test first
e2e_status: e2e-local            # optional
e2e_timeout_minutes: 90          # optional
e2e_nightly: "02:00"             # optional
```

To make GitHub refuse a merge without it, add `e2e-local` as a required status check in branch protection.

## Staged rounds

When a story gets stuck, do not throw away or re-run the parts that already have honest evidence or working code. Record the unproven parts as the follow-up's list, and have the next round fix only the remainder. Do not re-run proven parts in a later round.

## Round cap and the stuck hold (preferred)

`attempt` counts every seat the tick starts: the builder, the QA seat, and every restart after a stall or crash. A healthy round already costs about two, so it is not a measure of tries. On by default with `round_cap: 3`, `respawn_cap: 2`, and `scout_review_cap: 2` (set `round_cap: off` to disable), the plugin counts what is (`server/factory/stuck-cap.ts`):

- **Failed rounds** (`failed_rounds` in slice state): a `test-failed` verdict, a review with open findings, or a block (which the manager clears to start the next round). The cost-cap block does not count. At `round_cap` (3) failed rounds the next round does not start.
- **Seat restarts in one round** (`respawns`): a seat that stopped, crashed or ended its turn with no progress and is replaced. After `respawn_cap` (2) restarts in the same round, the slice stops. Repeated stalls are usually the setup (preview site, browser debugging port, a waiting permission prompt), not the code.
- **Infra retries** (`infra_retries`, opt-in with `infra_retry: on`): a seat whose session failed on the provider or the network (a closed stream or `CANCEL`, a 429/5xx, `overloaded`, `resource_exhausted`, a timeout; `server/infra-error.ts`) did not fail its work. It is sent "continue" in the same session first, then replaced if still errored, with a 1/2/4/8 minute backoff. These count neither as `attempt` nor as a restart. After `infra_retry_cap` (default 5) in one phase and round the slice waits on `hold: infra` (a provider outage, not stuck) for 30 minutes, then tries again.
- **Worktree evidence** (opt-in with `evidence_check: on` and `evidence_cmd: <story specs>`): before a build seat is replaced, the worktree is checked: commits over `origin/main`, a clean tree (`.harness/` aside) and `evidence_cmd` passing at that head (run detached, once per head, never during a full browser suite run). When all hold, `proof.md` gets `build-done (from evidence ...)` and the slice goes through the build gate to test. No seat starts and no restart is counted (`server/factory/evidence.ts`).
- **Follow-up acceptance** (opt-in with `followup_check: on` in mission.md): when a follow-up or split slice (`follow_up_of`, `split_of` or `kind: follow-up` in its state.md) leaves spec, the `accept_cmd` in its spec.md frontmatter runs first against `origin/main` of its repo, in a temporary detached worktree that is removed afterwards (run detached, once per base head and command, never during a full browser suite run). When it passes, the slice closes `verdict: already-met` with `proven_head`, `phase: done`, `run: off` and `ready: ci`, and the manager hears one line; no workspace or seat starts. When it fails, or the spec has no `accept_cmd` ("acceptance not checkable"), the slice starts as before. A manager writing a follow-up or split slice should give its spec.md an `accept_cmd` (`server/factory/followup-check.ts`).
- **Scout review failures** (`scout_review_fails`): after `scout_review_cap` (2) failed reviews of a scout's evidence pack, the slice stops for a human capture.
- **No progress:** each failed round's failure (failing checks, open review findings, or block reason) is fingerprinted (`fail_sig`; order, bullets and run-specific ids ignored). When a round fails like the round before (the same fingerprint, or reworded: at least 60% of the meaningful words shared), the slice stops then (`no-progress`), usually at round 2 instead of 3. A round with fewer failing items always counts as progress and keeps its next try.
- **Capture first:** a slice whose behavior only a person can perform (real key presses, hover, drag) gets `capture: human` in its `state.md` when it is created. The plugin also flags a scout on its own when its spec describes hover, key presses or shortcuts, drag, or right-click; `capture: agent` overrides a wrong match. It is held for the human (`human-capture`) before any agent seat starts, so no agent round is spent failing at it. The human performs it while the capture runs, saves the evidence, then writes `resolve: retry` and `run: on`; the plugin marks `capture: done` and agent rounds go on from that evidence. The supervisor can't release it.

When any of these trips, the slice is set to `run: off`, `hold: stuck`, `stuck_reason: rounds | stalls | needs-human | no-progress | human-capture | fails-on-base | setup`. A `stuck.md` in the slice folder lists the counts, the latest proven lines from `proof.md`, the open review findings and QA failures, and the choices. The manager and Den each hear about it once. The factory then runs the next runnable slice; one stuck story no longer stalls the mission.

### Who hears it: worker > manager > supervisor > human

1. **Worker (the plugin)** stops the slice and writes `stuck.md`.
2. **Manager** hears once. It moves on to the next slice. It may stage the proven work and write the open list as a follow-up slice at `run: off`. It never releases the stuck slice on its own; it writes `resolve` only when the Grok bot or Den tells it to.
3. **Supervisor (Quick Builder / Grok bot app)** gets `stuck.md` from the nudger by webhook (`supervisor.webhook` in the machine overlay; `supervisor.paseoAgent` instead if the supervisor is a Paseo session). It reads logs read-only first. For a `stalls` hold, or for `rounds` / `no-progress` before an auto-split, it may send **one targeted fix pass** per slice (`resolve: retry`, `resolved_by: supervisor`, `run: on`). A second supervisor retry is refused (`escalated: refused`). For holds that need a human (`needs-human`, `human-capture`, zero new passing work at cap, or a product decision), the supervisor escalates: tell Den what is stuck, what is proven and the choices, and have the manager write `escalated: human`. The Grok bot also receives the nudger's other alerts (stalls, finished-idle, attempt-cap holds) and keeps Den posted.
4. **Human (Den)** decides. Den's phone (ntfy, when configured) is pinged directly only when the chain breaks: the Grok bot's webhook fails, a stuck slice has no answer after `escalateMinutes` (30), the plugin refused a supervisor retry, the manager is missing or flapping, or the nudger itself stops. Without a supervisor configured, every alert goes straight to Den.

### What happens next (the human picks)

- **Retry:** fix what stopped it, then write `resolve: retry` and `run: on` in the slice's `state.md`. The plugin clears the hold and allows exactly one more round (or one more scout review), with a fresh restart count.
- **Split:** the manager stages the proven work and writes the open list as a follow-up slice at `run: off`. The stuck slice stays held. Den decides whether the follow-up runs.
- **Human capture** (`needs-human`): record the behavior by hand into the evidence folder, then retry so review runs on it.
- **Park:** do nothing.

The held slice waits even at `run: on`: the plugin will not start a seat for it, and the nudger switches it back off and stops its seats if the manager turns it on. The manager never clears `hold: stuck` and never writes `resolve`.

With `round_cap` set, the nudger stops capping on the raw `attempt` count for that mission; its review-failure cap still applies.

## Attempt cap (legacy, missions without round_cap)

The local nudger (`scripts/paseo-nudger/paseo-nudger.mjs`) enforces a hard cap on a running slice (`run: on`):

- `attempt >= 6`, or the mission's `attempt_cap`, or a per-slice override; or
- more than **2** consecutive Grok pack-review failures (`review_fail_cap`) with no clean review since.

Then it sets `run: off` and `hold: attempt-cap`, stops live seats for that slice, and will **re-apply** the hold if the manager turns the slice back on.

The manager **must never** re-enable a slice with `hold: attempt-cap` (do not set `run: on`, do not clear the hold).

Only Den or the bot can release a hold by creating a file:

- Windows: `%LOCALAPPDATA%\paseo-nudge\attempt-cap-released\<slice-id>`
- macOS: `~/Library/Logs/paseo-nudge/attempt-cap-released/<slice-id>`

Finished slices (`run: off`) are not held just because their historical attempt count is high.

## Mission config

In `.harness/factory/missions/<mission>/mission.md` frontmatter (local `.harness/` is git-excluded; copy from `templates/factory/standing-orders.md` on a new machine):

```yaml
round_cap: 3
respawn_cap: 2
scout_review_cap: 2
preflight: http://127.0.0.1:8888/, http://127.0.0.1:9444/json/version
format_check: cd quickpress-builder && npx biome check --changed --since={base} --no-errors-on-unmatched
review_fail_cap: 2
```

Without `round_cap`, the legacy `attempt_cap: 6` applies. Set `attempt_cap: off` to disable the cap for that mission. The nudger also reads `attemptCap` / `reviewFailCap` / `attemptCapMissions` from `scripts/paseo-nudger/managers.json` or the machine config overlay.

## Manager orders

Keep a short pointer plus these rules in local `.harness/factory/manager.md` and in the mission file. The nudger's `nudgePrompt` in `scripts/paseo-nudger/managers.json` repeats them. Do not open a PR for a slice with `hold: no-pr` until Den says so.

## RIB-147 (current exception)

Product scope is the human-capture proven shortcuts only: Ctrl+Shift+D (duplicate), Ctrl+Z (undo), Ctrl+Delete (delete), Ctrl+Shift+X (hide structure panel). Ctrl+Y (redo) and Ctrl+S (save) are follow-up unknowns. The scout is audit-done on that pack; do not start another Grok scout review. The product slice stays `hold: no-pr` until Den says to open a PR.
