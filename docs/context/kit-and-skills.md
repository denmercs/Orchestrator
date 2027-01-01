# Kit and skills

Part of the vocabulary; index in CONTEXT.md.

## Kit

The skills and rules this repo ships. `skills/` is grouped by Story pipeline phase (`plan`, `implement`, `review`, `done`), one `skills/<phase>/<name>/SKILL.md` per skill, with any scripts inside that skill's own `scripts/` folder. `rules/` holds the engineering rules; `rules/index.md` lists them.

Skills reach agents the usual way: connect this repo as a pinned git Skill source, then Worktree copy and Skill attachment work as for any other source. The plugin never links or writes to `~/.claude/skills`. Only the hand-run `scripts/link-kit.mjs` does: it links the kit's skills and rules into the global agent folders. The guard test `skills/kit.test.mjs` keeps kit content public-safe. The kit also ships as a Claude Code and Cursor plugin through four manifests: `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `.cursor-plugin/plugin.json` and `.cursor-plugin/marketplace.json`; `skills/plugin-manifests.test.mjs` checks them. Claude Code's plugin carries no rules (no rules field), so those still come from `link-kit` or the loop's per-repo rules.

## Skill source

A place skills are read from. Code: `SkillSource` in `shared/pipeline.ts` (`id`, `label`, `location`, `kind`, `enabled`, `pin`). Sources are stored in the pipeline settings (`sources`) and managed on the drawer's **Sources** tab. There are three kinds of location, worked out by `parseLocation` in `server/skill-sources.ts`:

- **git**: an `owner/repo` (taken as GitHub) or a git URL (`https://`, `ssh://`, `git@`). `addSource` clones it and pins it to the current commit.
- **folder**: an absolute or `~/` path. Read live in place. It has no pin and no checkout.
- **`installed`** (`MACHINE_SOURCE`): the skills already on this machine. `scanMachine` reads `~/.claude/skills`, `~/.agents/skills`, `~/.kiro/skills` and `~/.claude/commands`. It is never stored in `sources` and nothing is copied for it. The drawer shows it as **This machine**.

`kind` (`team`, `personal`, `imported`) says who owns the source. It does not say how the source is read. `enabled: false` keeps a source connected but leaves its skills out of the catalog.

- **Pin**: the commit a git source is held at (`pin`). It only moves when someone runs **Check for updates** (`checkSource`), which fetches without moving the pin, and then presses **Update to `<sha>`**. Folder and `installed` sources have no pin.
- **Checkout**: the local clone of a git source, at `SOURCES_ROOT/<id>` (`~/.orchestrator/skill-sources/<id>`). `materialise` keeps it on the pin before anything is read from it.

_Avoid_: repo, registry, library, provider (for a source); version, ref (for the pin).

## Catalog skill

One skill that can be picked, as listed by `loadCatalog`. Code: `CatalogSkill` (`name`, `folder`, `description`, `source`, `kind`). The catalog is every `installed` skill plus the skills of each enabled source.

- `name` is the `name` in the skill's `SKILL.md` frontmatter, falling back to `folder` when there is none. This is the name skills.sh uses. For a command it is the file name without `.md`.
- `folder` is the folder holding `SKILL.md`, or the command's file name without `.md`.
- `description` is the frontmatter `description` (one line, trimmed), or `""`. `readFrontmatter` parses both keys.
- `source` is the `id` of the Skill source it came from, or `installed`.
- `kind` is `skill` (a folder with `SKILL.md`, found up to five folders deep) or `command` (a `.md` file in `commands/` or `.claude/commands/`).

_Avoid_: plugin, tool, package.

## Skill ref

A pointer from the pipeline settings to a catalog skill. Code: `SkillRef` (`name`, `source`). It matches a catalog skill on the same `source` whose `name` or `folder` equals the ref's `name` (`matchesRef` in `shared/pipeline.ts`; `findSkill` on the server prefers a `name` match). Refs saved with folder names keep working. A ref whose source is gone, turned off, or has no skill by that name is not an error when saved. `installSkills` reports it as a warning when the phase starts.

_Avoid_: skill id, skill key.

## Pipeline phase extras

The extra skills a Story pipeline phase loads on top of the skill it runs. Code: `Phase.extras`, an array of `Extra` (a Skill ref plus optional `required` and `optional` flags). The skill the phase runs is `Phase.runs`, a single Skill ref or `null` for the built-in step, and is not an extra. The phase prompt names the extras with "Also use these skills: …".

An extra marked `required` in `DEFAULT_PHASES` is always loaded, even if saved settings removed it. `phaseSkills` adds it back. The defaults have none today. Plan, Implement and Review run the kit's `story-plan`, `story-impl` and `peer-review` (`Phase.runs` is a `kit` Skill ref); Done runs its built-in step from `shared/story-method.ts`, and its `Phase.runs` is `null` unless you pick a skill.

Plan's default extra is `stacked-prs` from `installed` (This machine), not required: it sizes the story's PRs and has Plan add a `## Slices` checklist after `## Cycles` when the work is more than one idea or about 1,000 source lines. The skill lives in this repo at `skills/plan/stacked-prs/`, its line counter in `scripts/count-lines.mjs`; `link-kit` links it into the global agent folders. Saved pipeline settings replace the defaults, so a machine with saved settings adds it once on Plan in the Skills drawer. An `installed` ref missing from the machine is skipped without a warning, and the prompt still names it. Diagnose loads it too, as a Plan step.

The initiative loop uses the same extras: each loop step loads the extras of the phase it maps to (see Loop step skills).

_Avoid_: add-ons, plugins, secondary skills.

## Repo pipeline

A repo's own Story pipeline: `.orchestrator/pipeline.json` at the repo root, committed with the code. Code: `RepoPipeline` in `shared/repo-pipeline.ts`; `repoPipelineConfig` (`server/repo-pipeline.ts`) applies it over the host's pipeline settings, reading it from the story's worktree. It only tunes the four existing phases (plan, implement, review, done); it does not add phases. `subtractLine` (read by `repoSubtractLine`, default `SC7_PHASE_LINE` = 5,000) is the net-lines line above which the subtraction gate files a story before Phase acceptance; 0 turns the gate off. The factory reads it too (`factorySubtractLine`), but there unset means off.

- `phases.<id>` may set `label`, `runs`, `extras`, `then` and `profile`. `profile` is a Paseo agent profile (id or name), which sets the phase's model. Fix CI runs on Implement's.
- Top level may set `reviewRounds`, `maxFixes` and `closeOnMerge`. `maxFixes` is the Fix CI limit (0 to 20; 0 turns Fix CI off for the repo). Both CI watches use it before the host value (`repoMaxFixes` in `server/repo-pipeline.ts` for the initiative loop).
- Top level may set `testingSkill`: which testing guidelines Implement and Review load (see **Testing skill**). Absent or `true` is the built-in one, a repo-relative path is the repo's own Markdown file, `false` loads none. Absolute paths and `..` are rejected.
- Top level may set `reviewMode`: `"full"` (the default, also when absent) or `"light"` (see **Light review**). Like `testingSkill` it is repo-only: the host has no review mode, and `repoReviewMode` (`server/repo-pipeline.ts`) reads it from the story's worktree for both the initiative loop and the Story pipeline. A missing or broken file, or any other value, is `"full"`.
- Top level may set `knownMistakes`: `false` turns off Plan's `## Known mistakes` section and the `held_corrections` record for the repo (see **Known mistakes** in docs/context/memory.md). Absent or any other value is on. Repo-only, like `reviewMode`: `repoKnownMistakes` (`server/repo-pipeline.ts`) reads it from the story's worktree, and a missing or broken file is on.
- Top level may set `rules`: a list of bare kit rule names (`["frontend-engineering"]`) the repo's story agents get (see **Kit rules**). Repo-only, like `testingSkill`. A name that isn't lowercase letters, digits and hyphens fails parse, so it can't carry a path.
- Top level may set `uiGlobs`: the globs that make a story a **UI story**. A non-empty array overrides the default, `false` turns UI detection off for the repo, and an empty array fails parse. Repo-only, like `testingSkill`. `uiGlobsOf` (`shared/repo-pipeline.ts`) returns the default when the repo sets none.
- Top level may set `appUrl`: the URL the repo's app serves on. `canStartApp` counts it as a way to start the app (see **Runtime evidence**).
- Top level may set `verify` (commands that prove a story's work) and `secondReview` (high-risk paths and the profile that reviews them): see **Verify** and **Second review**. Both are strict, repo-only and not read by anything yet.
- Anything left out keeps the host value. A `then` the phase doesn't allow keeps the host's. A missing or broken file is ignored (broken ones log a warning).
- Skill sources stay host-wide, so a skill ref names a source connected on the host.
- The initiative loop reads the same file for its steps' extras and model (through `STEP_PHASES`). The host's on/off switch still gates the Story pipeline.

_Avoid_: repo settings, local config.

## Testing skill

The testing guidelines (behavior over implementation, no false positives, accessible queries, `userEvent`, async waits, typed ES-module mocks, cleanup, WordPress stores and REST). Code: `TESTING_SKILL` in `shared/testing-skill.ts`; `prepareTestingSkill` (`server/testing-skill.ts`) writes it to `.harness/skills/testing-guidelines/SKILL.md` in the story worktree and the step prompt points at it (`testingLine`).

- Only `TESTING_STEPS` (Implement and Review) get it: per-cycle agents, the subagent parent (inside its `## Cycle brief`, so every subagent gets it), review-fix rounds, Review and re-review, in both the initiative loop and the Story pipeline. Plan, Diagnose, the PR step and Fix CI never do.
- The text lives in `shared/`, not `skills/`, so `link-kit` never makes it a global skill loaded in every repo.
- A repo overrides it with `testingSkill` in `.orchestrator/pipeline.json`. A named file that is missing falls back to the built-in one with a skill warning on the story.

## Kit rules

The kit's engineering rules (`rules/<name>.mdc`) a repo picks for its story agents with `rules` in `.orchestrator/pipeline.json`. Code: `rulesOf` (`shared/repo-pipeline.ts`); `repoRules` and `prepareRules` (`server/kit-rules.ts`); `kitRulesDir` (`server/kit-source.ts`) is the `rules/` folder beside the kit's `skills/`.

- At every step start, in the initiative loop (`launchStep`) and the Story pipeline (`startPhase`), `prepareRules` copies each named rule, unchanged, as `<name>.md` into `.claude/rules/orchestrator/` and `.kiro/steering/orchestrator/` in the story worktree, and adds both folders to `info/exclude`. Both CLIs load only `.md` files there, so the extension changes and the frontmatter stays as is: a chosen rule loads every session.
- The `orchestrator/` folders belong to the plugin. Each step wipes and rewrites them, so a rule dropped from the list disappears. A folder with committed files is left alone with a warning.
- Story agents only, and only repos that set `rules`. Normal chats, a repo without the key, and providers other than Claude Code and Kiro see no change. `link-kit` and the global rule set are untouched.
- An unknown name, a missing kit folder or a git problem is a warning on the story, never a failed step.

## skills.sh registry

The public skills.sh index, used to *find* skills. Searching it gives a GitHub `owner/repo` that holds the skill. That repo is then connected as a git Skill source, pinned like any other. The registry never installs anything and is not a Skill source itself. The Skills drawer's Sources tab searches it (**Search skills.sh**); **Connect** on a result adds its repo as an imported source.

_Avoid_: marketplace, store, skills.sh source.

## Skill attachment

A skill handed to an agent that is already running, through that agent's composer, instead of through a pipeline phase. The skill is read from a connected Skill source. Nothing is copied into the worktree or installed globally. Pipeline phase extras serve new story agents. Attachments serve running agents. `readSkill` returns what an attachment carries: the `SKILL.md` body after the frontmatter, absolute paths to the skill's other files in the pinned checkout, folder or machine path, and the source's pin as `commit`. It reads only connected, enabled sources (and `installed`) and never clones anything else. Every composer offers them through the **Skills** attachment source (`skills.attach`): the attached text is a header naming the skill, its source and short pin, then the body, then a `## Files in this skill` list.

_Avoid_: skill injection, skill upload.
