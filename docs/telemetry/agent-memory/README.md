# Agent memory: what it is and why we're building it

This is the plain-English version of the agent memory plan, written for people.
The working plan lives in `.harness/initiatives/agent-memory/`. That folder is
git-ignored, so it exists only on the machine that runs the loop. This page is
the copy in git. Update it whenever a decision changes.

*Last updated: 2026-12-11.*

Where this work fits among the loop's Plan → Execute → Learn gaps: see
[`docs/agent-loop-gaps.md`](../../agent-loop-gaps.md).

---

## In one minute

Every step agent (Plan, Implement, Review, Fix CI) starts with an empty context.
Before it changes anything, it spends thousands of tokens running `cat`, `grep`
and `sed` to work out what the code does. The next agent on the same files does
it all again. Whatever Review found on one story is gone once that story merges.

Agent memory stores what the loop has learned in plain files in each repo. When
a step starts, plugin code (not a model) picks the 8 to 12 facts that match the
files the step will touch and puts them at the top of the prompt. The agent
reads a short brief instead of exploring.

It runs on its own: no switches, no approvals, no hand labeling. Memory is on
in every repo the loop runs in, and a repo without memory is seeded on its
first step. It has to earn its place: a no-memory holdout runs alongside it,
and memory switches itself off in any repo where it doesn't measurably help.

The goal is self-learning: the plugin makes agents better at each repo over
time through knowledge (Phase 2), corrections (Phase 3), checks and proof
(Phase 4), and tuning the loop itself (Phase 5). No model is fine-tuned; the
loop learns by changing its own settings and which model runs each step.

```mermaid
flowchart LR
  subgraph Today["Today: every agent starts cold"]
    A1[Step agent] -->|cat / grep / sed<br/>~10–24k tokens| R1[(Repo)]
    A1 --> W1[Does the work]
  end
  subgraph Planned["With memory: agent starts briefed"]
    M[(.harness/memory)] -->|code picks ≤12 lines<br/>~600 tokens| B[Memory brief]
    B --> A2[Step agent]
    A2 -->|reads only what<br/>the brief doesn't cover| R2[(Repo)]
    A2 --> W2[Does the work]
    W2 -->|merge| U[Upkeep re-checks notes]
    U --> M
  end
```

---

## Why it saves money

### 1. Exploration is the biggest cost we can avoid

From the baseline (`baseline.md`, 248 agents over 53 merged stories, up to
2026-10-09):

| Step | Agents | Exploration output per agent (chars) | ≈ tokens per agent* |
|---|---:|---:|---:|
| Plan | 56 | ~55,700 | ~24,000 |
| Implement | 118 | ~24,600 | ~10,500 |
| Review | 62 | ~45,200 | ~19,000 |

\* Characters ÷ 4, multiplied by 1.71, the measured ratio of billed tokens to
that estimate (n = 10, so treat it as rough). The counts cover reads, searches
and shell output up to the agent's first edit.

A memory brief has a hard cap: 8 to 12 lines of at most 200 characters, about
600 tokens at most.

### 2. Context is paid for again on every turn

Whatever an agent reads stays in its context and is sent again with every later
turn. Most of that is billed as cache reads, which are cheaper but not free.
When we measured on 2026-10-07, 97% of all harness tokens were cache reads.
Reading 20k tokens on turn 3 of a 60-turn session means paying for them about
57 more times.

```mermaid
xychart-beta
  title "Context carried per turn (illustrative)"
  x-axis "Turn" [1, 5, 10, 20, 40, 60]
  y-axis "Tokens in context (k)" 0 --> 80
  line "Cold start + exploration" [40, 62, 66, 70, 74, 78]
  line "Briefed start" [41, 44, 48, 53, 58, 62]
```

### 3. Fewer review rounds means fewer agents

Each failed Review round starts a new Implement agent and a new Review agent,
and both start cold. When a lesson Review already taught stops the same mistake
from coming back, those two agents never run. Phase 3 targets this, and only if
the data supports it (see below).

### 4. Looking things up costs nothing

Agents never search memory. The plugin matches file paths to areas, checks
citations by reading local files, and ranks notes. None of that needs a model.
A model runs in only two places: once per repo when sorting corrections into
categories (capped at $3, including the automatic seed on a repo's first step)
and at merge to rewrite stale notes (capped at $1).

---

## 4W1H

### What

Two layers of plain Markdown files in each repo, under `.harness/memory/`:

- **Knowledge**: *areas* (named parts of the code, each with file globs),
  *decisions* (taken from locked `architecture.md`, CONTEXT.md and README),
  and *notes* (facts, and which files change together). Each note cites
  `file:lines#hash`.
- **Corrections**: mistakes the loop has seen before, sorted into a closed
  list of nine categories (`testing · types · error-handling · conventions ·
  boundaries · security · ci-env · performance · scope`). Nobody adds new
  categories, not the model and not a human. If a mistake comes up again, its
  count goes up; it is never added twice. It becomes active on its own at ≥3
  occurrences, or ≥2 when both come from mechanical sources (Review findings,
  failed CI). If it keeps paying off (count ≥5, no failures while loaded), a
  story to turn it into a lint rule, test or checklist line is created
  automatically and merges when green like any story; the correction then
  leaves memory.

Nothing waits for a human. Instead of approvals, the safety net is the
use-time citation check, the 1-in-4 holdout, auto-off, and retiring a lesson
after 3 failures. There is an optional weekly veto list on the board
(activations, rewrites and promotions from the past 7 days, one tap to veto
each). Ignoring it keeps everything. A veto sets `vetoed:` on the note and
drops it from briefs.

```mermaid
flowchart TB
  subgraph mem[".harness/memory/"]
    S[SUMMARY.md<br/>area table + what changed this merge]
    AR[areas/*.md<br/>globs per area]
    DE[decisions/*.md]
    NO[notes/*.md<br/>facts, co-change]
    CO[corrections/category/*.md<br/>count + evidence]
  end
  AR --- DE
  AR --- NO
  AR --- CO
  CO -->|"count ≥3, or ≥2 mechanical"| ACT[active lesson]
  ACT -->|"count ≥5, 0 failures:<br/>auto todo story, merges when green"| CHK[lint rule / test / checklist]
  ACT -->|fails 3×| RET[retired]
```

**Each note's lifecycle:**

```mermaid
stateDiagram-v2
  [*] --> seeded: repo analyzer (auto on first step)
  [*] --> active: learned at merge
  seeded --> unverified: cited lines changed
  active --> unverified: cited lines changed
  unverified --> active: re-cited / rewritten, new citations pass
  unverified --> superseded: replaced (kept for history)
  seeded --> expired: not used in 25 stories
  active --> expired: not used in 25 stories
```

`active` and `seeded` notes can go into a brief with no approval; seeded notes
rank below learned ones. A note with `vetoed:` set never goes in, and neither
do `unverified`, `superseded`, `expired` or (until Phase 3) corrections.

### Why

- **Cost.** See above. Cold starts and exploration made up most of the harness
  spend we measured on 2026-10-07.
- **Repeated mistakes.** Review findings, CI failures and Plan pushback were
  lost at merge, so the next agent could make the same mistake.
- **Honesty about risk.** Research shows memory can make agents *worse*, and
  that shaped every rule here:
  - *ETH Zurich, "Evaluating AGENTS.md" (ICLR 2026)*: repo overviews written
    by a model cut task success ~3% and raised cost 20%+. Agents follow
    instructions they find in context and explore more. **→ No repo overview,
    facts only, no instructions, hard cap.**
  - *"How Memory Management Impacts LLM Agents" (ACL 2026)*: agents copy what
    they retrieve, so bad memories spread. Adding selectively and deleting
    beat letting memory grow by ~10%. **→ ≥3 occurrences to activate (≥2 if
    both are mechanical), retire on failure, expiry.**
  - *GitHub Copilot Memory*: memories cite code, are checked against the
    current branch when used, and expire when unused. **→ Use-time citation
    check, 25-story expiry.**

### Where

| Thing | Location |
|---|---|
| Memory files | `<repo>/.harness/memory/` (each repo keeps its own; nothing leaves it) |
| Memory code | `server/memory.ts`, `server/repo-analyzer.ts`, `server/repo-facts.ts`, `server/corrections.ts`, `server/correction-*.ts` |
| Seeding | `scripts/seed-memory.mjs` (and automatically on a repo's first step once S16 ships) |
| Replay | `server/memory-replay.ts`, `server/replay*.ts`, started by writing `{"root": "/abs/repo"}` (optional `costCap`, `controls`, `lostRounds`) to `~/.orchestrator/replay-start.json`; the plugin picks it up within about 5 seconds and writes the outcome to `~/.orchestrator/replay-start.result.json`. `"lostRounds": true` reruns only the pairs whose latest row is a usage-limit error, counts only its own spend against the cap, and stops at the first usage limit it hits again |
| Measurement | this folder: `report.mjs` → `baseline.md`, `verdict.mjs` → `verdict.md` |
| Full plan | `.harness/initiatives/agent-memory/` (local only) |

Work-repo memory (e.g. `lifeway-discipleship`) stays in that repo's `.harness`.
Its numbers are never committed here.

### When

```mermaid
timeline
  title Agent memory so far
  2026-10-07 : Token cost diagnosis (MCP injection, cold starts, test output)
             : Lean-loop fixes ship
  2026-10-08 : Agent memory initiative planned (4 phases)
  2026-10-09 : Baseline report written (53 stories, 248 agents)
             : Replay and verdict tooling merged
  2026-10-10 : This repo seeded (36 areas, 166 decisions, 171 facts, $0)
             : Area names fixed and re-seeded
             : Replay started, blocked on judge API key
             : Judge and classifier moved to the Claude Code CLI, no key needed
  2026-12-11 : Memory made fully automatic (no approvals, no switch, no hand labels)
             : Phase 3 and 4 open decisions settled
```

### How

```mermaid
sequenceDiagram
  participant L as Loop (startStep)
  participant SP as stepPaths
  participant LB as liveBrief
  participant FS as Story worktree
  participant A as Step agent
  participant UK as Upkeep (merge)

  L->>SP: which files will this step touch?
  Note right of SP: Plan: areas named in story text<br/>Implement: plan paths + diff<br/>Review: branch diff<br/>Fix CI: diff ∩ failing files
  SP-->>L: paths
  L->>LB: memory + paths + step
  LB->>FS: do cited lines still hash the same?
  FS-->>LB: yes / no (failures flagged)
  LB-->>L: ≤8–12 lines, loaded note ids
  L->>A: prompt with "## Memory brief"
  A-->>L: work (+ "## Memory reports" if a note is wrong)
  L->>UK: on merge: diff, loaded ids, flags, reports
  UK-->>UK: re-cite moved lines, mark changed ones unverified,<br/>expire unused, refresh seeded facts
```

The prompt tells the agent to trust the code over a note and to report any
note that turns out to be wrong.

---

## Decision log (ADR-style)

| # | Decision | Why | Rejected |
|---|---|---|---|
| 1 | Plain files under `.harness/memory/`, owned by the plugin | Easy to read, diff and fix by hand; stays in the repo | Obsidian vault, database, hosted memory (Mem0/Graphiti) |
| 2 | Code does the lookup; agents never search | Free, predictable, and keeps each step's context fresh | Search tool for agents, vector similarity |
| 3 | Look notes up by file path, not by similarity | Steps already know their files; paths are exact | Embeddings |
| 4 | Briefs hold facts and file pointers only, with a hard cap (Plan 8, Implement 12, Review 12, Fix CI 8 lines) | ETH Zurich result: instructions and overviews hurt | Repo overview, "run X / check Y" lines |
| 5 | Areas are module slices: CONTEXT.md terms, then files that change together, then folders | Folders are too coarse here (3 flat folders), single files too fine | Folder-only, file-only |
| 6 | Seeded notes rank below learned ones and are usable without approval; a `vetoed:` key excludes a note (2026-12-11) | The use-time citation check drops stale notes, and the holdout and auto-off catch notes that don't help | One bulk human approval before seeded notes are used |
| 7 | Citations are checked when a note is used; a failing note is dropped, not partly shown | Stale memory is worse than none | Trusting `verified_at` |
| 8 | Merge upkeep: code changes apply automatically; a model rewrite goes live when its new citations pass the use-time check, otherwise the note stays `unverified` (2026-12-11) | The citation check guards model text; every rewrite still shows on the weekly veto list | Holding model rewrites for human approval |
| 9 | Expire after 25 merged stories, not days | The loop's throughput comes in bursts | Copilot-style 28 days |
| 10 | A correction activates on its own at ≥3 occurrences, or ≥2 when both come from mechanical sources (Review findings, failed CI); it retires after 3 failures (2026-12-11) | Bad memories spread (ACL 2026), so a higher count stands in for the human check; mechanical sources are reliable enough at 2 | Activating on first sight; ≥2 plus a per-merge human yes/no |
| 11 | Replay past Reviews in 3 arms (none / facts / facts+corrections) before building more | Measure task success, not just tokens | Building first, measuring later |
| 12 | Replay memory is rebuilt as of each story's base commit | Stops the replay from seeing the answer | Using current memory |
| 13 | Memory is on by default in every repo the loop runs in; a repo with no `.harness/memory/` is seeded by the analyzer on its first step ($3 cap on the corrections pass). Only Phase 4 auto-off or the holdout arm turns it off (2026-12-11) | Human gates stalled it; the holdout and auto-off already protect each repo, and the board says why memory is off | Off by default, with an approved `SUMMARY.md` to turn it on |
| 14 | Phase 2 builds facts only until the replay verdict lands | No evidence for corrections yet (n = 0) | Building corrections on a guess |
| 15 | Categories are a closed list of the nine starters; anything else is dropped (2026-12-11) | Keeps dedupe and counts meaningful without anyone tidying categories | New categories added by the model or a human |
| 16 | No human gates: activations, rewrites, promotions and replay labels are all automatic. An optional weekly veto list is the only review, and ignoring it keeps everything (2026-12-11) | The citation check, 1-in-4 holdout, auto-off and retire-after-3-failures do the job approvals were meant to do | Per-merge yes/no, bulk approvals, hand labeling |
| 17 | Self-learning through settings and routing, not fine-tuning; safety checks are never tuned (2026-12-11) | Loop settings and model choice can be measured, bounded and rolled back per repo with data the loop already has; a protected list in code keeps Verify, the scope check, the merge gate and the second review fixed | Fine-tuning models on repo history; letting the tuner touch safety checks or raise cost caps |

**Pass bar.** Memory stays on in a repo only if all four hold against the
holdout: exploration tokens drop; review rounds drop ≥30% on areas with active
lessons; zero regressions with tokens per story flat or lower; task success no
worse.

---

## Where we are

```mermaid
flowchart LR
  P1["Phase 1<br/>Baseline + replay<br/>14 of 19 merged"]:::doing --> P2["Phase 2<br/>Knowledge layer<br/>0 of 5"]:::todo
  P2 --> P3["Phase 3<br/>Corrections list<br/>not planned yet"]:::gated
  P3 --> P4["Phase 4<br/>Proof + promotion<br/>not planned yet"]:::gated
  P4 --> P5["Phase 5<br/>Tune the loop<br/>held until Phase 4"]:::gated
  classDef doing fill:#fde68a,stroke:#b45309,color:#000
  classDef todo fill:#e5e7eb,stroke:#6b7280,color:#000
  classDef gated fill:#fecaca,stroke:#b91c1c,color:#000
```

**Built and merged:** exploration counted on every telemetry row (including
shell reads), each story's outcome kept in its story file, the memory file
format, the baseline report, the repo analyzer (facts and corrections), the
three-arm replay runner, the verdict script, and the merge time stamped on
story files.

**Current verdict:** from the replay on this repo (`verdict.md`): 20 complete
rounds (18 failed, 2 control), capped at $50 of the 166-round corpus, so
provisional. The null rows left in `results.jsonl` are provider failures
(the Review never ran), not results. Labels came from the model.

**Experiments.** The replay runner also runs any two-arm experiment: write
`.harness/replay/experiment.json` with a hypothesis, a pass bar (metric, which
direction is better, a minimum delta, a minimum number of rounds) and two arms
(arm B may change the prompt, a skill, the model or any agent setting). Start
it the same way, wait for the `finished` line in `run.log`, then run
`node docs/telemetry/agent-memory/verdict.mjs --run <name>`. The verdict is
`B passes`, `B fails`, `no difference` or `not enough sample`, and is copied to
`docs/experiments/<name>.md`. The `experiment` kit skill walks through it.

- Phase 2: build facts only. Facts caught the same as no memory (18 vs 18)
  with fewer wrong new findings; no lift, no harm.
- Phase 3: do not inject `facts+corrections` into Reviews (caught 12 vs 18, 6
  wrong new). Build the corrections list as a record, not prompt input.
- Phase 4: keep corrections-to-checks. Corrections repeat 35% of the time in
  replay memory (over the 25% line); 1 of 30 sampled pairs was a true duplicate.

**Next:** a bigger replay (more cap, or after more controls exist) to reach
the 20 + 20 minimum. The work-repo replay was skipped for now.

---

## Not yet started

The full picture, including work that may never ship if the data says no.

### Phase 1 leftovers

| Story | What | Status |
|---|---|---|
| S12 | Run the replay here with model labels, rewrite the verdict | PR open (work repo skipped) |
| S16 | Date baseline stories by `merged_at` | implementing |
| S17 | Backfill `merged_at` on stories merged before S15 | todo |
| S18 | Cut agent transcripts at the baseline cutoff | PR open |
| S19 | Compare s11 loader cutoffs as times, not strings | todo |

### Phase 2: Knowledge layer (planned, 0 of 5)

| Story | What |
|---|---|
| S14 | `liveBrief`: `active` and `seeded` notes (no approval; `vetoed:` excluded) whose citations still hold, capped per step |
| S15 | `stepPaths` / `planTerms`: which files each step's brief covers |
| S16 | Add `## Memory brief` to live prompts; record loaded notes; memory on automatically, seeding a repo with no memory on its first step |
| S17 | Merge upkeep: re-cite, mark unverified, expire, refresh seeded facts |
| S18 | A cheap model rewrites unverified notes; a rewrite goes live when its new citations pass the check, otherwise the note stays `unverified` |

No human tasks outside the loop. A repo is seeded on its first step, and there
is nothing to approve.

Open decisions: note eligibility (d1), paths per step (d3), what happens when
a citation fails (d4), recording loaded notes (d5), defaults (d9). The on
switch (d8) was settled on 2026-12-11: memory is on automatically.

### Phase 3: Corrections list

- **Capture** mistakes mechanically from Review findings, failed CI checks,
  review rounds, blocked reasons and Plan corrections. The category must be
  one of the nine; anything else is dropped.
- **Dedupe** at merge within the same category and area: count up, or add a
  new candidate.
- **Activate** automatically at ≥3, or ≥2 when both occurrences come from
  mechanical sources (Review findings, failed CI). There is no yes/no; each
  activation shows on the optional weekly veto list.
- **Inject** active corrections into the brief, labelled with category and
  count.
- **Score**: if the finding comes back while its lesson was loaded, that
  counts as a failure; 3 failures retire it.

Decided 2026-12-11 (no longer open):

- Phrase format: `category | area | lowercase verb-first phrase, ≤80 chars,
  no file names or line numbers`. Dedupe is an exact match on category and
  area, then the cheap model merges near-duplicates within that bucket only.
- No yes/no UI: one weekly veto list on the board, one tap to veto each.
  Silence means keep.
- Cap: 5 candidates per area; the oldest lowest-count candidate is pruned
  first.

### Phase 4: Proof and promotion

- **Holdout**: 1 in 4 stories runs without memory; a dashboard card compares
  task success first, then tokens, rounds and CI fixes.
- **Auto-off** in any repo that misses the pass bar.
- **Use tracking**: a loaded note whose files the agent reads again anyway
  isn't saving anything, so it gets flagged.
- **Promotion**: corrections that keep paying off become lint rules, tests,
  types or Review checklist lines, and leave memory.

Decided 2026-12-11 (no longer open):

- Holdout: 1 in 4 stories, chosen at random per story (seeded by story id so
  a rerun keeps the same arm), recorded in story frontmatter.
- Minimum sample before auto-off: 12 merged stories per arm in that repo.
- Promotion: count ≥5 and 0 failures while loaded. It becomes a `todo` story
  automatically, runs through the normal loop and merges when green like any
  story. Nobody reviews the proposal.

### Phase 5: Tune the loop (held until Phase 4)

Added 2026-12-11. Phases 2 to 4 make the agent know more; this phase makes the
loop itself work better in each repo: how many review rounds, when to compact,
light or full review, and which model runs each step. It reuses Phase 4's
holdout, outcome numbers and auto-off, so its stories stay on hold until
Phase 4 merges. Fully automatic: nothing to approve, no hand labels.

| Story | What |
|---|---|
| L1 | Each story gets an expected result before Plan (cost, review rounds, fix attempts, minutes), the median of recent merged stories of similar size in the same repo. After merge, its outcome records actual vs expected. Code only, no model |
| L2 | Tunable settings live in one per-repo file, `.harness/memory/tuning.json`, each with a default, bounds and history. A missing or invalid file means defaults, so the loop behaves exactly as today |
| L3 | After each merge, a tuner moves one setting one small step, only after 12 merged stories since the last change. It keeps the change only if task success holds and cost or rounds improve over the next 12 stories; otherwise it rolls back and blocks that direction for a while. Holdout stories run on defaults |
| L4 | About 1 in 10 stories per step tries a neighbouring model profile (one cheaper, one stronger). A profile is promoted when it matches task success for less, or clearly helps on high-risk work. Provider-neutral; the second Review never goes to the same model family as the first |
| L5 | A read-only "What the loop learned" section in the debrief and morning brief: targets hit or missed, settings changed or rolled back and why, model promotions, memory status, and a trend line per repo |

**Protected, never tuned.** A list in code keeps these out of the tuner's
reach: Verify, the scope check, the merge gate, the second review, review
severities, raising cost caps, and dropping review rounds below 1. The tuner
cannot write those keys, and the loop ignores and flags them if they appear in
the tuning file.

### Ideas considered and parked

- **How-it-works prose** in notes: parked because the evidence says prose can
  lower success. To be revisited for the worst-explored areas once Phase 4
  shows where briefs fail.
- **Memory graph viewer page**: out for now.
- **Vector stores / hosted memory (Mem0, Graphiti)**: the upgrade path if notes
  ever outgrow tags and paths.
- **Shared memory across repos or users**: out of scope.

---

## Glossary

- **Brief**: the `## Memory brief` section the plugin adds to a step's prompt.
- **Area**: a named slice of the code with file globs. Rename or merge areas
  by editing `SUMMARY.md`.
- **Seeded**: written by the repo analyzer. Usable without approval, ranked
  below learned notes.
- **Veto list**: an optional weekly list on the board of activations,
  rewrites and promotions from the past 7 days. A veto sets `vetoed:`;
  ignoring the list keeps everything.
- **Citation**: `path:from-to#hash`, the first 8 hex characters of a sha1
  over the cited lines.
- **Holdout**: stories that run without memory, used for comparison.
- **Arm**: one replay condition: `none`, `facts`, or `facts+corrections`.
