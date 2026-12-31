# Orchestrator: vocabulary

This file defines the words the plugin code uses: the Skills drawer, the Story pipeline and the skill sources behind them, and the context meter that watches each session's size. Later work should reuse these names instead of making up new ones. When code adds or renames one of these concepts, update the term's file in docs/context/ and its index line in the same change.

## How to read this

This file is an index. Don't read the area files whole: find the term in the list below, then open its file in docs/context/ and read only that section. A term that is bold inside a section is named in that section's line, so searching this file for it finds the file.

## Phase 1 rule

Skills are used through pinned sources, worktree copies and attachments. They are **never installed** into `~/.claude/skills` or `~/.agents/skills`, and the plugin never runs `npx skills add`. The `installed` source only *reads* those folders. Nothing in the plugin writes to them. The repo's own kit is no exception: see **Kit**.

## Terms

- **Kit** · docs/context/kit-and-skills.md · The skills and rules this repo ships, grouped by Story pipeline phase, also packaged by four plugin manifests (`.claude-plugin/` and `.cursor-plugin/` `plugin.json` and `marketplace.json`).
- **Skill source** · docs/context/kit-and-skills.md · Where skills are read from: git, folder or installed sources; Pin, Checkout.
- **Catalog skill** · docs/context/kit-and-skills.md · One pickable skill in the catalog, with its source and kind.
- **Skill ref** · docs/context/kit-and-skills.md · A pointer from the pipeline settings to a catalog skill.
- **Pipeline phase extras** · docs/context/kit-and-skills.md · Extra skills a Story pipeline phase loads on top of its own skill.
- **Repo pipeline** · docs/context/kit-and-skills.md · A repo's own Story pipeline in .orchestrator/pipeline.json, committed with the code.
- **UI story** · docs/context/board.md · A story whose changed paths match the repo's UI globs.
- **Runtime evidence** · docs/context/board.md · Proof that a UI story's app ran: run-*.json files checked in code.
- **Feature map** · docs/context/board.md · Per-repo table of what the product does and where each behavior is proven.
- **Testing skill** · docs/context/kit-and-skills.md · The testing guidelines skill that tests are written and reviewed against.
- **Kit rules** · docs/context/kit-and-skills.md · The kit's engineering rules a repo picks for its story agents.
- **Loop step skills** · docs/context/loop.md · The skills an initiative loop step loads, by the Skills drawer phase it maps to.
- **Loop tree** · docs/context/loop.md · A repo's own loop as a saved graph of phases: Default tree, Validation rules, Store, Run time, Snapshot, Retries.
- **Worktree copy** · docs/context/loop.md · How drawer skills reach a new story agent: copied into its worktree.
- **skills.sh registry** · docs/context/kit-and-skills.md · The public skills.sh index used to find skills.
- **Skill attachment** · docs/context/kit-and-skills.md · A skill handed to an agent that is already running, through its composer.
- **Context meter** · docs/context/context-and-usage.md · Turns a session's report into a context reading. Names: Context reading, Context policy, Level, Capability, Compact strategy, Compactor, Fresh adapter, Keep-list, Context watch, Warning, Auto-compact, Telemetry row, Spend, Context pill, Recap pill, Story context.
- **Gate** · docs/context/loop.md · A point where an agent is paused waiting on you: plan, merge, stuck; Gate action (approve, changes, nudge, restart, retry, continue, leave).
- **Step bar** · docs/context/loop.md · The five-segment bar showing where a story is. Names: Track, blockedFrom, Context bar, Initiative badge.
- **Diagnose track** · docs/context/loop.md · How a bug story starts: a Diagnose step instead of Plan.
- **Block cause** · docs/context/loop.md · Why a story is blocked: 16 named causes, one classifier (`causeOf`), shown on the card and in the push line. Names: block_cause, PLAIN_CAUSE.
- **LoopHost** · docs/context/loop.md · The host port the initiative loop uses for agents and workspaces.
- **Headless runner** · docs/context/loop.md · Running the initiative loop with no Paseo: a CLI `LoopHost`, the CLI table and `orchestrator loop`. Names: AGENT_CLIS, cliLoopHost, runHeadless, hosts.cli.
- **Loop MCP server** · docs/context/loop.md · The initiative loop served to an IDE agent over MCP: an MCP `LoopHost` queue and four tools. Names: mcpLoopHost, createLoopMcp, loop_status, next_step, record_marker, open_pr.
- **Loop supervision** · docs/context/control-room.md · How the loop keeps a step moving unwatched. Names: Control Room, Repo picker, Activity log, Landed, Story page, Coverage view, Gutter circle, Control Room token, Phase hold, Manager pause, Parallel override, Control action, Connected, Resume agent, stuck_signal, stuck_ack, Resume now, Plan auto-approve, Stalled, Dead session, Worktree gone, Retry, Stuck, Permission wait, Agent-compatibility score.
- **Agent-compatibility score** · docs/context/control-room.md · A repo's agent-readiness score, taken once at first sight with the kit's score script and re-run only by Re-check.
- **Testorch fold** · docs/context/control-room.md · How the failing-test streak reads testorch: flaky tests dropped, a shared root cause counted once (`testorchView`, `applyTestorch`).
- **Recovery policy** · docs/context/loop.md · What the loop does per block cause, capped at 2 tries: `nextRecovery` (shared) and `recover` (server), tallied in `cause_tally`.
- **Manager push** · docs/context/loop.md · The loop telling a repo's factory manager what needs the human.
- **Review findings** · docs/context/loop.md · The Review checklist in state.md and the plugin's decision from it. Names: Finding, Review lists only, Fix round, Re-review, Decision, Light review.
- **Size guard** · docs/context/loop.md · The check that stops a source file passing 1,000 lines. Names: Limit, Allowlist, Raising a ceiling.
- **Dead code check** · docs/context/loop.md · `npm run deadcode` (knip): unused files, exports and dependencies. Names: Entry points, Ignored dependencies.
- **Import boundaries** · docs/context/loop.md · Which folder may import which, enforced by Biome and a kit test. Names: Boundary, Skill folder.
- **CI watch** · docs/context/loop.md · How a story PR's checks are followed to merge: merged, wait, fix, skip, give-up; Merge commit, Conflict fixer.
- **Verify** · docs/context/loop.md · The repo pipeline file's `verify` block: commands that prove a story's work (plus the top-level `lint` on changed files), with timeout, scope and GitHub status.
- **Run-it proof** · docs/context/loop.md · The `## Proof` Plan writes (`**Run:**` + `**Expect:**`, or `**Exempt:** ui|docs`) that Verify runs after the commands as a `kind: "proof"` row; none on a non-exempt story fails. Names: proofOf, proofInputOf, VerifyJob.proof.
- **Second review** · docs/context/loop.md · The repo pipeline file's `secondReview` block: high-risk path globs and the profile that reviews them twice.
- **Alerts** · docs/context/loop.md · The pass that sends one ntfy and host alert per HITL-1 exception, keyed so none repeats.
- **Repo targets** · docs/context/loop.md · Per-repo targets from the last 20 merged stories (none under 5) and the breach alert after 3 stories in a row past 1.5×.
- **Advisor** · docs/context/loop.md · The read-only deep-profile agent asked once per step and round when the same test keeps failing; its verdict lands under `## Advisor` in state.md.
- **Phase acceptance** · docs/context/loop.md · The one Review-profile agent that checks a phase against its goal once its last story merges; the phase is done only after a pass. A subtraction gate before it files a delete-or-simplify story when the phase added over 5,000 net lines.
- **Story record** · docs/context/loop.md · The per-story folder under `~/.orchestrator/stories` (`decisions.tsv` and `record.json` links) written when a story merges or the loop gives up, pruned after 90 days. Names: Record link, Prune.
- **Attention list** · docs/context/loop.md · What a person should look at, as items (blocked, alert, over-cap, scope, untested, advisor) built from decision lines, the latest Verify run, the coverage snapshot and frontmatter. Names: attentionFor, attentionStories, AttentionItem.
- **Phase summary** · docs/context/loop.md · The `## Summary` written into `phase.md` (and `initiative.md` once every phase passed) when acceptance passes: shipped stories and PRs, gap rows changed, spend vs caps, net source lines per story and phase (`net_lines`, written at merge by `recordNetLines`), Loop overhead (SC-6 share of spend and wall time lost to loop-caused attempts), Attention.
- **Guardrails** · docs/context/loop.md · One org policy file (`~/.orchestrator/guardrails.json`) and the check `guard` runs before a model start, push, Verify command or phone push.
- **Story targets** · docs/context/loop.md · A story's expected result (`planned_files`, `expected`) written at plan approval and its `variance` plus `### Actual vs expected` Outcome entry written at merge. Names: recordExpected, recordVariance, expectedFor, storyActuals, varianceOf.
- **Tuning file** · docs/context/loop.md · `.harness/memory/tuning.json`: the per-repo settings the L3 tuner may change, with code-owned bounds, a protected list and one reader that returns only valid overrides. Names: readTuning, setTuning, TUNABLES, PROTECTED, tunedReviewRounds.
- **Model routing** · docs/context/loop.md · Per-step trials of the neighbouring model on a ladder (`routeLadder`), and promotion of a profile that does better into the tuning file after merge, rolled back when its numbers get worse. Names: routeLadder, routeTrialFor, neighbourFor, applyRouteTrial, promotionFor, promoteRoutes, rollbacksFor, rollbackPromotions, promotionBlocked, revertTuning, route_trial, profileHighRisk.
- **Auto-tuner** · docs/context/loop.md · after each merge, changes one tuning setting when a metric runs over expected, keeps it or rolls it back after 12 stories, and leaves holdout stories on defaults. Names: planTune, applyTune, autoTune, NUDGES, windowStories.
- **Learning report** · docs/context/loop.md · read-only account of what the loop learned in one repo: targets, settings, promotions, memory, corrections, trend. Names: learningReport, readLearningReport, learningReportRpc, #learned.
- **Story shape** · docs/context/loop.md · a story's `shape:` frontmatter picks the kit skills each step loads, from one table; Plan writes it at plan-done. Names: storyShape, SHAPE_SKILLS, SHAPE_CHECKS, shapeSkills, shapeChecks, withShapeSkills, planShape, shape_why.
- **Alerts bell** · docs/context/board.md · The header bell listing current gates, with a count badge.
- **Tighten** · docs/context/context-and-usage.md · The user-facing name of the rephrase feature (code still says Rephrase).
- **Start input** · docs/context/board.md · The Initiatives tab input and the route pill (Jira ticket, URL, free text).
- **Needs-you queue** · docs/context/board.md · The card at the top of the Initiatives tab listing current gates.
- **Stats strip** · docs/context/board.md · The six numbers under the needs-you queue. Names: Running, Ready, Needs you, Merged, Spend today, Loop overhead, Budget, Cost cap, Extra round, Auto-confirm, Round-3 nudge.
- **Plan usage** · docs/context/context-and-usage.md · How much of each provider's plan is used, one line per provider.
- **Kiro usage source** · docs/context/context-and-usage.md · The usage source the plugin registers for Kiro, which Paseo does not ship.
- **Memory** · docs/context/memory.md · What the harness has learned about a repo, as notes in .harness/memory. Names: Frontmatter, Citation, Status, Backlinks, Brief, Live brief, Memory brief (live), Repo analyzer, stepPaths, planTerms, Merge upkeep, Use tracking, Promotion.
- **Distill** · docs/context/memory.md · At merge, a cheap model rewrites `unverified` facts and decisions in touched areas; code checks its quoted citations and the $1 cap.
- **Veto list** · docs/context/memory.md · This week's activated, rewritten or promoted corrections on the Initiatives tab, each with a Veto button.
- **Holdout** · docs/context/memory.md · The 1-in-4 stories that run without the memory brief, compared with the rest on a card; a repo that misses the bar over 12 + 12 stories is switched off.
- **Experiment** · docs/context/memory.md · Two-arm replay run with a verdict.
- **Factory** · docs/context/factory.md · The .harness/factory tree a project's factory runs from. Names: Project, Mission, Filed slice, Slice, Seat, Slice state fields, Slice merge, Slice workspace, Close and archive, Sweep, Phase, Adoption, Plan gate, Runnable slice, Held slice, factoryTick, One owner per story, Slice health, Seat prompt, Seat permission prompt, Manager, Digest, Status reporter, Status steer.
- **Debrief** · docs/context/debrief-and-motion-brief.md · An on-demand Debrief of a slice or story with a worktree: one agent writes notes.json, then the page is rendered. Names: startDebrief, finishDebrief, debriefDir, running.json, debrief.json, removeDebrief, cleanupDebriefs, debriefRead, openDebrief, Open debrief, debriefPageUrl.
- **Debrief renderer** · docs/context/debrief-and-motion-brief.md · Writes one offline debrief.html page from a worktree diff and notes; Debrief notes; Scenario; See it run graph.
- **Motion brief** · docs/context/debrief-and-motion-brief.md · One paste-ready motion.md explainer. Names: Trimmed diff, Writer, motion.json, Check, Template.
- **Slack drawer** · docs/context/slack.md · Read-only list of Slack messages that need you, in the Slack panel. Names: Reply, Check, Poller, Store.
- **Test orchestrator** · docs/context/test-orchestrator.md · The deterministic module behind "test this". Names: Orchestrator core, Runner adapter, Platform, Mixed unit repo, Spec owner, Not run, Not tested, Runner seam, Maestro adapter, TV targets, Flow key, CLI adapter, MCP adapter, Command table, Coverage info, Scrubber, Test map, Coverage reader, Coverage snapshot, Diff analyzer, Selector and scheduler, Determinism controls, Pinned values, Correlator, Runtime errors, Runtime warning, Results history, Test id, Code hash, Baseline, Flaky, Flake guard, Reporter, Summary, Failure detail, Failure id, Token budget, Platform-only failure, Root cause, Failing function.
- **Loaded revision** · docs/context/control-room.md · The commit the running plugin was loaded from.
- **Live** · docs/context/control-room.md · A merged story is live when its merge commit is in the Loaded revision.
- **Update plugin** · docs/context/control-room.md · The flow behind the Not live card's button: confirm, then update.
- **Verify chip** · docs/context/control-room.md · The chip on a Running row (and the CI chip beside it) showing Verify on the PR head.
- **verify-failed card** · docs/context/control-room.md · The Needs-you card for a story whose Verify failed; Open Verify log and Run Verify again.
- **Run Verify again** · docs/context/control-room.md · The `rerun-verify` action: clears the story's Verify so the next tick re-verifies the current head.
