# Agent loop gaps: where the loop stands against Plan → Execute → Learn

This page measures Orchestrator's story loop against the common agent
framework of three parts: **Plan** (break the goal down and choose how to work
on it), **Execute** (act step by step, check the work, keep the context it
needs) and **Learn** (look at what happened and feed it back into the next
run). It lists what the loop already does and what it is missing, and names the
work that closes each gap.

*Last updated: 2026-12-11.*

---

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
| PLAN-2 | Plan | Resource allocation | 🟡 | Model per step, skills, MCP servers, cost caps and parallelism are set by hand and never adjust to results | agent-memory Phase 5 (L2 tuning file, L4 model routing) | Model profile and loop settings per step adjust from results per repo |
| PLAN-3 | Plan | Strategy from past performance | ❌ | Plan sees only the story text, the repo and fixed prompt templates; no past outcomes, known mistakes or target | agent-memory Phase 2 (brief), Phase 3 (corrections), Phase 5 L1 (targets) | Plan's prompt carries a memory brief and an expected result |
| EXEC-1 | Execute | Stepwise, resilient actions | 🟡 | Step markers survive crashes, and stuck detection, auto-compact and caps exist, but retries are not by cause and some stalls need a manual nudge | industry-parity Phase 3 | Every block names its cause (session-died, context-full, usage-limit, same-test-failing, idle, ceremony, provider-error) and retries by cause with a cap; no stall needs a nudge |
| EXEC-2 | Execute | Interim validation | 🟡 | Strong end-of-step checks (cycle tests, Review lint/type, Verify, scope check, merge gate) but no format check on step output; a malformed `## Plan`/`## Cycles` or marker surfaces late | industry-parity Phase 3 (new story) | Malformed step output fails the step with a named cause and is retried automatically |
| EXEC-3 | Execute | Context enrichment | 🟡 | A per-story record exists (story file, state.md, outcome, telemetry) but nothing carries across stories, there is no decision log, and context-meter state is lost on restart. No vector store by design: memory is looked up by path | agent-memory Phase 2; industry-parity Phase 4 (decision log); industry-parity Phase 3 (persist meter state) | Lessons persist across stories; each story has a decision log; meter state survives restart |
| LEARN-1 | Learn | Outcome analysis | 🟡 | Outcomes, cost and rounds are recorded but there are no targets to compare against, and the memory replay verdict has no data (S12) | agent-memory S12, Phase 5 L1 and L5 | Each story records actual vs expected; a per-initiative "what the loop learned" report |
| LEARN-2 | Learn | Feedback injection | ❌ | Nothing learned flows back into later runs | agent-memory Phases 2–4, Phase 5 L3 | Briefs, corrections, promoted checks and the tuner are live |
| LEARN-3 | Learn | Model calibration | ❌ | No model choice changes based on results; no fine-tuning by design (calibration means settings and routing) | agent-memory Phase 4 (holdout, auto-off), Phase 5 L4 | Model routing trials promote profiles per step and repo; memory auto-off works |

The safety checks (Verify, the scope check, the merge gate and the second
review) are never tuned by the Learn loop. Learning may change how the loop
works, never what it takes to pass.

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
