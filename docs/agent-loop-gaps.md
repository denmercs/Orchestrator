# Agent loop gaps: where the loop stands against Plan → Execute → Learn

This page measures Orchestrator's story loop against the common agent
framework of three parts: **Plan** (break the goal down and choose how to work
on it), **Execute** (act step by step, check the work, keep the context it
needs) and **Learn** (look at what happened and feed it back into the next
run). It lists what the loop already does and what it is missing, and names the
work that closes each gap.

*Last updated: 2026-12-12.*

---

## Success criteria

Decided 2026-12-11. These define in numbers what "done and worth it" means, so
results are measured rather than assumed. The "what the loop learned" report
(agent-memory Phase 5, L5) shows progress against them. Each is measured per
repo after 50 merged stories, against the 1-in-4 holdout where relevant.

The IDs are fixed: never renumber or reuse one.

**Outcome criteria**

| ID | Criterion |
|---|---|
| SC-1 | Cost per story is down ≥30% vs the holdout. Measured per arm: [report](#sc-report) (open-gaps OG-S2, PR pending) |
| SC-2 | Review rounds per story are down ≥30% vs the holdout. Measured per arm: [report](#sc-report) (open-gaps OG-S2, PR pending) |
| SC-3 | No regression in task success (Review passes, CI green without fixes) vs the holdout. Verify measured, no holdout yet: [verify-sc3](measurements/verify-sc3.md). Measured per arm: [report](#sc-report) (open-gaps OG-S2, PR pending) |
| SC-4 | ≥90% of stories merge with no human involvement (only the four HITL exceptions may involve a human). Measured per arm: [report](#sc-report) (open-gaps OG-S2, PR pending) |
| SC-5 | At least one repo besides Orchestrator runs on the loop and meets SC-1 to SC-4 |

<a id="sc-report"></a>**SC report.** SC-1 to SC-4 are measured per arm against the holdout by `scReport` ([server/holdout.ts](../server/holdout.ts)). It is read on the debrief page (What it learned, Outcome criteria; lines from `scLines` in [shared/learning-report.ts](../shared/learning-report.ts)) and in the learning report's `sc`. Each verdict is `not enough data yet` until each arm has 12 merged stories.

**Complexity budget** (complexity is the main risk)

| ID | Criterion |
|---|---|
| SC-6 | Loop overhead: the share of spend and wall time not spent in a story step (stalls, recoveries, retries caused by the loop itself, not by the story) stays under 15%, and loop-caused failures trend down. Measured by solid-engineering P2-S2: each Phase summary has a `### Loop overhead` section and the stats strip shows this week's share against the 15% line; the trend over time is not built yet |
| SC-7 | Code budget: non-test source is about 66k lines on 2026-12-11 (baseline). Each phase reports net lines added (done: the Phase summary's `### Net lines`, solid-engineering P2-S1); a phase that adds more than ~5k net lines must include a story that deletes, merges or simplifies something before the next phase starts (done: a subtraction gate files that story and holds Phase acceptance until it merges, repo line `subtractLine`, 0 = off; P2-S3 subtraction gate, [#529](https://github.com/denmercs/Orchestrator/pull/529)). Every new subsystem has an off switch and its own measured benefit, or it is removed. First subtraction pass done (solid-engineering P2-S5): three uncalled scripts and seven duplicate `asRecord`/`asString` helpers removed, net −174 non-test lines ([#530](https://github.com/denmercs/Orchestrator/pull/530)); the paseo-nudger, the corrections pipeline and the largest files stay (reasons in the PR). Verify measured: [verify-sc3](measurements/verify-sc3.md) |
| SC-8 | One repo, one install: adding a new repo needs no code change, only the plugin install and the repo pipeline file (ties to industry-parity Phase 5 packaging) |

If after 50 stories a criterion clearly fails, the feature that owns it is cut
back or switched off rather than extended (the same rule as memory auto-off).

## How to read the table

Each row is one part of the framework. **Status** is ✅ (done), 🟡 (partly
there) or ❌ (missing). **Gap** says what is missing today. **Owner** names the
initiative phase or story that closes it. **Done when** is the test for
flipping the row to ✅.

The IDs are fixed: phase plans refer to them, so never renumber or reuse one.

When a story closes a gap, its PR flips the row to ✅ and links the PR.

## The register

| ID | Area | Part | Status | Gap | Owner | Done when |
|---|---|---|---|---|---|---|
| PLAN-1 | Plan | Goal decomposition | ✅ | None: initiative → phase → story, an architect per phase, a Plan step per story | — | — |
| PLAN-2 | Plan | Resource allocation | 🟡 | Per-repo settings are now tunable within code bounds (Phase 5 L2, [#510](https://github.com/denmercs/Orchestrator/pull/510)): `.harness/memory/tuning.json` can change the review-round limit, review mode per area, the Implement cycle cap, the model profile per step and the context auto-compact level, and `setTuning` is used by the L3 tuner; verify, scope, merge gate, second Review, severities and cost caps are protected. Model routing (Phase 5 L4, [#512](https://github.com/denmercs/Orchestrator/pull/512)) now trials the neighbouring profile on one step of a few stories and, after merge, promotes a winner into `profile.<step>` or `profileHighRisk.<step>` through `setTuning`. The L3 tuner is live ([#511](https://github.com/denmercs/Orchestrator/pull/511)): it changes one int setting at a time, rolls it back when results get worse and keeps holdout stories on defaults. Routing is on by default (LL-S4: an unset `routeLadder` uses the built-in default ladder, `[]` turns it off, Claude-only trials stay within Claude) and the learning report shows trial against usual per step | agent-memory Phase 5 (L2 tuning file, L3 auto-tuner, L4 model routing) | Model profile and loop settings per step adjust from results per repo |
| PLAN-3 | Plan | Strategy from past performance | 🟡 | Briefs are live ([S16](https://github.com/denmercs/Orchestrator/pull/499)): Plan's prompt carries a `## Memory brief` from notes that are eligible now, seeded on the repo's first step; corrections are live too (LL-S2, PR pending): Plan's prompt carries a `## Known mistakes` section of up to 5 active corrections for the story's areas or files, the holdout arm is held back and recorded, `"knownMistakes": false` turns it off, and the learning report compares recurrence shown vs held. Targets are partly live (Phase 5 L1, [#509](https://github.com/denmercs/Orchestrator/pull/509)): plan approval writes `planned_files` and an `expected` result (the median of the last 20 merged stories of the same size, null under 5), but Plan's prompt does not carry the expected result yet: it is computed from Plan's own planned files, so LL-S3 feeds it to the later steps instead | agent-memory Phase 2 (brief), Phase 3 (corrections), Phase 5 L1 (targets) | Plan's prompt carries a memory brief and known mistakes; later steps carry the expected result |
| EXEC-1 | Execute | Stepwise, resilient actions | ✅ | Done in Phase 3 (PRs #424, #425, #429, #431, #432, #433, #434). Step markers survive crashes, and stuck detection, auto-compact and caps exist; no known stall needs a manual nudge. S1 removed the scope-note stall: Verify now reads bare and comma-listed paths in `## Scope changes` (#424). S2 (#425) names every initiative-loop block's cause (`block_cause`, `shared/block-cause.ts`), shown on the card and push line; S3 / Retry by cause (#429) retries by cause, capped at 2: `shared/recovery.ts` picks the action per cause and `server/recovery.ts` runs it, tallied in `cause_tally`; the shared `retries` counter, the loop's `stuck_nudged` and the `retry-limit` block kind are gone, and a stuck spell now gets two nudges before it blocks. S5 / Count a flaky test or a shared root cause once (#431): the failing-test streak drops tests testorch marks flaky and counts a root-cause group as one name (`server/testorch-view.ts`), so a flaky test is retried, not escalated. S6 / Ask the advisor once on same-test-failing (#432): at the cap a read-only deep-profile advisor looks once per step and round, and a fresh Implement agent reads its verdict (`## Advisor` in `state.md`); folds in telemetry-and-token-savings S20. The step-output check is done by S7 (#433, see EXEC-2), and S8 (#434) merges main into a conflicting PR automatically. | industry-parity Phase 3 | Every block names its cause (session-died, context-full, usage-limit, same-test-failing, idle, ceremony, provider-error) and retries by cause with a cap; no stall needs a nudge |
| EXEC-2 | Execute | Interim validation | ✅ | A step's output format is checked at turn end (`shared/step-output.ts`): a malformed `## Plan`/`## Cycles`, a wrong-step marker, unticked cycles or scope notes without full paths fail the step as `bad-output` and are retried (S7, PR: pending). Verify also lints the story's changed files with the repo's `lint` command, so convention errors fail Verify and go back to Implement in the same fix round as test failures (solid-engineering P1-S2, PR: pending). `style/noNonNullAssertion` is now an error outside test files (solid-engineering P1-S5, PR: pending); the test-file sites are follow-up slices | industry-parity Phase 3 (S7) | Malformed step output fails the step with a named cause and is retried automatically |
| EXEC-3 | Execute | Context enrichment | 🟡 | A per-story record exists (story file, state.md, outcome, telemetry) but nothing carries across stories, the decision log is partly there (industry-parity A2: each loop decision and Control Room action is a line in `activity.jsonl` with `kind`, `by` and `why`; the per-story `decisions.tsv` is written to the story record when a story merges or the loop gives up: industry-parity A3), and (until industry-parity S9) context-meter state was lost on restart. No vector store by design: memory is looked up by path. At merge, memory is re-verified: cited lines that moved are re-cited, edited or deleted ones, flagged and reported notes go `unverified`, and notes unused for 25 merges expire (agent-memory S17) | agent-memory Phase 2; industry-parity Phase 4 (decision log); industry-parity Phase 3 (persist meter state) | Lessons persist across stories; each story has a decision log; meter state survives restart (Phase 3 part done: industry-parity S9, [#428](https://github.com/denmercs/Orchestrator/pull/428)) |
| LEARN-1 | Learn | Outcome analysis | 🟡 | Outcomes, cost and rounds are recorded, and each merged story now records `### Actual vs expected` and a `variance` (Phase 5 L1, [#509](https://github.com/denmercs/Orchestrator/pull/509)), and Implement, Review and Fix prompts now read that expected result in a `## Expected result` block (off with `"expectedResult": false` in `.orchestrator/pipeline.json`; the learning report compares stories that saw it against holdouts, LL-S3); the per-initiative learning report (L5) now exists, as the Debrief `#learned` section and the Initiatives card (read-only; promotions show numbers since and roll back automatically when they get worse, with the rollback date and reason shown, Phase 5 L6, [#519](https://github.com/denmercs/Orchestrator/pull/519)); and the memory replay verdict has a provisional sample: S20 (merged as #513) replayed this repo to the $50 cap (19 rounds: 10 failed + 9 control, controls from final-pass and story-record); 16 of its rounds (48 arm runs) were lost to the 5-hour usage limit, and the replay's `lostRounds` mode (S24) reran only those at its own $50 budget (S25): 10 rounds (30 arm runs) finished, about $23.5 of the $50 spent (agents, judge and classifier), stopped at the end of its queue, no cap or usage-limit stop, and the verdict is now n = 29 rounds (20 failed + 9 control; controls from final-pass and first-pass), still provisional: `facts` does not ship (provisional), `facts+corrections` ships (provisional). The other 6 lost rounds (18 arm runs: S10, S11, S12 and S13 round 2, S1 round 2, S2 round 3) are no longer in the corpus, so the mode can't rerun them; they are listed under "Left out" in the verdict. Labelling the new findings cost about $1.19, outside the $50 replay cap. 20 + 20 still needs more controls, and a larger cap if rerun (Den's call) | agent-memory S12, Phase 5 L1, L5 and L6 | Each story records actual vs expected; a per-initiative "what the loop learned" report |
| LEARN-2 | Learn | Feedback injection | 🟡 | Briefs are live ([S16](https://github.com/denmercs/Orchestrator/pull/499)): plan, implement, review and fix prompts carry a `## Memory brief`, seeded on a repo's first step, and each story lists `memory_loaded` while `turn` rows carry `brief`; merged stories now file corrections that are counted, deduped and activated (P3 S2, [#500](https://github.com/denmercs/Orchestrator/pull/500)), activations can be vetoed from the board's weekly veto list (P3 S3, [#502](https://github.com/denmercs/Orchestrator/pull/502)), and Plan's prompt now reads them as `## Known mistakes` (LL-S2, PR pending); at merge, notes are re-verified, stamped as used and expired after 25 unused merges (S17, [#503](https://github.com/denmercs/Orchestrator/pull/503)), and `unverified` facts and decisions in the touched areas are rewritten by a cheap model whose citations code checks, with every rewrite on the veto list (S18, [#506](https://github.com/denmercs/Orchestrator/pull/506)); a correction repeated 5 times with no failures is filed as a todo story for a type, test, lint rule or Review checklist line, and retired when it merges (P4 S4, [#505](https://github.com/denmercs/Orchestrator/pull/505)); a loaded note whose files the step reads anyway is flagged `reread` and expires after 3 merges (use tracking, P4 S3, [#508](https://github.com/denmercs/Orchestrator/pull/508)); the auto-tuner changes one setting at a time after a consistent gap against expected and rolls it back when success or cost gets worse, with holdout stories on defaults (P5 L3, [#511](https://github.com/denmercs/Orchestrator/pull/511)) | agent-memory Phases 2–4, Phase 5 L3 | Briefs, corrections, promoted checks and the tuner are live |
| LEARN-3 | Learn | Model calibration | 🟡 | No model choice changes based on results; no fine-tuning by design (calibration means settings and routing). The 1-in-4 memory holdout and its comparison card are live (agent-memory P4 S1); memory auto-off per repo is live (P4 S2, sticky `auto-off.json`); model routing is live and on by default (Phase 5 L4, [#512](https://github.com/denmercs/Orchestrator/pull/512); LL-S4 default ladder, `[]` = off, and a trial-versus-usual group in the learning report): per-step trials of the neighbouring model, promoted after at least 10 merged trials when they beat the usual stories, and rolled back automatically to the recorded profile when the first 12 stories after a promotion are worse than the 12 before (Phase 5 L6, [#519](https://github.com/denmercs/Orchestrator/pull/519), initiative loop only; the same profile is blocked for 24 stories) | agent-memory Phase 4 (auto-off), Phase 5 L4 and L6 | Model routing trials promote profiles per step and repo; memory auto-off works |
| HITL-1 | Human in the loop | Threshold-based escalation | ✅ | Done for Phase 3 in S4 (#430, alert on exceptions) and S6 (#432, the advisor): case 1 is now complete (retries at their cap and the advisor couldn't fix it), and cases 1 to 3 mark the story and an alerts pass sends one ntfy and Paseo host alert each (retries at their cap, the 3× cost ceiling, the second Review blocking twice). Case 4 now has its caller (industry-parity P12, [#452](https://github.com/denmercs/Orchestrator/pull/452), HITL-4): a violated org guardrail blocks the story as a `guardrail` and sends one alert | industry-parity Phase 3 | A human is alerted only when: (1) cause-based retries hit their cap and the advisor couldn't fix it; (2) a story hits a hard ceiling of 3× its expected cost (soft caps keep auto-continuing); (3) the second Review blocks a high-risk change twice; (4) an org guardrail is violated (HITL-4). One actionable alert each; nothing else waits for a human |
| HITL-2 | Human in the loop | Models as judges | ✅ | Review, Verify, scope check and merge gate can already veto; a second Review from Opus runs on `secondReview` paths (T8), `rules/opus-review-before-ship.mdc` describes it (T10), and the merge holds when high-risk files change after it, until a person runs the second Review again (T9) | industry-parity Phase 2 (T8–T10) | Second Review runs on high-risk paths and its block holds the merge |
| HITL-3 | Human in the loop | Approval workflow and audit trail | ✅ (A2, PR #443) | Gates and the Needs-you queue exist; plans and merges are auto-approved by policy, and every decision, by a model or a human, is a timestamped line in the initiative's `activity.jsonl` with who and why (industry-parity A2, [#443](https://github.com/denmercs/Orchestrator/pull/443); A7, [#449](https://github.com/denmercs/Orchestrator/pull/449)). No Jira/ServiceNow sign-off queue by design | industry-parity Phase 4 | Every decision, by a model or a human, is in the story's timestamped decision log |
| HITL-4 | Human in the loop | Runtime guardrails, centrally adjustable | ✅ (industry-parity P11, PR [#451](https://github.com/denmercs/Orchestrator/pull/451); P12, PR [#452](https://github.com/denmercs/Orchestrator/pull/452); solid-engineering P1 S4, the PR from branch `solid-engineering-p1-s4-guard-factory`) | Done: one policy file (`~/.orchestrator/guardrails.json`, P11) is read at runtime per repo. P12 puts the checks at the call sites: a step start or advisor on a disallowed provider, a push whose diff adds a secret, a denied Verify command, and a phone push the repo forbids. A violation (or an unreadable file) stops the action, blocks the story as a `guardrail` with a `by: policy` decision naming the rule and the action, and sends one alert; the loop does not retry it. S4 puts the same checks on Factory slices (a seat start, the build gate's commands, the PR and CI-fix pushes) and on the Story pipeline (a phase start, the PR and CI-fix pushes): a violation blocks the slice (`ready: blocked`, no retry, no restart counted) or stops the pipeline (marker `guardrail-blocked`), records "by policy", and sends one alert | industry-parity Phase 5 | One central policy file, editable without redeploy, is checked at runtime per repo; a violation stops the action and escalates (HITL-1 case 4) |
| MON-1 | Monitoring | Real-time instrumentation | 🟡 | Every completed turn writes a telemetry row (step, story, model, context, cost per turn, exploration), and the Control Room, stats strip, debrief and morning brief show it; and every step now also writes a `step.end` row (done, blocked, canceled or failed, with `startedAt`, `durationMs` and `errors`), turn and `turn.stopped` rows carry `toolCalls` and `toolErrors` per turn, and the Story page trail shows step durations; and, for Claude seats, turn rows carry `toolMs` (per-tool-call duration read from the Claude transcript, this PR) with the 3 slowest shown per step node on the Story page; limits: Claude only, same machine as the daemon, includes permission waits, sub-agent calls skipped; still open: nothing is exported in a standard tracing format (OpenTelemetry export left out for now) | industry-parity Phase 4 | Every step and tool call has a duration and an outcome in telemetry, the Control Room shows step durations, and an OpenTelemetry export is available |
| MON-2 | Monitoring | Post-mortem replay | ✅ (A3, PR #444) | One per-story record (`~/.orchestrator/stories/<repo>/<initiative>/<id>/`) written when a story merges or the loop gives up: `decisions.tsv` plus `record.json` linking agent ids (transcripts stay in Paseo), the story file's git history, telemetry, CI check URLs, Verify runs and the coverage snapshot; a missing source is `null` with a reason. Kept 90 days, pruned once a day from the loop tick (industry-parity A3, [#444](https://github.com/denmercs/Orchestrator/pull/444)). The replay runner still only replays Review for the memory study | industry-parity Phase 4 (A3) | One per-story record links transcripts, story-file history, telemetry, CI logs and the decision log, kept for a defined retention, so any merged or failed story can be reconstructed from one place |
| MON-3 | Monitoring | SLAs and alerts | ✅ | Done in industry-parity S11 (PR link added when it opens): per-repo targets for completion rate, step cycle time, step error and stuck rates and cost per story, from the last 20 merged stories (none under 5); 3 stories in a row past 1.5× sends one alert on the S4 channel; target beside actual in the Control Room's Landed view. The "what the loop learned" trends report stays open | industry-parity Phase 3 | Swap the source for agent-memory L1 later |
| SIMPLE-1 | Complexity | Complexity budget | 🟡 | Size guards exist for some files and the repo has 4,000+ tests, each Phase summary now reports net source lines (stored per story at merge, solid-engineering P2-S1), and loop overhead is now measured (SC-6: Phase summary `### Loop overhead` and a stats-strip number, solid-engineering P2-S2; no trend yet); a subtraction gate now files a delete-or-simplify story when a phase adds over ~5k net lines and holds Phase acceptance until it merges (SC-7, P2-S3 subtraction gate, [#529](https://github.com/denmercs/Orchestrator/pull/529)); a rule (`rules/engineering.md`) now steers the Plan, Implement and Review prompts toward simpler code (P2-S4, [#524](https://github.com/denmercs/Orchestrator/pull/524)); the first subtraction pass removed 174 net non-test lines (P2-S5, [#530](https://github.com/denmercs/Orchestrator/pull/530)) | every phase (reported in agent-memory Phase 5 L5) | Each phase reports net lines and loop overhead; SC-6 and SC-7 hold |
| AGG-1 | Hierarchical agents | Phase acceptance | ✅ (S10, PR #435) | Each story merges on its own; nothing checks that the merged stories together deliver the phase goal | industry-parity Phase 3 | When a phase's last story merges, a Review-style agent checks the phase goal and its "Gaps this phase closes" list against what merged; anything missing becomes a todo story; the phase is done only after this passes |
| AGG-2 | Hierarchical agents | Cross-story conflict resolution | ✅ | A PR conflicting with main is the named block cause `pr-conflict`. The loop starts the conflict fixer on its own (no button), which merges main in and keeps both sides' additions and removals, with the size-ceiling marker as the named example; a failed fixer is followed by a second, and after two the story blocks and alerts. The new head goes through Verify like any new head (S8) | industry-parity Phase 3 (S8); S13 removes the most common conflict (the shared size allowlist) by moving each ceiling into its own file as a `// size-ceiling: N` marker (PR: branch `size-guard-that-parallel-stories-don-t-collide-o`) | A PR conflicting with main is a named block cause; Fix CI merges main and reconciles both sides automatically |
| AGG-3 | Hierarchical agents | Composed result | ✅ (A6, [#447](https://github.com/denmercs/Orchestrator/pull/447)) | Done in Phase 4. When a phase passes acceptance, `phase.md` gets a `## Summary` (stories and PRs, gap register rows changed, spend against caps, Attention list); when the last phase passes, `initiative.md` gets one across its phases. Built from story records and telemetry, no agent. | industry-parity Phase 4 | Each finished phase and initiative has one summary (what shipped, gaps closed, cost vs target), built by the existing debrief |

The safety checks (Verify, the scope check, the merge gate and the second
review) are never tuned by the Learn loop. Learning may change how the loop
works, never what it takes to pass.

**Human in the loop** (decided 2026-12-11): let the agent handle routine
steps; reserve human review for exceptions. By default a model supervises
routine work (Review, Verify, the scope check, the merge gate and the second
Review act as judges), and a human is pulled in only for this fixed exception
list:

1. Cause-based retries hit their cap and the advisor couldn't fix it.
2. A story hits a hard ceiling of 3× its expected cost (soft caps keep
   auto-continuing).
3. The second Review blocks a high-risk change twice.
4. An org guardrail is violated (HITL-4).

Each exception raises one actionable alert; nothing else waits for a human.

**Monitoring and metrics** (decided 2026-12-11): MON-1 to MON-3 cover what
the loop records while it runs, how any finished or failed story can be
replayed, and the targets that raise an alert when the loop degrades.

**Alert channel** (decided 2026-12-11): alerts for HITL-1 exceptions and MON-3
breaches go to (1) a phone push notification (ntfy recommended, Pushover
acceptable) and (2) Paseo host notifications on the machine running the loop.
Slack stays read-only: Paseo never posts to Slack.

**Hierarchical agents** (decided 2026-12-12): Orchestrator already follows the
root-orchestrator / specialized sub-agents / aggregation pattern. The root is
the factory manager (missions → slices → seats) and the initiative loop
(initiative → phase → story, an architect per phase, a Plan step per story).
The specialists are fresh agents per step (Plan, Implement, Review, Fix CI, PR;
plus the second Review, the advisor and the classifier), arranged per repo by
the loop tree. Aggregation within a story is the story file as shared state,
Review reconciling against the plan, and Verify and the merge gate deciding
what ships. The gaps (AGG-1 to AGG-3) are all in aggregation above the story,
and the fixes reuse existing agents rather than adding new ones (complexity
budget, SC-7).

**Sequence:** loop-tree S3 → industry-parity (Phases 2–5) → agent-memory
(Phases 1–5).

## How this stays current

- `AGENTS.md` tells every step agent: if a story closes or narrows a gap here,
  update that row (status, link the PR) in the same PR. So the change and the
  register land together.
- A row that is only narrowed stays 🟡; rewrite its **Gap** to say what is
  still missing and link the PR in it.
- A new gap gets a new ID in its area (`PLAN-4`, `EXEC-4`, …), never a reused
  one.
- The phase plans for industry-parity and agent-memory name the row IDs they
  close, so a phase review can check this table against what merged.
