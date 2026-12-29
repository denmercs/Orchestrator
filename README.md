# Orchestrator

A Paseo plugin that turns a plan into merged pull requests.

You decide what to build and approve each plan. Agents write the code, review it and fix CI. You merge.

```
Initiative ──► Phases ──► Stories ──► Pull requests ──► you merge
  the goal     planned     one branch    opened by
               with you    each          the plugin
```

## The idea in three lines

1. **Files are the state.** Every initiative, phase and story is a Markdown file in the repo's `.harness/` folder (kept out of git). Stop at any time. **Start** picks up from the files.
2. **The plugin is the loop, not an agent.** Plugin code reacts to Paseo events. It starts agents, commits, pushes, opens PRs and watches CI. Agents only plan and write code. Nothing runs in the background.
3. **Small, fresh agents.** Each step gets a new agent with only what it needs: its plan, its one cycle, no extra tools. That keeps context and cost low.

## How work flows

**1. Plan the phase with an architect.** **New initiative** sets the goal. **New phase** starts an architecture session: an agent reads the code, writes `architecture.md` and one story per stage, then asks you the open decisions one at a time. Say **"lock"** when you agree.

**2. Run the loop.** **Start** takes each ready story through these steps in its own worktree:

```
Plan ──you approve──► Implement ──► Review ──pass──► PR ──► CI watch ──green──► you merge
                      (one agent       │                       │
                       per cycle)      └─ findings: fix,       └─ red: Fix CI agent,
                          ▲               up to 3 rounds          up to 3 tries
                          └──────────────┘
```

- **Plan** waits for you. Question it, push back, or approve it.
- **Implement** runs one fresh agent per checklist item, test-first. The plugin commits each one.
- **Testing guidelines** load only where tests are written or judged: every Implement agent (cycle agents, their subagents and review-fix rounds) and Review. Plan, the PR step and Fix CI never see them. The plugin writes its built-in skill to `.harness/skills/testing-guidelines/SKILL.md` and the prompt points at it. A repo can set `"testingSkill"` in `.orchestrator/pipeline.json` to its own file (`".orchestrator/testing.md"`) or to `false` to load none.
- **Kit rules** are chosen per repo. A repo lists bare rule names in `"rules"` in `.orchestrator/pipeline.json` (`["frontend-engineering", "react-patterns"]`, each a file in the kit's `rules/`). At every step the plugin copies them into the story worktree as `.md` files that Claude Code and Kiro load, and keeps them out of git. Only story agents get them, only in repos that set the key. A repo without it is unchanged, and the globally linked rules stay as they are.
- **Light review** is opt-in per repo: `"reviewMode": "light"` in `.orchestrator/pipeline.json`. Round 1 reviews the diff as usual but runs only the story's own tests, and later rounds only check that each fix is in place, without the peer-review and review-patterns skills. Use it when the repo runs lint, type-check, the full suite and build before merging. Absent or `"full"` keeps today's Review.
- **Review** is a fresh critic that checks correctness, security, conventions and the full test gate. It writes each finding as a checklist line tagged blocking or non-blocking, and never fixes anything. The plugin sends every unticked finding, of either kind, to a fresh fix agent, and the next review checks those fixes. At the round limit, a blocking finding stops the story. Non-blocking ones that are left go into the PR body.
- **PR and CI** need no agent. The plugin pushes, opens the PR and polls checks every 30 seconds. A red check starts a fresh Fix CI agent, and the plugin pushes its fix. A repo can set `"maxFixes"` in `.orchestrator/pipeline.json` (0 turns Fix CI off there: red CI is noted and the PR waits for you). The Board's Story pipeline watches its PRs the same way.
- After a merge the next ready story starts. When a phase is done, the loop moves on to the next phase.

If an agent stalls, dies or waits on a permission, the loop nudges it, restarts it or blocks the story with a reason. Work an agent finds outside its story becomes a new story. The agent doesn't do it in place.

**`/orbit`** runs this loop from the command line, so a Claude or Kiro session can drive it too: `new`, `plan` (New phase and its architect), `start`, `stop` and `status`. See `skills/plan/orbit/SKILL.md`. Under the hood it writes one request to `~/.orchestrator/orbit.json`. Within about 5 seconds the plugin removes it, acts on it, and writes `~/.orchestrator/orbit.result.json`.

`orbit start` turns the loop on directly. The Initiatives tab's Start button and `~/.orchestrator/initiative-loop-start.json` (`{"repo": "/abs/repo", "initiative": "<slug>"}`) are different: they file the initiative's stories as slices for the factory manager and do not start this loop.

**3. Act on gates.** A story only needs you at three points: a plan to approve, a PR to merge, or a story that's stuck. The 🔔 bell lists them all.

## What lives where

```
.harness/initiatives/<slug>/
  initiative.md                 goal, tracker (local | jira), loop on/off, phase index
  phases/<n>-<name>/
    phase.md
    architecture.md             the plan (architecture.html is generated from it)
    stories/<id>.md             one per story; its frontmatter is the loop's state
```

Inside a story's worktree, each step finishes by writing a marker (`plan-done`, `review-failed`, …) to `.harness/state.md`. That's how the plugin knows what to start next.

## The kit

The repo also ships the skills and rules the agents use.

```
skills/<phase>/<name>/SKILL.md   skills by Story pipeline phase (plan, implement, review, done)
skills/<phase>/<name>/scripts/   a skill's own scripts
rules/                           engineering rules; index.md lists them
scripts/link-kit.mjs             links the kit into your global agent folders
scripts/harness-sync.mjs         syncs .harness with a private repo, to back it up and continue work on another device
```

`scripts/link-kit.mjs` stays the non-plugin path. The plugin manifests (`.claude-plugin/` and `.cursor-plugin/`) are the other way in, see **Install**. For Claude Code the plugin does not carry the rules (its manifest has no rules field): they come from `link-kit` or from the loop's per-repo rules.

Linking is a manual step. Run `node scripts/link-kit.mjs` (add `--dry-run` to preview). It links skills into `~/.claude/skills`, `~/.kiro/skills` and `~/.agents/skills` (the shared folder Codex, OpenCode and other agents read), and rules into `~/.claude/rules` and `~/.kiro/steering`. It skips real files and links it doesn't own, and removes its own stale links.

`.harness` is never committed to this repo. To continue work on another device, run `npm run harness:push` on the first one and `npm run harness:pull` on the second. They copy `initiatives/`, `factory/` and `memory/` (not `replay/`) to the private repo `denmercs/orchestrator-state` (override with `HARNESS_STATE_REMOTE`). Push refuses if the remote moved on, pull refuses if local changes were never pushed, and `--force` overrides either. A guard test fails if any `.harness` file is ever tracked here.

`npm run harness:sync` does both in one step and never stops on a conflict: against the last synced commit, a change on one side wins, changes on both sides are merged line by line, and a true conflict goes to the newer side while the losing copy is kept in the state repo under `<project>/.conflicts/<time>/`. It runs on its own: the loop starts one shortly after each story merges (for any repo that has synced before), and `npm run harness:autosync:install` registers a Windows scheduled task (`OrchestratorHarnessSync`) that runs it every 30 minutes from this checkout, logging to `~/.orchestrator/harness-sync.log` (`harness:autosync:uninstall` removes it). A lock file in `.harness/` keeps two syncs from running at once.

Convention: keep a dedicated main clone at `~/.orchestrator/kit` and point the global links at it. Run the script from that clone, and `git pull` there to update.

There is no `commands/` folder: the old slash commands are retired.

Detail is in [`docs/context/kit-and-skills.md`](docs/context/kit-and-skills.md) under **Kit**.

## The dashboard

| Tab | What it shows |
|---|---|
| **Initiatives** | Every project's initiatives, phase boards, step bars, and Start and Stop |
| **Today** | Standup and todos |
| **Board** | Your Jira board. **Start** opens a session or the Story pipeline |

Every session also gets a **context pill** with its size (for example `82k / 200k`). It warns at 100k and 150k and offers **Compact** or **Start fresh**. Turns and compactions are logged to `~/.orchestrator/context-telemetry.jsonl`, and a dashboard card sums them up, including spend.

## Choices that keep it cheap and predictable

- **Model split.** Plan and Review run on a *deep* profile, while Implement and Fix CI run on a *fast* one. The loop looks among the runner's provider's Paseo profiles for one with `deep` or `fast` in its name or model (for example "Grok deep" and "Grok fast" on Cursor), then falls back to `opus` and `sonnet`. A repo can pick another profile per phase in its Story pipeline (`.orchestrator/pipeline.json`, `profile`).
- **One-shot calls on any model.** The correction classifier and the replay judge use Claude Haiku through the `claude` CLI. To use another model, write `~/.orchestrator/ask.json` with an OpenAI-compatible endpoint, for example `{"url": "https://api.x.ai/v1", "model": "grok-4-fast", "keyEnv": "XAI_API_KEY"}`. The key stays in the named environment variable. Add `inputUsdPerMTok` and `outputUsdPerMTok` (USD per million tokens) to count spend; without them a call reports no cost and the cost cap only applies its worst-case estimate. Code: `server/ask.ts`.
- **Guidance on a diet.** The testing guidelines are a step skill for Implement and Review, not an always-on rule, so planning, PR and CI agents don't pay for them on every call.
- **Tools on a diet.** Loop steps get no MCP servers, and board sessions get Atlassian only. Each tool list costs tokens on every turn.
- **Any provider.** Step prompts name no skills or slash commands, and the context meter never branches on a provider's name.
- **Jira is optional.** A `local` initiative keeps everything in `.harness`. A `jira` initiative lets the architect publish the epic and stories.

## What's next

**Agent memory** (planned, not built). Today every agent starts cold and spends tokens rediscovering the repo. The plan is for each repo to learn as it goes:

- **Knowledge.** Facts about each area of the code, with file citations, written after each merge.
- **Corrections.** Review findings that keep coming back, counted, de-duplicated and approved by you.

The plugin, not the agent, picks the few lines that match a story's files and hands them over as a short brief. A no-memory holdout keeps it honest: if memory doesn't improve results, it switches itself off. See [docs/telemetry/agent-memory/README.md](docs/telemetry/agent-memory/README.md) for the plan, decisions and status.

Also planned: Kiro and Cursor as first-class providers.

## Code map

| Concern | File |
|---|---|
| Loop engine | `server/initiative-loop.ts` (entry), `server/initiative-loop/` (steps, PR, turn-end, supervision, controls) |
| Start files (loop, replay) | `server/start-file.ts`, `server/loop-trigger.ts`, `server/replay-trigger.ts` |
| How each step works (prompts) | `shared/story-method.ts` |
| How architecture sessions plan | `server/architecture-method.ts` |
| Folder layout | `server/harness-layout.ts` |
| Plan page rendering and serving | `server/plan-render.ts`, `server/plan-server.ts` |
| Context meter and telemetry | `shared/context-meter.ts`, `server/context-watch.ts`, `server/context-telemetry.ts` |
| CI watch (both loops) | `server/ci-watch.ts`, `server/pr-checks.ts` |
| Gates and step bar | `shared/gates.ts`, `shared/story-steps.ts` |
| Skills drawer and sources | `server/skill-sources.ts`, `shared/pipeline.ts` |
| Testing skill (Implement and Review only) | `shared/testing-skill.ts`, `server/testing-skill.ts` |
| The kit (skills, rules, linking) | `skills/`, `rules/`, `scripts/link-kit.mjs`, `skills/kit.test.mjs` |

The vocabulary, and the detail behind each concept, is in [`CONTEXT.md`](CONTEXT.md).

## Install

Plugins are trusted, unsandboxed code. Turn on **Settings → Plugins** on the daemon first, then install from the app (**Settings → Plugins → Plugin source**) or the CLI:

```bash
paseo plugin install github:denmercs/Orchestrator
# or from a checkout
npm install && npm run typecheck && paseo plugin install /path/to/Orchestrator
```

Open it from ⌘K → **Open orchestration dashboard**.

The kit (skills, and the test orchestrator's MCP server) also installs as a plugin in other editors.

Claude Code:

```bash
claude plugin marketplace add denmercs/Orchestrator
claude plugin install orchestrator@orchestrator-kit
```

Cursor (see the [Cursor plugins docs](https://cursor.com/docs/plugins) if your version differs):

- Local: copy or symlink this repo to `~/.cursor/plugins/local/orchestrator`, then reload Cursor.
- Team marketplace: import this repo's URL (`https://github.com/denmercs/Orchestrator`) as a team marketplace.

The test orchestrator also installs on its own, without the plugin: see [test-orchestrator/README.md](test-orchestrator/README.md).

## Run without Paseo

The initiative loop also runs headless, with one child process per step on an agent CLI (`claude`, `codex`, `cursor-agent` or `opencode`) and plain `git worktree` for story workspaces. The loop itself is the same, so gates are unchanged: Plan waits at `awaiting-approval`, and nothing merges without `autoMerge`.

```bash
node bin/orchestrator.mjs loop --repo . --initiative <id> --agent claude
node bin/orchestrator.mjs loop --repo . --initiative <id> --agent claude --approve S1
```

- `--deep <cli[/model]>` and `--fast <cli[/model]>` set the CLI per role; `--agent <cli>` sets both. The repo can set them in `.orchestrator/pipeline.json` as `"hosts": { "cli": { "deep": "claude/opus", "fast": "codex/gpt-5" } }`; flags win. When a role is set it wins over the loop's own per-step model.
- `--approve <story>` sends the plan approval; editing the story to `plan-done` works too.
- `--every <seconds>` sets the tick (default 30). It runs until Ctrl-C; `--until-idle` exits once nothing runs and every story waits on a human or GitHub.
- `--worktrees <dir>` moves the worktrees (default `~/.orchestrator/worktrees`). Session records and the loop registry are per repo, in `~/.orchestrator/headless-sessions-<repo hash>.json` and `headless-loops-<repo hash>.json`. A run drives every loop-on initiative in its repo, not only `--initiative`, and `--approve` works only on a story at `awaiting-approval`.
- A CLI has no mid-turn steering: a nudge sent while a step runs is queued for its next run. Only `claude` resumes a session; the others start a fresh run that carries on from `.harness/state.md`.

## Use the loop from another IDE

`orchestrator mcp` serves the same initiative loop to an IDE agent over MCP (stdio), so Cursor, Codex or Claude Code can work the stories with no Paseo. The engine still decides the order and the gates; your agent runs one step at a time. Four tools: `loop_status`, `next_step` (the story, step, worktree and prompt, or why there is none), `record_marker` (ends the step) and `open_pr`. The portable skill `skills/plan/orchestrator-loop/SKILL.md` tells the agent how to use them; `scripts/link-kit.mjs` links it like any other kit skill.

Add the server to the IDE, pointing at this checkout and the repo to drive. Cursor reads `.cursor/mcp.json` and Claude Code reads `.mcp.json`; both take this:

```json
{
  "mcpServers": {
    "orchestrator-loop": {
      "command": "node",
      "args": ["<checkout>/bin/orchestrator.mjs", "mcp", "--repo", "<repo>"]
    }
  }
}
```

```toml
# Codex: ~/.codex/config.toml
[mcp_servers.orchestrator-loop]
command = "node"
args = ["<checkout>/bin/orchestrator.mjs", "mcp", "--repo", "<repo>"]
```

- `--repo <dir>` is the repo whose initiative to drive (default: the current folder). `--worktrees <dir>` moves the story worktrees (default `~/.orchestrator/worktrees`). The agent works only in the worktree `next_step` names.
- Plan waits at `awaiting-approval`: the human approves in chat, then the agent calls `record_marker` with `plan-done`. After a clean Review the loop opens the PR; nothing merges without `autoMerge`.
- Use one host per initiative. Do not run this server and the Paseo plugin or `orchestrator loop` on the same initiative; no lock stops it.
- Its queue and loop registry are per repo, in `~/.orchestrator/mcp-sessions-<repo hash>.json` and `mcp-loops-<repo hash>.json`.

## Develop

```bash
npm test
npm run typecheck
paseo plugin reload orchestrator
```

Back up `~/.paseo/plugin-settings/orchestrator` before `paseo plugin update`, because an update wipes the plugin's settings.
