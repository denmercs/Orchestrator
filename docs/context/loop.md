# Loop

Part of the vocabulary; index in CONTEXT.md.

## Loop step skills

The skills an initiative loop step loads: the extras of the Skills drawer phase that the step maps to. plan and diagnose → Plan, implement and fix → Implement, review → Review, pr → Done. Code: `LoopStep` in `shared/initiative-loop.ts` names the steps; the extras come from `Phase.extras`, with `required` ones added back through `phaseSkills`, as for the pipeline. They reach the loop agent by the Worktree copy into the story worktree, and the step prompt names them with "Also use these skills: …", left out when there are none. A ref that can't be found is a warning on the story, never a failed step.

`Phase.runs` is pipeline-only. The skill a phase runs carries its own `.harness/state.md` contract, which would fight the step prompt, so a loop step loads only the extras. The pipeline switch (`enabled`) does not affect loop step skills: they load whether the Story pipeline is on or off.

Review is an audit container. No skill is forced into it by default; the loop's review step loads whatever the user adds to the drawer's Review phase.

A repo in light review mode drops peer-review and review-patterns from Review at round 2 and later (see **Light review**).

_Avoid_: loop skills, step extras.

## Loop tree

A repo's own loop as a graph of phases, saved per repo. The loop runs it (see **Run time**). Code: `LoopTree`, `TreePhase`, `defaultTree`, `parseTree`, `validateTree` in `shared/loop-tree.ts`; the store in `server/loop-trees.ts`.

- A **tree phase** has `id` (kebab-case), `label`, `kind` (`plan`, `diagnose`, `implement`, `review`, `custom`, `open-pr`, `fix-ci`), `runs` (a Skill ref or null), `extras`, optional `profile` and `role`, `onPass` and `onFail` (a phase id, or null to end the run) and an optional `retries`. A tree also has `start: { story, bug }`, the phase a story begins at and the phase a bug story begins at. Tree and phase are strict: an unknown key such as `maxFixes` is refused. `maxFixes`, `reviewRounds`, `closeOnMerge` and `testingSkill` stay in the repo's pipeline file. `retries` is an override only: absent means the repo file's limit (`reviewRounds` for review, `maxFixes` for fix), and `defaultTree` never sets it, so a saved tree holds no copy. `runs` is data only for now: the loop still runs extras. `retries` is honoured (see **Run time**).
- **Default tree**: `defaultTree(config)` is the built-in loop (plan, diagnose, implement, review, pr, fix) with `start: { story: "plan", bug: "diagnose" }`, mirroring `reconcile`: plan and diagnose both pass to implement, implement to review, review to pr, and each step's skills and profile taken through `STEP_PHASES` and `phaseSkills`, so team-required extras stay. Review fails back to implement, a failed PR goes to fix and back. Its `config` is the host pipeline settings with the repo's `.orchestrator/pipeline.json` applied (`repoPipelineConfig`), as the loop's stories get them.
- **Validation rules**: ids are unique and kebab-case; `kind` is one of the list; every edge points at a phase; both `start` entries name phases and the pass path from each reaches an `open-pr` phase; and every cycle contains at least one `onFail` edge (the default's review loop and pr/fix loop are valid; a loop of `onPass` edges alone is refused). The cycle rule is the lead's reading, awaiting Den's confirmation. Each message names the phase it is about.
- **Store**: `~/.orchestrator/loop-trees.json`, `{ [absoluteRepoPath]: tree }`, written through a temp file and rename. Repo paths are resolved (`path.resolve`) before keying, and writes are queued so two saves at once both land; a write failure returns `{ ok: false, error }`. A repo with no saved tree gets its default computed from its config. A file that can't be read, or an entry that is invalid, reads as the default with an error and is never rewritten; saving over an unreadable file is refused until it is fixed or deleted. Copy from a repo with no saved tree copies its computed default. RPCs: `orchestration.loop-tree.{get,save,reset,export,import,copy}`; save and import validate first and return `{ ok, error }`.
- **Run time**: a phase's `id` is its identity (the `step:` in the story's meta, the `loop-step` label, telemetry and the context card); its `kind` is its behaviour (the `loop-kind` label). Each kind behaves as a built-in step (`open-pr` as `pr`, `fix-ci` as `fix`), which keeps owning the prompt, the done marker, supervision, agent-config overrides and the testing skill; the next phase comes from the phase's `onPass` / `onFail` edge. The kind-to-step map is `KIND_STEPS` in `shared/loop-tree.ts`, which the context meter also reads, so a renamed implement phase gets the implement context policy. `server/story-tree.ts` holds the helpers.
- **Snapshot**: at `startStory`, a repo with a saved tree has it written to `<worktree>/.harness/loop-tree.json` (git-excluded), and every later read of that story uses the file, so saving a different tree never changes a story already running. The loop reads the saved tree only (`readSaved` in `server/loop-trees.ts`, sync). A repo with no saved tree writes no file: the default tree is computed live, so drawer skill and profile edits still reach running stories as before. That is also how a story started before this existed (no snapshot) resumes. A snapshot that can't be read falls back to the default tree with a console warning.
- **Retries**: on a review phase's `onFail`, `retries` replaces `reviewRounds`; on the fix-ci phase the `open-pr` phase's `onFail` points at, it replaces `maxFixes`. Absent means the repo file's limit, then the host setting.
- **Not run yet**: a `custom` phase blocks the story ("custom phases run from S4"), and so does a phase whose `onPass` is null before the PR is opened. Running a custom phase and the editor UI come later.

_Avoid_: pipeline (that is the Story pipeline and its drawer phases), workflow.

## Worktree copy

How drawer skills reach a new story agent, whether a Story pipeline phase or an initiative loop step starts it. `installSkills` copies each non-`installed` Skill ref from its source into the story worktree: for a pipeline phase the `runs` skill and the extras, for a loop step only the extras of its phase (see Loop step skills).

- a skill folder goes to `.claude/skills/<folder>`, `.cursor/skills/<folder>`, `.agents/skills/<folder>` and `.kiro/skills/<folder>`, named after its folder, not its frontmatter `name`;
- a command goes to `.claude/commands/<folder>.md` and `.cursor/commands/<folder>.md`.

The copied paths are added to the worktree's `info/exclude` so they never show up in git. A path the repo already commits is left alone. `installed` refs are skipped because those skills are already global. When two refs in one phase resolve to different skills with the same folder (two sources that both have `review/`, or `engineering/review` and `personal/review` in one source), the first one in ref order keeps the folder and the second is skipped with a warning naming both; the same skill listed twice is copied once, quietly. This copy is the only way skills are "installed", and it happens per worktree.

_Avoid_: install (on its own, which reads as global), sync, deploy.

## Gate

A point where an agent is paused waiting on you. A story has at most one gate, decided by its status alone:

- **plan**: `awaiting-approval`. Text "Plan awaiting approval".
- **merge**: `pr-open` with CI `green`. Text "PR #N ready to merge", or "PR ready to merge" with no PR number. Pending or failing CI is not a gate.
- **stuck**: `blocked`. Text is the blocked reason, or "Blocked" when there is none. Loop supervision blocks a story once its retries run out, when the evidence says it is stuck (see **Stuck**), or while its session waits on a permission request.

Each gate carries `board` (the board's selection key, `boardKey(board)`: `repo` + `"\n"` + `initiative`), `storyId`, and `where` (initiative title and phase label, "Orchestration Redesign · Phase 1"). `gatesOf(boards)` lists them in board order, then story order. A board whose state is null or failed to load has none. `needsYou(story)` is "has a gate", and the epic board's "Needs you" group and badges use it. Gates carry no time: stories have no timestamp. Code: `shared/gates.ts`.

_Avoid_: blocker (for any gate), task, todo, action item.

**Gate action**: acting on a story's gate from outside its session (`gateAct`, `orchestration.gates.act`, with the board key, story id and action). Seven actions, each belonging to one gate:

- **approve** (plan): sends "Approved. Go ahead." to the story's agent. Frontmatter is untouched; the planner's own `plan-done` moves the story on.
- **changes** (plan): sends nothing and returns the agent id, so you can open the session and say what to change.
- **nudge** (stuck): sends the nudge message, then reopens the story.
- **restart** (stuck): Start fresh on the agent (the context watch's fresh adapter), then reopens the story; the new session's id comes back. The fresh adapter's own refusals pass through.
- **retry** (stuck): what it does depends on the story's `block_kind`, which every block writes:
  - `start` (could not start), `pr` (PR failed to open, closed, or missing), `ci` (CI fix limit or a failed fix push): reopen only, and the loop picks the story up again. `ci` also clears `fix_attempts` and `fixed_sha`.
  - `stuck`, `step` (implement-blocked, an unticked cycle after implement-done, the review-failed limit), or none (older blocks): session open → reopen, then send the retry message; session ended or gone → the loop starts the same step, round and cycle in a fresh session, whose id comes back. With no agent set, reopen only.
  - Refused while an open session waits on a permission, and for a `pr` block whose PR is still closed (reopen it on GitHub first).
  - If the retry message can't be sent, the story stays reopened and the error comes back.

  The retry button sits on a blocked story's inline panel and in its Details drawer.
- **continue** (cost): raises the story's **Cost cap** by the base cap and reopens it. Marker running and session open → sends the continue message; session ended → the loop starts the same step in a fresh session; marker already done → nothing more. Refused off a cost-cap block. Retry on a `cost-cap-left` block behaves the same.
- **leave** (cost): marks a `cost-cap` block as `cost-cap-left`: it stays blocked on the board but drops out of Needs you. Refused off a cost-cap block.

Reopen puts the story back to `blocked_from` and clears `blocked_reason`, `blocked_from`, `block_kind`, `waiting_on`, `stalled`, `stalled_cause`, `cause_tally`, `backoff_until`, `idle_turns`, `fail_tests`, `fail_runs`, `ceremony_turns` and `fail_edits` (a `step` block also sets its state.md marker back to `<step>-running`), so the loop's marker flow and supervision pick it up again. An action is refused, with nothing sent, when the story is not on that board, its status no longer matches the action's gate ("S12 is now implementing, not awaiting approval."), it is waiting on a permission (answer it in the session), or it has no live agent (none set, unknown, or archived; a closed or errored session counts too, except for restart, which can start fresh from one, and retry, which follows its own rules above). There is no action for the merge gate. Code: `server/gate-actions.ts`.

## Step bar

The five-segment bar that shows where a story is: **Plan**, **Implement**, **Review**, **PR**, **CI watch**. Each segment is `done` (finished), `now` (running), `gate` (waiting on you) or `todo` (not reached). Steps before the current one are `done`, steps after it `todo`. With it come a node sub-label (`sub`), a panel line (`detail`) and a button label (`cta`, a label only).

| status | bar | sub |
|---|---|---|
| `todo` | todo ×5 | "Ready to start" if `ready`, else "after S0" (first dependency not merged in the board) |
| `planning` | now on Plan | "Planning" |
| `awaiting-approval` | gate on Plan | "Plan awaiting approval" |
| `implementing` | now on Implement | "Implementing" |
| `reviewing` | now on Review (the loop's PR step also runs here) | "Reviewing" |
| `pr-open`, CI pending, `""` or `none` | done ×4, now on CI watch | "CI running" |
| `pr-open`, CI `failing` | done ×4, now on CI watch | "CI failing" |
| `pr-open`, CI `green` | done ×4, gate on CI watch | "Ready to merge" |
| `blocked` | gate on the `blockedFrom` step (Plan when empty or unknown) | "Stuck · no progress"; `detail` is the blocked reason or "Blocked" |
| `merged` | done ×5 | "Merged #N", or "Merged" with no PR |
| anything else | todo ×5 | the status text |

- **Track**: `plan` or `diagnose`, which first step the story runs. On `diagnose` the first label is **Diagnose** instead of Plan, and the planning texts read "Diagnosing" / "Diagnosis awaiting approval". The bar itself is the same. It comes from the story's `track:` frontmatter (`EpicStory.track`, read by `readStories`); anything other than `diagnose` is `plan`. See Diagnose track.
- **blockedFrom**: the status a blocked story was blocked from, read from its `blocked_from` frontmatter (written by `block()` in `server/initiative-loop/common.ts`), `""` when unset.
- **Context bar** (`$`): a second bar under a board node's step bar, shown only for a running or `blocked` story with an `agent` (`planning`, `implementing`, `reviewing`, `pr-open`, `blocked`). It fills to the session's context used / max, coloured by level (ok green, amber, red), with a red **act marker** at the red threshold / max. No reading (no used or max, gone agent, failed call) means no bar. Code: `contextAgents` and `nodeContext` in `client/epic-board-model.ts`, read through `contextSessionsRpc`.
- **Initiative badge**: one badge per board, first match wins: **Needs plan** (no stories, no plan), **Planning** (no stories, a plan), **Done** (every story merged), **Needs you** (any story with a gate), **In progress** (any story planning, implementing, reviewing or `pr-open`), **Ready** (any `ready` story), otherwise **In progress**. It uses `needsYou`, so it agrees with the gate queue.

Code: `shared/story-steps.ts`, `stepBar(story, track, stories?)` (`stories` is the board, to name the dependency a todo story waits on) and `initiativeStatus(state)` (an `EpicBoardState`).

_Avoid_: progress bar, pipeline, stepper (for the bar); stage, phase (for a step); status pill (for the initiative badge).

## Diagnose track

The way a bug story starts: a Diagnose step instead of Plan. A story whose frontmatter says `track: diagnose` starts on the `diagnose` loop step (`startStory`). The bug's Jira key and link come from frontmatter `jira:` and `jira_url:` (`StoryContext.ticketKey`, `ticketUrl`), and the step prompt names both under `## Bug`. The Diagnose agent reproduces the bug, finds the cause, and writes `## Plan` and `## Cycles` into `.harness/state.md`, the first cycle a failing regression test. Then it sets `diagnose-done` without asking anyone.

There is no gate. `reconcile` hands `diagnose-done` straight to Implement, as it does `plan-done`, so Implement, Review, PR and CI watch run unchanged and the story is never `awaiting-approval`. `diagnose-blocked` blocks the story with the reason on the next line. A turn that ends with neither marker is stalled and nudged by Loop supervision, since nobody is waiting on it. While it runs the story's status is `planning` (the first step of the bar, labelled **Diagnose**). Diagnose loads the Plan phase's extras (`STEP_PHASES.diagnose = "plan"`) and runs on the Plan step's profile, Opus when unset; it has no profile row of its own. On product repos (every checkout except Orchestrator and gihimo) Diagnose is forced to `cursor/grok-4.7` instead: Opus is strictly Plan (Den, 2026-11-15). Code: `STEPS.diagnose` and `MARKERS` in `shared/story-method.ts`, the diagnose branch of `reconcile` in `server/initiative-loop/turn-end.ts`.

_Avoid_: bugfix track, triage (for the track); diagnosing (as a status).

## LoopHost

The host port the initiative loop uses for agents and workspaces instead of calling Paseo types directly. Code: the `LoopHost` type in `shared/loop-host.ts`, with no Paseo imports, and `paseoLoopHost` in `server/loop-host-paseo.ts`. The loop names what it needs: list step agents, refresh a session, send or steer a nudge, read a recent timeline, create, refresh and archive a story worktree, start a step agent, and read plan usage and runner profiles. Turns and permissions reach the loop as `LoopTurnEnded`, `LoopPermissionRequested` and `LoopPermissionResolved`, and `server/plugin/events.ts` maps Paseo's hook events onto them (`loopTurnEnded` and friends in `server/loop-host-paseo.ts`). `server/initiative-loop.ts` and its modules in `server/initiative-loop/` import nothing from `@getpaseo`; a test asserts it.

Paseo is the default and the only path run day to day: the plugin entry (`index.server.ts` and the `server/rpc`, `server/plugin` files it wires) wraps the plugin's `paseo` handle with `paseoLoopHost(paseo)` at each call into the loop. Runner profiles are read through `RunnerProfiles` (`{ config: { get() } }`), which Paseo satisfies. Tests use `fakeLoopHost` in `test-support/fake-loop-host.ts`, and `server/loop-host.contract.test.ts` drives a story step on it alone.

Factory slice seats stay on Paseo: `factorySeatTurnEnded` in `server/factory-slice-stuck.ts` runs first on every turn end, and the loop ignores `factory-seat` agents.

Later work, still on Paseo calls: architecture sessions (`server/harness-architect.ts`), the factory tick and its manager, and the Board.

_Avoid_: Paseo adapter (for the interface name alone; say LoopHost or host port in loop code).

## Headless runner

Runs the initiative loop with no Paseo. `createInitiativeLoop` is unchanged; a second `LoopHost`, `cliLoopHost` in `server/loop-host-cli.ts`, makes story workspaces with `git worktree` and runs each step as one child process on an agent CLI. A child's exit is the turn end: `poll()` hands it back as `LoopTurnEnded` (`completed` on exit 0, `failed` with the stderr tail otherwise). The CLI differences (command, model and mode flags, resume support) are data in `AGENT_CLIS` in `server/agent-clis.ts`, keyed by the Paseo provider ids `claude | codex | cursor | opencode`; a test asserts no CLI name appears in the host or the runner. A role (`deep`/`fast`, by the same `STEP_TIER` map as agent profiles) picks the CLI and model; with no role set, `config.provider` is read as `cli/model`. Roles come from `hosts.cli` in `.orchestrator/pipeline.json` (parsed by `parseRepoPipeline`, ignored by Paseo) or the `--agent`, `--deep` and `--fast` flags, which win.

`runHeadless` in `server/headless-runner.ts` owns the poll loop: drain `poll()` into `loop.onTurnEnded`, `loop.tick()` every `--every` seconds, stop on Ctrl-C or with `--until-idle` when nothing runs and no story is in a step the loop drives. `--approve <story>` sends `APPROVE_MESSAGE` to the plan agent. `bin/orchestrator.mjs loop` is the entry. Sessions persist in `~/.orchestrator/headless-sessions.json`; on load a record marked running whose process is gone becomes `closed`, and the loop's normal supervision replaces it. `sendToStep` to a running child queues the text for its next run (no mid-turn steering); to an ended one it resumes (`claude`) or starts a fresh run with the text plus the resume line. No timeline, permission events or plan usage on this host. `test-support/fake-agent-cli.mjs` is the fake CLI the tests use.

_Avoid_: CLI adapter, headless mode (say Headless runner).

## Loop MCP server

Runs the initiative loop for an IDE agent with no Paseo. The engine is unchanged; a third `LoopHost`, `mcpLoopHost` in `server/loop-host-mcp.ts`, runs no process. `startStepAgent` and `sendToStep` put a prompt in a per-repo queue file (a pending session, idle with no active turn); `take()` hands the oldest one out and marks the session running; `complete(id)` returns a `completed` `LoopTurnEnded`. The worktree methods come from `cliLoopHost`.

`createLoopMcp` in `server/loop-mcp.ts` builds the loop with `createCliInitiativeLoop` (shared with `runHeadless`) and a registry of its own. Every tool starts each target initiative once per process, then ticks, so supervision, CI watch and merges move on. The tools are plain functions plus `createLoopMcpServer` (stdio, `orchestrator mcp`): `loop_status` lists initiatives, phases and story statuses; `next_step` hands out the queued prompt with its story, step and worktree (the same step again until it is recorded), or says `waiting for plan approval`, `waiting for merge` or `blocked: <reason>` with no prompt; `record_marker` checks the marker against the step's answers, writes it into the worktree's `.harness/state.md` and reports the turn end to `loop.onTurnEnded`; `open_pr` returns the PR the engine opened, or reopens a story blocked at the PR step so the engine retries.

Plan approval is the human's, in chat, then `record_marker plan-done`; a Plan turn ends with `record_marker` and no marker once `## Plan` is written, which the engine turns into `awaiting-approval`. No mid-turn steering, timelines, permission events or plan usage. One host per initiative: no lock stops a Paseo plugin and this server driving the same one. The portable skill is `skills/plan/orchestrator-loop/SKILL.md`.

_Avoid_: IDE plugin, MCP adapter (say Loop MCP server).

## Block cause

Why the initiative loop blocked a story, written as frontmatter `block_cause` by `block()` beside `block_kind`. One of 16 names from `shared/block-cause.ts` (`session-died`, `provider-error`, `usage-limit`, `context-full`, `same-test-failing`, `idle`, `ceremony`, `bad-output`, `pr-conflict`, `cost-ceiling`, `second-review`, `guardrail`, `verify`, `ci`, `permission`, `paused`), each with plain words in `PLAIN_CAUSE`. `causeOf` is the one classifier: a stuck signal, a failed turn's error or a dead session's `lastError` (through `classifyFailure`; a full context wins), a conflicting PR or a gate. `block_kind` still says what Retry redoes and is unchanged; the cause says what went wrong. A tree-less setup stop is `guardrail`, a PR a person closed is `paused`, an agent-declared `*-blocked` marker is `bad-output`. Every `block(` call must pass one (a source-scan test checks), and every `block_kind: null` clear also clears `block_cause`. The Control Room card shows the plain words in its header and the Manager push line names them. Factory slices and the Story pipeline write `block_kind` alone. Stories blocked before this are not backfilled.

_Avoid_: block reason (that is the free text `blocked_reason`), block kind (what Retry redoes).

## Recovery policy

What the loop does when a step goes wrong, by cause. `nextRecovery(cause, tally, { cap, until? })` in `shared/recovery.ts` is the pure table: for each block cause it answers `retry` (with how: `nudge`, `restart`, `restart-after-backoff`, `fresh-compact`, `merge-main`), `wait` (until a time), `advise` or `escalate`. `recover(ctx, story, cause, evidence)` in `server/recovery.ts` reads the story's `cause_tally` (frontmatter, like `same-test-failing:2,idle:1`), asks the policy and acts: sends the nudge, starts the step again, writes `backoff_until`, writes `paused_until`, or blocks with the cause. The cap is `maxRetries` (default 2) per cause; at the cap the answer is `escalate`. `provider-error` backs off 60 s, then 300 s. `usage-limit` waits for the reset and is never counted. `cost-ceiling`, `second-review`, `guardrail`, `verify`, `ci`, `permission` and `paused` escalate at once. `advise` is treated as `escalate` for now. Supervision, the mid-turn watch, the turn-end stuck path and the worktree-gone check all go through `recover`. The tally clears on a new step, round or ticked cycle, on reopen, Retry and Continue; progress also clears the stuck causes. The factory slice's stuck path keeps its own `stuck_nudged`.

_Avoid_: retries counter (the old shared `retries` field), retry-limit (the old block kind).

## Manager push

The initiative loop telling a repo's factory manager what needs the human, so nobody has to run a poller. After each tick, off the loop's chain, it reads the loop's own stories (not the ones a factory slice owns) and sends the manager one `[system]` steer per new event: a story blocked (with `block_kind` and reason, and what to do, by the Control Room board's card rule, so Leave stopped and a manager pause stay quiet), a story waiting on permission, a PR opened, a story merged (only within a day of `merged_at`), a subtraction story filed by the gate (`subtract-filed`, keyed by the story id), and the story's current step agent in `error`. Each event has a key (the block's `blocked_at`, the PR number, the agent id), and keys already told are kept in `~/.orchestrator/manager-push.json` (beside the loop registry), so a tick or a restart never resends one. With no record (the first run) or one that won't parse (logged), the pass seeds it with what is true now and sends nothing; the record is written to a temp file and renamed into place. When the manager has heard nothing for 45 minutes while loop stories run, it gets one heartbeat line listing them and their steps.

The manager for a repo is, in order: a live session labelled `loop-manager: <repo root>` (so any session can be named the manager), the id in `.harness/factory/manager.md` while Paseo still has it, else a live `kind: factory-manager` session (not a mission's) whose folder is the repo root. Never a step, conflict-fixer or seat session, and the push never creates one: no manager, no send. A send that throws is logged and left untold, so the next tick tries again. One that takes over 20 seconds is "maybe delivered": its manager gets nothing more until it settles, and if it lands it counts as told, so a slow resume never gets the line twice. The agent list and session refreshes time out after 20 seconds too, so a pass always ends, and one repo whose manager can't be read doesn't stop the others. Paths match case-blind and slash-blind. The `managerPush` loop setting (on by default; the drawer's "Tell manager" row) turns it off. Code: `server/manager-push.ts`, wired in `tick` in `server/initiative-loop/supervision.ts`.

_Avoid_: watcher, poller (for this; those were the hand-run shell scripts it replaces).

## Alerts

The one place the loop alerts the person, only for the four HITL-1 exceptions. A block site writes `alert: <cause>` beside `block_cause` (`block()` takes it as an optional last argument): retries at their cap (`recover`), the cost ceiling at 3× the story cap (`cost-ceiling`), a second Review with findings twice (`second-review`), and `blockOnGuardrail(story, rule, reason)` (`guardrail`; Phase 5's check will call it). Other blocks never write it, so repo-setup `guardrail` blocks and Verify or CI give-ups stay quiet. After each tick, off the chain, `server/alerts.ts` reads blocked stories with `alert` set; each gets the key `<story path>:<cause>:<blocked_at>` and is sent once through ntfy (the `alerts.ntfyTopicUrl` setting) and the host notification (`alerts.host`), recorded per adapter in `~/.orchestrator/alerts.json` so a failed adapter is retried alone. The first run seeds the file without sending. The ntfy text carries no token or repo path.

## Guardrails

One org policy file, `~/.orchestrator/guardrails.json` (in the person's home, never in a repo, never synced), read fresh on every check so an edit needs no restart. `checkGuardrail(policy, repo, action)` in `shared/guardrails.ts` is the pure check: it finds the first `repos` entry whose `match` glob fits the repo's origin URL (https and `git@host:` forms alike, `.git` dropped) or its path, then checks the action against that entry and returns `{ rule, reason }` or null. No matching entry means no rules. The four actions: `model` (provider not in `providers`), `push` (an added line matches a secret pattern), `command` (a Verify command matches a `deniedCommands` glob) and `outbound` (`ntfy` when `phonePush` is false). `secrets` is `"default"` (built-in private key, cloud key and token patterns), `false`, or an array of regex sources added to the default; absent means no scan. A secret violation names the pattern and the added line's number, never the line. `readGuardrails(home?)` in `server/guardrails.ts`: a missing file is no rules; bad JSON, a wrong shape, an unknown key or a bad regex sets `error`, and then every check, matched repo or not, returns rule `policy-unreadable` (fail closed). `violationAt(path, action, home?)` is the shared check: it cuts `path` at `/.harness/` to find the repo (so an initiative story file, a worktree's `.harness/story.md` and a repo root all work), reads, checks and returns `{ rule, reason }` or null; it never throws, and a failure inside it is a `policy-unreadable` violation. `guard(story, action, home?)` calls it and on a violation calls `blockOnGuardrail`, then returns false. The helpers in `server/guardrail-calls.ts` (`guardProvider`, `guardModel`, `guardPush`, `guardCommands`, and the pure `providerViolation`, `pushViolation`, `commandViolation`) take the policy `home`; the loop passes `guardHome(ctx)`. Factory and the Story pipeline get a `GuardrailPorts` (`{ home, alert }`, `alert` is `alerts.send`; absent means no guard). Factory: `startSeat` checks the seat's provider (a refusal is a `GuardrailRefusal` that `launcher` and the tick's seat loop turn into a block, with no fallback config tried), `buildGateProblems` checks the format and gate commands before running them, and `leaveShip` passes a `beforePush` to `openStoryPr` and `pushStoryFix`; `blockSliceOnGuardrail` blocks an initiative story as `guardrail` with a `policy` decision, puts the slice at `ready: blocked` without counting a failed round, and sends one alert. Story pipeline: `startPhase` checks the provider before creating the agent, and `openPr` and `finishFix` pass `beforePush`; a violation writes marker `guardrail-blocked` with `Guardrail <rule>: <reason> (by policy)`, which no step advances on, and sends one alert built with `alertEvents`. The phone push still goes through `alerts.send`, which applies `ntfyAllowed`.

```json
{
  "repos": [
    {
      "match": ["github.com/example-org/*"],
      "providers": ["claude"],
      "phonePush": false,
      "deniedCommands": ["*--deep*"],
      "secrets": "default"
    }
  ]
}
```

## Repo targets

`server/repo-targets.ts` turns a repo's merged stories (by `merged_at`, from every initiative under `.harness/initiatives`) into five per-story numbers: cost, step cycle time, step error rate, stuck rate (`### Blocked` entries per step run) and completion (no Blocked entry). `targetsFor(repo, source)` gives each metric a target (the median of the last 20 stories; completion uses the mean share; none under 5) and the latest story's actual. A breach is the latest 3 stories each worse than 1.5× the target from the stories merged before them. The Alerts pass sends it (`schedule(targets, breaches)`) keyed `<repo>:<metric>:<first story of the streak>`, so it alerts once and only a new streak alerts again. The story files and telemetry sit behind `TargetSource`, so agent-memory L1 can replace them; `createRepoTargets` memoises on the merged-story ids and the telemetry file's size and mtime. The Control Room's Landed view shows target beside actual (`GET api/targets?repo=`).

## Advisor

What the loop does when the same test keeps failing past its retry cap. `nextRecovery` returns `advise`; `recover` calls `adviseOnce` (`server/advisor.ts`), which starts one read-only agent on Review's deep config (Claude in `plan` mode, Cursor in `ask` mode), labelled `loop-step: advisor`, and sets `advised_at`, `advised_for: <step>:<round>` and `advisor_agent` on the story. It gets the cycle line, the failing names, their root-cause group, the last two brief log tails and the story diff, and answers in three lines. When its turn ends, `finishAdvice` writes the reply under `## Advisor` in state.md (capped at 1,500 characters) and starts a fresh Implement agent whose prompt starts with "Read `## Advisor` first" (label `loop-advised: 1`). Once advised, same-test-failing gets one more nudge, then blocks with an alert. An advisor that can't start, dies, times out (30 minutes, `checkAdvisor` on the supervision tick), replies with nothing or fails blocks with an alert; one the person stopped blocks without one. `supervise` leaves a story with `advisor_agent` alone. Telemetry rows from the advisor carry `step: "advisor"`. Folds in telemetry-and-token-savings S20.

## Review findings

The checklist a Review agent writes under `## Review findings` in `.harness/state.md`, and the plain-code decision the plugin makes from it. Code: `readFindings` and `afterReview` in `shared/story-method.ts`, used by both the initiative loop and the Story pipeline.

- **Finding**: one checklist line, `- [ ] blocking: file:line — what is wrong — what would fix it` or `- [ ] non-blocking: …`. **Blocking** means it is wrong: an acceptance check not met, a bug, a security gap, a failing test, lint or build. **Non-blocking** means it works but should improve: naming, readability, a missing edge-case test, a repo convention. An untagged checklist line counts as blocking. "follow-up:" lines are not findings.
- **Review lists only**: the reviewer writes every finding, blocking and non-blocking, and never fixes: it edits no source or tests, only `.harness/state.md`, `.harness/pr-body.md` and any follow-up story file it files. It still runs the full gate and writes `## Preview` and the PR body. A fresh agent on the Implement profile fixes the unticked lines in the fix round, and the next review checks them. Review asks for no commit subject; the plugin commits the fixes under the fix round's own.
- **Fix round**: the Implement step at round > 1. It fixes every unticked finding, blocking and non-blocking, and ticks each one. It may tick a non-blocking line it judges wrong with "— won't fix: <why>".
- **Re-review**: Review at round > 1. It checks each ticked line, unticks any that isn't fixed, and adds only new blocking lines, so the rounds settle instead of finding new nits each time. It lists only and fixes nothing, as the first review does.
- **Decision** (`afterReview`), on `review-done`: no unticked finding opens the PR. Otherwise a fix round (the initiative loop records it, and a block, as a `Review round` entry in the story's `## Outcome`), until `reviewRounds`. At the limit, an open blocking finding blocks the story (the pipeline writes `review-blocked`). Open non-blocking ones go to the PR as **unfixed**, listed under "Not fixed in review (non-blocking)" in its body (`openStoryPr`'s `unfixed`). The reviewer's marker doesn't choose; an older reviewer's `review-failed` with no checklist still gets a fix round.

- **Light review**: a repo's opt-in Review, `"reviewMode": "light"` in `.orchestrator/pipeline.json`, for repos that run lint, type-check, the full suite and build themselves before they merge. Round 1 is the same review with the same extras (peer-review and review-patterns when the repo adds them), but it runs only the story's own test commands (`**Commands:**` in `## Plan` and the `## Cycles` lines), not the full gate. Both light prompts (`LIGHT_LINT`) also run the repo's lint on only the files changed in the diff and its light type-check, each only when the repo's AGENTS.md gives that command (a changed-files lint command, a light type-check command), and any lint or type error is a blocking finding; the full suite, full lint and build are left to the pre-merge check. Rounds 2 and later get a short fix check (`LIGHT_REREVIEW` in `shared/story-method.ts`): read only `## Review findings` and the diff, check each ticked fix is in place, run the story test that covers it, the changed-files lint and the light type-check, untick what isn't fixed, add only blocking lines for something a fix broke, and keep `## Preview` and the PR body. Those rounds don't load `LIGHT_REVIEW_SKIPS` (peer-review, review-patterns; `reviewRoundSkills` in `shared/pipeline.ts`), so the skills aren't copied or named. Severities, `reviewRounds`, the markers, the decision, supervision, the rules block and the testing guidelines are the same in both modes. The findings-only prompts are not reused: they re-review the whole diff and must not write the PR body. `findingsOnly` (the memory replay) wins over light. Code: `StepExtra.light`.

_Avoid_: nits, must-fix, severity levels beyond these two.

## Size guard

The check that stops a source file growing past 1,000 lines. Code: `test-support/size-guard.ts` (rules), `test-support/size-guard.test.ts` (tests, run by `npm test`). Ceilings live in the big files themselves.

- **Limit**: 1,000 lines. It counts every `.ts`, `.tsx`, `.js`, `.mjs` and `.cjs` file that git tracks or that is untracked and not ignored, except under `node_modules/`, `web/vendor/` and `test-orchestrator/fixtures/`. CRLF counts as LF, so Windows and CI agree. A file of exactly 1,000 lines passes.
- **Marker**: a file over the limit carries its own ceiling as `// size-ceiling: N` in its first 5 lines (after a shebang). The marker line is not counted. A story that grows a file edits only that file, so two stories on different files never conflict. Ceilings only go down.
- **It fails when**: a file with no marker is over the limit (split it); a marked file is over its ceiling; a marked file is at or under 1,000 lines (remove the marker); a marked file is 50 or more lines under its ceiling (lower the marker to its size); a marker is not a whole number. Each message names the file, its size and the fix.
- **Raising a ceiling** needs a reason in the PR body. A raised ceiling with no reason is a blocking finding in Review.

_Avoid_: exemption, baseline.

## Dead code check

`npm run deadcode` runs knip with `knip.json` and fails on an unused file, export, exported type or dependency. CI and this repo's `verify.commands` run it. Test files count as users of an export, and `ignoreExportsUsedInFile` keeps same-file types out of the report.

- **Entry points**: the `entry` list in `knip.json`. Anything loaded by path at runtime (skill scripts, `test-orchestrator/bin/*`, setup files, `server/loop-mcp.ts`) must be listed.
- **Ignored dependencies**: `ignoreDependencies` holds only packages resolved at runtime (`@playwright/test`, `vitest`, `htm`), never findings.

## Import boundaries

Which folder may import which. Biome enforces them for non-test files through `overrides` in `biome.json`; `test-support/import-boundaries.test.mjs` proves each one.

- **Boundary**: `shared/` never imports `server/` or `client/`; `client/` never imports `server/`; `server/` never imports `client/`; `web/` and `test-orchestrator/` (shipped standalone) never import `server/`, `client/` or `shared/`.
- **Skill folder**: a skill script stays inside `skills/<phase>/<name>/`. Biome can't see `require()`, so `scanKit` in `skills/kit.test.mjs` flags one that leaves the folder (`require-escape`).

## CI watch

How a story PR's checks are followed until they pass, with no agent watching. Code: `ciAction` in `server/ci-watch.ts`, used by both the initiative loop (`watchPr`) and the Story pipeline (`watchPipelinePrs`), each on the 30-second tick. `prStatus` in `server/pr-checks.ts` reads the PR; `ciAction` decides from it, the **CI watch record** (`fixedSha`, `attempts`) and the `maxFixes` setting:

- **merged** or **closed**: the watch ends.
- **wait**: CI is pending, green or has no checks, or the head that failed already has a Fix CI agent (`fixedSha` is the head).
- **fix**: a failing head not tried yet starts a fresh **Fix CI** agent with the failure report (`failureReport`: the failed checks and their trimmed logs). Its `fix-done` makes the plugin commit and push, which gives CI a new head to check.
- **skip**: `maxFixes` is 0, so a failing head starts no agent. The head is stored as `fixedSha` (the loop also writes `ci_fix: skipped`) so it is noted once, the skip is logged, and the story stays open waiting for the merge.
- **give-up**: a new failing head after `maxFixes` attempts. The initiative loop blocks the story; the pipeline writes `ci-failed` and the reason to `## Status`.

The initiative loop keeps the record in the story's frontmatter (`fixed_sha`, `fix_attempts`) and its `maxFixes` in the repo pipeline file, else the loop settings (default 3). The pipeline keeps it in the worktree's `.harness/ci.json` (`pr`, `url`, `fixedSha`, `attempts`, and `done` once the watch ends), written when the plugin opens the PR, and its `maxFixes` in the repo pipeline file, else the pipeline settings (default 3, on the drawer's Done row). Fix CI is not a drawer phase: its agent is labelled `phase: fix` and loads the Implement phase's extras.

_Avoid_: CI babysitter, CI subscriber, retry (that is Loop supervision).

**Merge commit.** `merge_commit` in the story frontmatter is written at every merge the loop records: a watched merge, an auto-merge, or a merge from the Control Room Merge... button. Stories merged earlier have none. When the loop's auto-merge fails because the PR is already merged, the story is recorded as merged, not blocked as `ci`.

**Conflict fixer.** The helper agent that merges the base into a conflicted story's branch. The loop starts it on its own: `watchPr` and `recheckPrBlock` call `recover` with `pr-conflict`, whose `merge-main` step counts the attempt (`cause_tally` `pr-conflict:N`), blocks on the PR and calls `startConflictFixer` (`server/initiative-loop/conflict-fixer.ts`); the Control Room's Fix conflicts button calls the same function and doesn't count. After `maxRetries` failed fixers the story stays blocked with `alert: pr-conflict`. It runs in the story worktree. It uses the Fix CI step's agent config and carries the labels `kind: conflict-fixer` plus the story. It merges the base, resolves the conflicts, runs the brief tests, commits and pushes. `conflict_fixer` in the story frontmatter holds its agent id; `recheckPrBlock` clears it, with the `pr-conflict` count and the alert, when GitHub stops reporting the conflict; the new head then goes through Verify like any new head.

## Verify

How a repo says its work is proven: the `verify` block of `.orchestrator/pipeline.json`. Code: `verify` in `repoPipelineFile`, read with `verifyOf` (`shared/repo-pipeline.ts`). Keys: `commands` (1 to 20, run in order), `install`, `timeoutMinutes` (1 to 120, default 20), `scope` (`"strict"` default, `"warn"` or `"off"`: how a change outside the story's planned files is treated), `parallel` (1 to 8, default 1: how many Verify runs of one repo may be live at once on this machine; the lock is keyed on the initiative root, not the story worktree) and `githubStatus` (default false). The block is strict: a misspelt key fails parse and the whole file is ignored, with the key named in the server log line `orchestrator: ignoring …`. Absent means `verifyOf` gives null ("not verified: no verify commands"). Repo-only, like `autoMerge`. If the file also sets the top-level `lint` command, `verifyOf` copies it into the block and each run lints the story's changed files first (`git diff --name-only --diff-filter=d` from the merge base, quoted, appended to the command; none changed means no lint row), in the checkout right after install and before `commands`. The row is `kind: "lint"`; a failure fails the run but the commands still run, so the fix report lists every failing row. A failed lint also writes a `verify.lint` row (story, initiative, `lintFiles`) to the context telemetry log, and the lint command goes through `guardCommands` like the others. `lint` without a `verify` block runs nothing. Read by the Verify node and the verify gate (`server/verify-gate.ts`). Plan: `.harness/initiatives/industry-parity/phases/2-trust-the-result/architecture.md`.

Verify node: a loop-tree node between Review and PR in the default tree. It runs no agent; its trigger is `node`. A repo with no verify block passes straight through to PR. A failed run sends the story back to Implement with a `## Verify failures` section, and the story blocks after 2 failures. `watchPr` does not verify again when `verified_sha` equals the PR head. Each Verify run is a fresh checkout, so when a command runs testorch the runner seeds the checkout's `.test-orchestrator/history.jsonl` from a per-repo cache, `<home>/.orchestrator/verify-testorch/<16 hex of sha256(repoKey)>/history.jsonl`, and appends the run's new lines back afterwards (pass, fail or timeout; newest 200 lines, at most 16 MB; code `server/verify-history.ts`), so testorch can mark flaky tests across runs.

Refactor checks: `startStoryVerify` puts `checks` (from `shapeChecks(storyShape(meta))`, only when non-empty) on the `VerifyJob`. After the scope step and before the checkout, the runner runs the named checks over merge-base..sha (`REFACTOR_PROGRAM`, `server/verify-refactor.ts`, embedded in `VERIFY_PROGRAM`; `refactorCheck` loads it for tests; it reuses `NOT_SOURCE` from `server/net-lines.ts`). `no-growth`: net source lines above 0 fail with `refactor grew net source lines by N`. `tests-pinned`: an assertion line removed from a test file that existed at the base and not re-added verbatim in any test file of the diff fails with `refactor changed existing test assertions: <files>`. Both reasons are joined with `; `. New tests and moved-unchanged assertions pass; no `checks` means no extra git call.

GitHub status (`githubStatus: true`, opt-in; code `server/verify-status.ts`): the plugin posts `orchestrator/verify` on the PR head: `pending` ("Verify running on abc1234") when a run starts on a story with an open PR, then `success` ("passed in 6m 12s"), `failure` ("npm test exited 1", "changed files outside its plan: …") or `error` ("Verify couldn't run: …"), each description cut to 140. `watchPr` posts the stored verdict once the head is on GitHub, which covers the Verify node (it runs before the PR exists). Each post is recorded as `verify_status: "<state> <sha>"`; a failed post (no permission, offline) logs one activity warning and is not retried. The plugin's own gate still reads `verified_sha`, and `prStatus` and `ciAction` ignore this context, so it never starts a Fix CI agent by itself. To make it binding, add `orchestrator/verify` as a required status check in the branch protection of the base branch (a GitHub setting; the plugin never changes it). From then on a head with no `orchestrator/verify` status cannot merge on GitHub, including the manager's `gh pr merge` or a click on the button.

## Run-it proof

Solid-engineering P3-S1. Plan writes `## Proof` in `state.md`, either `**Run:**` (a command) plus `**Expect:**` (a substring), or `**Exempt:** ui` or `**Exempt:** docs`. `startStoryVerify` reads it into `VerifyJob.proof` (`proofInputOf` in `server/plan-files.ts`, parsed by `proofOf` in `shared/proof.ts`). After the `commands` pass, the runner runs the Run command and adds a `kind: "proof"` row; it passes on exit 0 with the Expect substring in the full output. A story with no proof that is not exempt gets a failing proof row, so it goes back to Implement like any Verify failure. UI stories and docs-only stories are exempt.

## Second review

Which high-risk paths get a second Review: the `secondReview` block of `.orchestrator/pipeline.json`, read with `secondReviewOf`. Keys: `paths` (1 to 50 repo-relative globs; absolute, `~` and `..` are refused) and `profile` (the Paseo agent profile that runs it). Strict, repo-only, null when absent. The loop reads it at review-done: a diff touching `paths` starts a second Review under `profile`. Frontmatter keys: `second_review` (a second Review is running), `second_review_sha` and `second_review_profile` (it came back clear at that sha), `second_review_skipped` and `second_review_skipped_sha` (skipped because the model matched the first Review's), `review_model` (the model that ran the first Review). Plan: the same architecture file as **Verify**.

## Phase acceptance

When the last story in a phase merges, one read-only Review-profile agent checks the phase goal and its "Gaps this phase closes" list against what merged. Code: `server/phase-acceptance.ts`. State lives in the phase folder's `phase.md` frontmatter: `acceptance` (`pending`, `running`, `pass`, `gaps`, `failed`, `blocked`), `acceptance_for` (`<story id>@<merged_at>`, the once-per-merge key), `acceptance_agent`, `acceptance_at`. Before it, `recordMerged` runs the subtraction gate (SC-7, `server/subtraction-gate.ts`, `gateSubtraction`): when the phase's net source lines pass `SC7_PHASE_LINE` (5,000, `shared/repo-pipeline.ts`; a repo overrides it with `subtractLine` in `.orchestrator/pipeline.json`, 0 = off) and no story in it has `shape: subtract` and net-negative lines, it files one `todo` story (`shape: subtract`, `discovered_from: subtraction-gate`, title "Subtract: <phase title>") and returns `filed`, and acceptance waits; `waiting` (that story is open) and `blocked` (the subtract story merged without a net reduction; `block_cause: guardrail`, one phase alert) also hold acceptance, `clear` lets it go on. `markAcceptanceDue` (from `recordMerged`, only on `clear`) writes `pending`; `runAcceptance` (from `advance`) starts the agent in the repo-root workspace; `finishAcceptance` (from `onTurnEnded`, label `loop-step: acceptance`) writes `## Acceptance`, and each gap becomes a `todo` story with `discovered_from: acceptance`. `phaseAccepted` is the done rule: every story merged and `acceptance` is `pass` or absent (absent = finished before this existed). The `initiative.md` index shows an `Accepted` column. Reply format: `Result: pass`, or `Result: gaps` then `- Gap: <title> — <what is missing>` lines. Plan: Phase 3 architecture, stage S10; decision d5.

## Story record

One folder per story that merged or that the loop gave up on, under `~/.orchestrator/stories/<repo>/<initiative>/<id>/`, never inside a repo or worktree (the repo is public). It holds `decisions.tsv` (columns `at kind by text why`, oldest first; backslash, tab, CR and LF escaped as `\\`, `\t`, `\r`, `\n`) and `record.json` (`version: 1`: story, initiative, repo, `outcome` `merged` or `gave-up`, `writtenAt`, and the links `agents`, `storyHistory`, `telemetry`, `ci`, `verify`, `coverage`). Links only, never copies: agent ids (transcripts stay in Paseo), the story file's `git log`, a telemetry filter and row count, CI check URLs, the Verify run list, the coverage snapshot path at `verified_sha`. A source that is missing is `{ "value": null, "reason": "…" }`, never dropped and never a failed merge. Code: `server/story-record.ts` (`writeStoryRecord`, `storyRecordDir`, `pruneStoryRecords`, `createStoryRecords`), `decisionsTsv` in `server/decision-log.ts`, `prCheckUrls` in `server/pr-checks.ts`. The loop reaches it through the optional `LoopContext.storyRecord`: `recordMerged` writes `merged`, `escalate` in `server/recovery.ts` writes `gave-up` (not the conflict retry), and each tick prunes records older than 90 days at most once per 24 hours (in memory, so the first tick after a start prunes). Writing again (a given-up story that later merges) overwrites. The Story page shows the story's **Decisions** (newest last) and the folder path. Plan: industry-parity Phase 4, stage A3; decisions d1 and d4.

## Attention list

What a person should look at, as `AttentionItem`s (`story`, `kind`, `reason` in plain words, `link` without the token prefix, `at`). `attentionFor(stories, since)` in `shared/attention.ts` is pure: it reads no clock and no file. One item per story per kind, ordered blocked, alert, over-cap, scope, untested, advisor, newest first within a kind. Facts come from records that survive after the fact: `block`, `alert`, `cost` and `advisor` decision lines, the latest Verify run's `scope.outOfScope`, the coverage snapshot's `untestedChanged`, and the frontmatter (`status`, `block_cause`, `blocked_at`, `merged_at`). A story blocked now is listed whatever `since` is. Code: `attentionStories(repo)` and `attentionStory` in `server/attention-sources.ts`. The morning brief speaks the first three items of the last 24 hours ("and N more" after); the Story page's **Attention** section lists the story's own items, all time, above Decisions. Plan: industry-parity Phase 4, stage A5.

## Phase summary

When acceptance files a `pass`, `finishAcceptance` calls `summarizeAfterPass` (`server/phase-summary.ts`), which replaces the `## Summary` section of `phase.md`: Shipped (each merged story with its PR), Gap register (added rows of `docs/agent-loop-gaps.md` in each PR diff, read with `gh pr diff`; "unavailable" when `gh` fails), Spend (telemetry cost against the sum of `cost_cap_usd`, naming stories with no cost or no cap), Net lines (each merged story's `net_lines`, or "not recorded"; the phase total; and the running total, the SC-7 baseline `SC7_BASELINE` of 66,000 plus every merged story's net in this initiative's phases up to this one (it is not the whole codebase: other initiatives are not in it; a blank `net_lines` counts as not recorded); no git runs here, it only adds up the stored numbers) Loop overhead (SC-6: `loopOverhead` and `overheadShares` in `server/loop-overhead.ts` over this phase's stories, all time: the share of spend and of wall time in attempts that ended `failed` or `blocked` with a loop cause, `LOOP_CAUSES` in `shared/block-cause.ts`; "not recorded" when there are no rows or no cost, never 0%) and Attention (`attentionFor` over this phase only, plus one line "Loop overhead N% is over the SC-6 line (15%)" when either share is over `SC6_LINE`). The initiative Summary carries the same figure as `**Loop overhead**` per phase. The PR comes from the story record `record.json` (`ci`), else frontmatter `pr`. When every phase is accepted it writes the same under `## Summary` in `initiative.md`, per phase, outside the index markers. No agent runs; a failure logs one `acceptance` decision line and the verdict stays `pass`. `gaps`, `failed` and unreadable verdicts write no Summary.

## Story targets

A story is compared with what stories of its size usually cost. Nothing here calls a model; a failure only logs a warning and never stops the plan step or the merge.

- At plan approval (the plan handler in `server/initiative-loop/turn-end.ts`), `recordExpected` counts the files in the `## Plan` Files list and writes `planned_files` and `expected` to the story's frontmatter. `expected` is one line of JSON (`costUsd`, `reviewRounds`, `fixAttempts`, `minutes`) or `null`.
- Size buckets: 1-3, 4-8 and 9+ planned files. A plan with no Files list has no bucket, so `expected: null` and no `planned_files`.
- `expected` is, per metric, the median of the last 20 merged stories in the same bucket (`expectedFor` in `server/story-targets.ts`). It is `null` when fewer than 5 comparable stories exist, and a single metric is `null` when under 5 stories have it. Cost and minutes come from the telemetry rows (`ctx.readCost`, or the telemetry file when the loop has none, as in the headless loop).
- At merge, `recordVariance` (called from `recordMerged` after `merged_at` is written) computes the story's actual numbers (`storyActuals`) and adds a `### Actual vs expected` entry under `## Outcome`, one line per metric, or the single line "No expected result" when `expected` is null. It also writes `variance` (actual divided by expected, to 2 places, one-line JSON; `null` with no expected).
- At merge, `recordNetLines` (`server/net-lines.ts`, called from `recordMerged` after `recordVariance`, while the worktree still exists) writes `net_lines`: source lines added minus removed in the merge diff (`mergedDiff` with `--numstat --no-renames`). `countsAsSource` leaves out tests and fixtures, docs (`*.md`, `*.mdx`, `*.txt`, `docs/`, `.harness/`) and lockfiles; binary rows have no counts. A story with no checkout, or a git failure, gets no `net_lines` and a warning, and shows as "not recorded" in the Phase summary. Stories merged before this have none.
- Not yet: the expected result is not injected into Plan's prompt, and there is no per-initiative report (agent-memory Phase 5 L5).

## Tuning file

`.harness/memory/tuning.json` holds the settings the L3 tuner may change, per repo: `{ settings: { <key>: { default, min, max, step, value, history[] } } }`. Code owns the bounds (`TUNABLES` in `server/tuning.ts`); the file's own `min`, `max` and `step` are informational. `PROTECTED` (prefix match, case-sensitive) lists keys that are never tunable: `verify`, `scopeCheck`, `mergeGate`, `secondReview`, `severities`, `costCap`; `reviewRounds` also has a floor of 1. `readTuning(root)` returns only valid in-bounds overrides plus one warning per ignored entry (bad JSON, no settings object, protected, unknown or out-of-bounds key); a missing file is no overrides and no warning. `setTuning(root, key, value, why, now)` is the writer for the L3 tuner: it throws on protected, unknown or out-of-bounds keys, writes the code bounds and the new value, and appends `{ at, from, to, why }` to the key's `history`.

Keys and where they are wired:
- `reviewRounds` (int 1-5, default 3): `tunedReviewRounds(root, fallback)` at the four review-limit sites (`initiative-loop/turn-end.ts`, `initiative-loop/controls.ts`, `pipeline-advance.ts`, `factory-phases.ts`). It re-reads the file silently; a tree phase's own `retries` still wins.
- `reviewMode.<area>` (`full` or `light`, area = memory area slug): read in `launchStep` when `input.reviewMode` is unset. Any touched area tuned `full` gives full, every touched area tuned `light` gives light, otherwise `repoReviewMode` as before.
- `implementCycles` (int 1-8): adds one Plan prompt line, "Plan at most N Implement cycles.", only when set.
- `profile.<step>` (`plan`, `implement`, `review`, `fix`; a host profile id): applied in `launchStep` after the defaults and before the Claude-only and second-Review overrides, which still win.
- `contextAct.<step>` (`plan`, `implement`, `review`; int 75-95, step 5): context watch overlays `step.act` for agents with a `loop-repo` label.

Tuning warnings from the step-start read go to the story's `skill_warnings`. Plan: agent-memory Phase 5, L2.

Holdout: a story with `memory_arm: holdout` runs on defaults. `readTuning(root, "holdout")` returns no overrides and `tunedReviewRounds(root, fallback, "holdout")` returns the fallback; `launchStep` reads the arm from the story file and adds a `loop-arm: holdout` label, which context watch reads to skip the `contextAct` overlay.

## Model routing

A few stories try the neighbouring model on one step, and a profile that does better is promoted into the tuning file. Pure logic is in `server/model-routing.ts`; the post-merge step is `promoteRoutes` in `server/initiative-loop/model-routing.ts`.
- `routeLadder` (host loop config, profile ids or names, cheapest first, default `[]` = off) is filtered to the run's provider; the neighbour is the adjacent rung (`neighbourFor`), so a run never mixes providers.
- `routeTrialFor(key)`: sha1 of `route:<initiative>/<id>` mod 100. Buckets 0-39 trial exactly one step (10 each for plan, implement, review, fix), and the bucket's parity picks cheaper or stronger (Plan only trials cheaper, since a stronger Plan can't be promoted); the other 60% run no trial.
- `launchStep` applies the trial after the tuned `profile.<step>`. It is skipped for Claude-only initiatives, an explicit phase profile, the second Review, memory-holdout stories, a step already on `profileHighRisk`, no neighbour, and on Review when the neighbour's model family equals the second Review's (T8). It writes `route_trial` once to the story, one-line JSON `{step,dir,profile,from}`, and later rounds keep it.
- `profileHighRisk.<step>` (`implement`, `review`, `fix`; a host profile id) is a tunable used only when the branch's changed paths match `secondReview.paths`; a branch with no commits yet (round-1 Implement) is judged by the paths in the Plan.
- After merge, `recordMerged` calls `promoteRoutes` (after `recordVariance`; a failure only warns). With at least 10 trials for a profile and step whose `from` still matches the step's default, it compares them with the last 20 merged non-trial, non-holdout stories. Cheaper: success rate no worse and a lower median `variance.costUsd` writes `profile.<step>`. Stronger: only high-risk stories count, and mean extra rounds (`review_rounds` + `fix_attempts`) at least 30% and 0.5 lower writes `profileHighRisk.<step>`. Success is merged with no CI fixes and no `### Blocked` entry. A `profile.review` in the second Review's model family is refused. Writes go through `setTuning`, with the counts in the history `why`.
- Rollback (L6): `recordMerged` calls `rollbackPromotions` just before `promoteRoutes` (a failure only warns). The pure `rollbacksFor` (`server/promotion-rollback.ts`) judges each `profile.<step>` and `profileHighRisk.<step>` promotion that is still the key's newest history entry and still in force (a hand-changed value is left alone). Once 12 window stories (non-holdout, as the tuner counts them) have merged since it, it compares `baselineOf` of those first 12 with the 12 merged just before. A lower success share, or a median cost at least 1.1 times higher (`MIN_GAP`), puts the key back to the entry's recorded `from` through `revertTuning`, which marks the history entry `rollback: true` and gives both numbers as the `why`. `from: null` clears the override, so the step goes back to its loop config default. A profile id is used only when the host still has it on the promoted profile's provider; otherwise nothing happens, so a run never mixes providers. It uses the L5 numbers over all window stories, not only high-risk ones, and it runs only in the initiative loop (factory and pipeline merges run no routing).
- Block: `promoteRoutes` refuses the same key and profile (`promotionBlocked`) until 24 window stories (`BLOCK_STORIES`) have merged after the rollback entry. It needs no state beyond the history, and trials older than the promoted key's own last change (its rollback included) are ignored, so the trials that won it can't win it again.

Plan: agent-memory Phase 5, L4 and L6.

## Auto-tuner

`server/tuner.ts` tunes one setting at a time. After each merge in the initiative loop, `autoTune` (`server/initiative-loop/tuner.ts`, called in `recordMerged` after memory upkeep) runs the pure `planTune`, which returns at most one action: `start`, `keep`, `rollback`, `drop` or none. It applies it through `setTuning` and never fails the merge. State is in `.harness/memory/tuner.json`: `{ trial, blocked[], lastAt }`.
- Window: merged stories whose `memory_arm` is not `holdout`, oldest first by `merged_at`.
- Start: no trial open and at least 12 window stories since `lastAt`. For each `variance` metric over those 12, "consistently over" is at least 8 values above 1 and a median of at least 1.10. The metric with the biggest median picks a key from `NUDGES` (first one not blocked and not at a bound), moved one step. The trial records a baseline: success share, median cost, mean rounds.
- Judge: once 12 window stories have merged after the trial's `at`, keep it when success share holds and median cost or mean rounds is lower. Otherwise restore the old value and block that key and direction for 24 window stories. A hand-edited value drops the trial without a rollback.
- Success: Review passed first time and no CI fixes. Protected keys are never touched; `NUDGES` holds only int tunables. Plan: agent-memory Phase 5, L3.

## Learning report

`learningReport(input)` in `server/learning-report.ts` builds a read-only account of what the loop learned in one repo. `readLearningReport` reads the repo's tuning, tuner, telemetry, memory-off and veto files and passes them in; a read failure empties only its own part, never throws. The report holds `targets` (per variance metric, stories hit, missed and with no target, plus the worst misses), `settings` (tuner changes from `tuning.json` history, newest first, each `kept`, `trial`, `rolled back` or `rollback`, worked out from the history itself), `promotions` (`profile.<step>` and `profileHighRisk.<step>` changes, each with the non-holdout stories merged since against the same number before), `memory` (on/off state, memory and holdout story counts, the pass bar or "n of 12 each"), `corrections` (the veto list's `activated` and `promoted` items, newest five), a `trend` (last 50 merged stories with cost, rounds and exploration, then to now) and `untracked`, the merged stories with no target record: they came through factory or pipeline merges, which run no targets, tuner or routing. When every story is untracked, targets, settings and promotions say so in one sentence instead of showing empty numbers. Promotions show their numbers since the change; a promotion that was rolled back (L6, see Model routing) carries `rolledBack: {at, why}`, and its rollback entry is listed with `rollback: true` and its reason. Nothing in it writes a file. Surfaces: the Debrief page's `#learned` section and the Initiatives card (`LearningCard` in `client/learning-report.tsx`), fed by the RPC `orchestration.memory.learned` (`learningReportRpc`, shared/learning-report.ts). Plan: agent-memory Phase 5, L5.

## Story shape

A story's `shape:` frontmatter (feature, bugfix, refactor, perf, experiment, subtract) picks which kit skills its steps load. `shared/story-shape.ts` holds it all: `SHAPES`, `storyShape` (missing or unknown reads as `feature`; a `track: diagnose` story with no shape reads as `bugfix`), `SHAPE_SKILLS` (shape → drawer phase → kit skill names), `SHAPE_CHECKS` (shape → Verify check names; `refactor` is `tests-pinned` and `no-growth`, every other shape none), `shapeSkills(shape, step)`, `shapeChecks(shape)` and `withShapeSkills`. `refactor`'s Implement step loads the `refactor` skill (pin behaviour with characterization tests, commit them alone, restructure with them unchanged). Fix uses Implement's skills and Diagnose Plan's (`STEP_PHASES`). No code branches on a shape; it only reads the table.

- Plan writes `**Shape:** <shape> — <why>` in `## Plan`. At plan-done the plan handler (`server/initiative-loop/turn-end.ts`) copies it into `shape` and `shape_why` through `planShape`, only when the story had no shape: a human-set shape is never overwritten.
- `launchStep` (`server/story-steps.ts`) and `resumeSkills` (`server/initiative-loop/steps.ts`) merge the shape's skills into the step's extras, deduped by name with the drawer's entry winning. Plan itself can't load them when the shape is still missing.
- `readStories` returns `shape` on `EpicStory`; the board card shows it, and the Phase summary's Shipped line names it: `- S1 — Title (bugfix): PR #n`.
- Rows today: feature → implement `tdd`; bugfix → plan `investigate`, implement `bugfix`. experiment → plan and implement `experiment` (the playbook: state the hypothesis and pass bar, run both replay arms, copy the verdict to `docs/experiments/<name>.md`, ship no code). refactor, perf and subtract are empty until their stories fill them (solid-engineering P3 S3-S4).
