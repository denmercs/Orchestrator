# Board

Part of the vocabulary; index in CONTEXT.md.

## UI story

A story whose changed paths match the repo's UI globs. Code: `isUiStory`, `globMatch` and `DEFAULT_UI_GLOBS` in `shared/runtime-evidence.ts`; `storyPaths` (`server/runtime-evidence.ts`) gathers the paths.

- The changed paths are the union of the branch diff, uncommitted changes and the files the Plan's **Files:** lines name.
- The default globs are `**/*.{tsx,jsx,css,scss,html,vue,svelte}`. A repo overrides them with `uiGlobs` in `.orchestrator/pipeline.json`; `false` turns detection off.
- A native-only diff is not a UI story until native support lands.
- A UI story makes Implement run the app and Review check **Runtime evidence**.

_Avoid_: frontend story, visual story.

## Runtime evidence

Proof that a UI story's app ran: `.harness/evidence/run-*.json` files written by the run-the-app skill. The plugin checks them in code, not by asking an agent. Code: `checkEvidence` in `shared/runtime-evidence.ts`; `prepareRuntime` (`server/runtime-evidence.ts`) gathers the inputs.

- Missing evidence, a file that is not ok, or stale evidence fails. It passes when a file's `tree` equals `HEAD^{tree}` or its `sha` equals HEAD, and every file at that head is ok.
- If the repo has no way to start the app (no start, dev or preview script, no Playwright config and no `appUrl`), the verdict is not-run, with the reason.
- Implement gets a run-the-app line (`runAppLine`) for UI stories only. Review gets the verdict in its prompt (`evidenceLine`): on fail it writes a `blocking:` finding, on not-run one `non-blocking:` finding, and on pass nothing is added.
- `launchStep`, `resumePrompt` (initiative loop) and the Story pipeline's phase start all call `prepareRuntime`.

_Avoid_: run proof, smoke result.

## Feature map

A per-repo table of what the product does and where each behavior is proven: `docs/feature-map.md` by default, or the repo path in the `featureMap` key of `.orchestrator/pipeline.json`. One markdown table with the header `| ID | Behavior | Proof |`. Proof is a spec file, a test id (`file > test name`), or `runtime: <journey> (UI only)` for runtime evidence alone. Code: `checkFeatureMap` in `shared/feature-map.ts`; `prepareFeatureMap` (`server/feature-map.ts`) gathers the inputs.

- It is not the orchestrator's Test map (`test-orchestrator/`, `.test-orchestrator/test-map.json`), which stays a separate file.
- A story's behavior cards are recognised by a ``**Feature**: `<id>` `` or ``**Feature:** `<id>` `` line in `## Plan` (written by the grill-tdd skill, reusing an existing row id when the behavior already exists). No such line means no cards and no check.
- With cards, the check fails when the map file is missing, a card id has no row, any row's spec file does not exist in the worktree, or a card's row is runtime-only and the story is not a UI story. Only the file is checked, not the test name inside it.
- Implement gets one line (`featureMapImplementLine`) naming the ids and the map path, to add or update rows and create the file if missing; the subagent parent gets it in its closing instruction, once every cycle is ticked; only Fix CI does not. Review gets a `blocking:` line (`featureMapReviewLine`) on fail, and nothing on pass or with no cards.
- `launchStep`, `resumePrompt` (initiative loop) and the Story pipeline's phase start all call `prepareFeatureMap`.

_Avoid_: behavior list, test map.

## Alerts bell

The bell in the header that lists the current gates, one row per Gate, with a badge showing the gate count. Clicking a row opens that story on the epic board (`gate.board`, `gate.storyId`). Its alerts are gates and nothing else; context-meter warnings stay on the Context pill and are never in the bell.

_Avoid_: notifications, inbox, alert (for a context-meter warning).

## Start input

The input at the top of the Initiatives tab. As you type, `routeStart` decides the route and a pill shows it: a bare Jira key (any case) or a URL holding one is **Jira ticket · track from issue type** (green); anything else is **New initiative → Manager** (blue); blank shows no pill and disables Start. The hint line under it is always shown. Start (or Enter) on a Jira key picks the repo from the key's prefix (`repoForKey`, else the harness repo; neither toasts "No repo for <PREFIX>") and calls `orchestration.start-ticket`, which writes or reuses a one-story `<key>-<slug>` initiative and files a **Filed slice** for it. Anything else calls `orchestration.factory.file-slice` with the text as the title. On success the input clears and the boards re-read; failures toast, and a steer that could not be sent toasts as a warning. Nothing here starts the loop. Code: `StartInput` in `client/start-input.tsx`, `routeStart`/`detectLabel`/`START_HINTS` in `shared/start-route.ts`, `startTicket` in `server/ticket-start.ts`.

_Avoid_: omnibox, command bar.

## Needs-you queue

The card at the top of the Initiatives tab that lists the current gates, shown only when there is at least one. A chip "NEEDS YOU · N", then one row per gate from `gateRow(gate)`: the story id as the tag, "<story title>: <gate text>", `where`, and the gate's actions. Plan: **Approve plan** (approve) and **Request changes** (changes, then the session opens; "No session to open" without an agent). Stuck: **Restart from handoff** (restart) and **Nudge** (nudge). Merge: **Review & merge** opens the PR (`${repoUrl}/pull/${pr}`, the gate's `prUrl`); no RPC. A row runs one action at a time; its buttons stay disabled until the boards have re-read after it, so a gate can't be acted on twice. Failure toasts the error. Code: `NeedsYouQueue` in `client/needs-you.tsx`, rows from `gateRow` in `shared/gates.ts`.

_Avoid_: inbox, approvals list.

## Stats strip

The five numbers under the needs-you queue, from the epic boards, the gates and the spend summary:

- **Running**: stories in `planning`, `implementing` or `reviewing` (an agent is mid-step; `awaiting-approval` and `pr-open` are waits). Sub "agents working".
- **Ready**: stories with `ready`. Sub "waiting to start".
- **Needs you**: the gate count, amber above 0. Sub "agents paused at gates".
- **Merged**: merged / total stories, summed over every board with state (each board holds its current phase). Sub "stories across initiatives".
- **Spend today**: `$x.xx`, sub "of <budget> budget · $y.yy this week"; "—" until the summary loads or while it fails. Polled every 60 s from `orchestration.context.summary` with `today` = local midnight.

Running, Ready and Merged show "—" until the boards first load. Each stat has a coloured dot by its label (green, blue, amber, grey) as in the design. The strip wraps on narrow layouts. Code: `statsOf` and `startOfDay` in `shared/stats-strip.ts`, `StatsStrip` and `useSpend` in `client/needs-you.tsx`.

**Budget**: the host setting `budget` (`budgetSettings`, version 1): `{ dailyBudgetUsd: 25, storyCapUsd: 5 }`. The strip shows today's spend against the daily budget, whole dollars when whole ("$25"), and the selected-story panel shows a story's cost against the story cap. The daily budget is display only; the story cap is enforced as the **Cost cap**. The Story pipeline drawer's Context tab edits `storyCapUsd`. Code: `shared/settings.ts`.

**Cost cap**: the most one story may spend, `storyCapUsd` from the **Budget** (a story's own `cost_cap_usd` overrides it once **continue** has raised it). Checked at each turn end of an agent step: a story at or over the cap blocks with `block_kind` `cost-cap` (reason "cost cap ($x.xx of $y)"), a stuck-style gate that offers **continue** and **leave**. Spend is the story's telemetry cost, counting the live session. A factory slice in `build`, `test` or `review` is capped the same way, at the turn end of its agent: at or over the cap it gets `block_kind: cost-cap` on its story and `ready: blocked` with one manager steer ("cost cap ($x.xx of $y)"), and nothing new starts. Clearing `ready` is **continue**: the next tick raises the story's `cost_cap_usd` by the base cap (a cap the manager already raised by hand is kept) and the step goes on; leaving `ready: blocked` is **leave**. `ship` and CI Fix are exempt, as `pr-open` is for a loop story. Spend counts each agent's telemetry under the slice's spend key, so the QA and design seats carry the `loop-initiative` and `loop-story` labels too. Code: `ReadCost` in `server/initiative-loop/common.ts`, `raiseCap`/`leaveStopped` in `server/initiative-loop/controls.ts`, `sliceCostCap` and `sliceSpendKey` in `server/factory-phases.ts`. The **Control Room** card offers **Raise cap to $Y…** (the `raise-cap` **Control action**, default `nextCapUsd`, with a confirm) and **Set custom cap…** (the same action with a custom amount); both call `raiseCapTo(ref, usd)` in `server/initiative-loop/controls.ts`, which writes `cost_cap_usd: usd` and refuses a cap at or below the story's spend, or a story not blocked on the cap. `raiseCap` is now "read the cap, then `raiseCapTo(cap + base)`".

**Extra round**: one more review-and-fix round granted by hand to a story that hit its round limit. The story file's `extra_rounds` frontmatter counts them; the **Grant one more round…** button on the round-limit card (the `grant-round` **Control action**) writes `extra_rounds + 1` and starts Implement at round + 1 from `## Review findings`. The review limit is `reviewLimit(config.reviewRounds, extra_rounds)`, passed to `afterReview` in `server/initiative-loop/turn-end.ts`; `server/pipeline-advance.ts` has no story file, so it reads an `extra-rounds` agent label (absent = 0) and carries it onto the next phase's labels. `roundLimitBlock(reason)` in `shared/story-method.ts` parses the round-limit reason into `{ blocking, rounds }`; `grantRound` refuses unless the story is blocked on step `review` with such a reason. Code: `grantRound` and `roundInfo` in `server/initiative-loop/controls.ts`.

**Auto-confirm**: state-file flags `cap` and `round` that skip the confirm of `raise-cap` and `grant-round`, so the action runs at once with the default cap or round. Set by the "Don't ask again" box in the confirm modal or the two switches of the header **Loop** menu, both through the `set-auto-confirm` **Control action** (`kind: "cap" | "round"`); `saveAutoConfirm(file, kind, on)` in `server/control-room-state.ts` writes it and keeps the token, port and other keys. `server/rpc/control-room.ts` reads the file for each action and overlays `autoConfirm` on the served board.

**Round-3 nudge**: one line to the human, once per story, when its review reaches round 3. It fires on the turn end where round 2's review fails and round 3 is about to start, so it lands before round 3 spends anything; rounds 1 and 2 stay quiet. It reads "S10 (Title) has reached review round 3, $4.20 of $5 spent; the cap on rounds and spend is near." Spend is the story's total from the cost cap's telemetry (`readCost`) against its cap, and the clause is left out when spend is unknown. It never changes which step runs next.

`round_nudged: 3` in the story frontmatter is written only when the send reached someone. A send that returns `false` or throws leaves the nudge pending, and every later tick retries it while the story's review round is 3 or more and the story is still active (so one pending at round 4 still goes out); a story already nudged skips the retry without reading telemetry. That is the whole fallback: there is no bell or gate entry, because that would block or alter the story. The cost: if the channel is down for all of round 3 and later, the human never hears it. A story already at round 3 with no `round_nudged` gets one nudge on the next tick.

A loop story speaks through Voice: a `roundCap` notice naming the reviewer's agent, with the spend as its detail (passed alongside the line, not parsed from it). It counts as delivered only when Voice is live (`voiceNudgeLive`): a phone router is awake (`sulti.listening()`) or the Mac's `voiceEvents` long poll reported `awake: true` in the last 45 s. The Mac starts that poll at launch with its loop asleep, and an asleep loop queues a notice without speaking it, so asleep polls don't count (a client that sends no `awake` counts as asleep); otherwise nothing is published and the nudge stays pending. A factory slice steers one line to the manager, delivered only when `steer` exists and resolves to something other than `false` (`steerManager` returns false with no manager), and its line shows the slice's spend against the story's cap (`storyCap`: its `cost_cap_usd`, else the base cap) when the `cost` port is wired, summed from the telemetry rows its agents' `loop-story` labels attribute to the slice's spend key. The cap is shown by the nudge; the **Cost cap** enforces it at turn end. With no `cost` port or no cost rows the line has no spend. The slice's review round is `review_round`, so QA rounds on `round` don't count. Code: `shared/round-nudge.ts`, `maybeRoundNudge` and `voiceNudgeLive` in `server/round-nudge.ts`, `reconcile` in `server/initiative-loop/turn-end.ts`, `leaveReview` and `retryRoundNudge` in `server/factory-phases.ts` (retried from `advanceSlice`), the `voiceOut.nudgeLive` bridge (`server/rpc/deps.ts`, wired into the loop in `index.server.ts`) and the `voiceEvents` handler in `server/voice/rpc.ts`.

_Avoid_: KPI row, metrics (for the strip); quota, limit (for the budget).
