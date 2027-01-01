// How one story is delivered, for both the initiative loop (server/initiative-loop.ts) and the
// Story pipeline (server/pipeline-advance.ts). Each step runs in a fresh agent in the story's worktree and
// gets its prompt from here; the server decides which step runs next from the marker the step
// writes. The prompts name no skills or slash commands, so they work the same for every provider
// (Claude, Cursor, Kiro). Edit here to change how every story is delivered.
//
// Implement runs one fresh agent per cycle, so no agent carries a whole story's context; or, given the
// story's unticked `cycles`, one parent agent that runs each cycle in a subagent (or itself, one at a time,
// where the provider has no subagents). Committing, pushing and opening the PR are done by the plugin,
// not by an agent.

import { LOOP_STEPS, STEP_LABELS, type LoopStep } from "./initiative-loop";
import { cleanSubject, prTitle } from "./naming";
import { testingLine } from "./testing-skill";
import { featureMapImplementLine, featureMapReviewLine, type FeatureVerdict } from "./feature-map";
import { evidenceLine, runAppLine, type EvidenceVerdict } from "./runtime-evidence";

export { LOOP_STEPS, STEP_LABELS, type LoopStep };

// The marker each step writes as the first line under `## Status` in .harness/state.md.
export const MARKERS = {
  planDone: "plan-done",
  diagnoseDone: "diagnose-done",
  diagnoseBlocked: "diagnose-blocked",
  implementDone: "implement-done",
  implementBlocked: "implement-blocked",
  reviewDone: "review-done",
  reviewFailed: "review-failed",
  prDone: "pr-done",
  fixDone: "fix-done",
} as const;

// The markers a supervised step answers with; the loop acts on each of them.
export const STEP_ANSWERS: Record<string, string[]> = {
  plan: [MARKERS.planDone],
  diagnose: [MARKERS.diagnoseDone, MARKERS.diagnoseBlocked],
  implement: [MARKERS.implementDone, MARKERS.implementBlocked],
  review: [MARKERS.reviewDone, MARKERS.reviewFailed],
};
// The markers that mean a step finished its work (the blocked ones are not).
export const STEP_DONE: Record<string, string[]> = {
  plan: [MARKERS.planDone],
  diagnose: [MARKERS.diagnoseDone],
  implement: [MARKERS.implementDone],
  review: [MARKERS.reviewDone, MARKERS.reviewFailed],
  pr: [MARKERS.prDone],
};

export type StoryContext = {
  id: string;
  title: string;
  // Story file text for initiative stories; empty for Jira tickets, which the agent reads itself.
  body: string;
  // The Jira key and link: a Jira ticket's own, or the bug a Diagnose story fixes.
  ticketKey: string | null;
  ticketUrl: string | null;
  // Initiative stories only.
  storyFile: string | null;
  storiesDir: string | null;
  phaseLabel: string | null;
  phaseTitle: string | null;
  architectureFile: string | null;
  initiativeTitle: string | null;
  initiativeFile: string | null;
  branch: string;
  // Remote-tracking base, e.g. origin/main.
  base: string;
};

export type Cycle = { number: number; name: string; line: string; done: boolean };

// What the story was expected to cost, with the actuals so far. `n` is the comparable stories the numbers came from.
export type ExpectedResult = {
  costUsd: number;
  reviewRounds: number;
  files: number;
  n?: number;
  actual: { costUsd: number | null; reviewRounds: number | null; fixAttempts: number | null };
};

export type StepExtra = {
  round: number;
  failing?: string;
  // Implement round > 1: the round follows a failed Verify, so the fixes are under `## Verify failures`, not `## Review findings`.
  verifyFailed?: boolean;
  // Implement: the one cycle this agent works, and the plan it works from.
  cycle?: Cycle;
  plan?: string;
  // Implement parent: the cycles it runs in subagents. Only unticked ones are listed.
  cycles?: Cycle[];
  // Extra skills the user picked for this step, named in the prompt with the path they were copied to.
  skills?: StepSkill[];
  // Existing-path entries in `## Plan` that aren't in the worktree.
  missing?: string[];
  // Plan, implement, review and fix: memory brief lines, shown as `## Memory brief`. Absent or empty leaves the prompt unchanged.
  brief?: string[];
  // Plan: past-mistake lines, shown as `## Known mistakes` right after the brief. Absent or empty leaves the prompt unchanged.
  mistakes?: string[];
  // Plan: the previous related story's lines, shown as `## Previous related story` after Known mistakes. Absent or empty leaves the prompt unchanged.
  related?: string[];
  // Implement, review and fix: the story's expected numbers and actuals so far, shown as `## Expected result`.
  // Absent leaves the prompt unchanged.
  expected?: ExpectedResult;
  // Review: list findings only, no fixing or full suite. The memory replay uses it; the live loop never does.
  findingsOnly?: boolean;
  // Review: this is the second review, by another model family, over these high-risk files.
  second?: { paths: string[] };
  // Review: the repo's light review mode (`"reviewMode": "light"` in .orchestrator/pipeline.json). Round 1 runs
  // only the story's own tests; later rounds only check the fixes. findingsOnly wins when both are set.
  light?: boolean;
  // Implement and Review: the worktree path of the testing-guidelines skill (shared/testing-skill.ts).
  // Ignored by every other step, so Plan, the PR step and Fix CI never name it.
  testingSkill?: string;
  // Plan, Implement and Review: the text of rules/engineering.md, pasted into the shared step text
  // (see principlesBlock). Absent or empty leaves the prompt unchanged.
  principles?: string;
  // Implement: the story is a UI story, so the prompt tells the agent to run the app (shared/runtime-evidence.ts).
  // The caller sets it for a cycle agent only on the last unticked cycle.
  runApp?: boolean;
  // Review: the plugin's runtime evidence verdict. Ignored by a findings-only review.
  evidence?: EvidenceVerdict;
  // Implement: the plan's feature card ids and the map file to update (shared/feature-map.ts). Not for the subagent parent.
  featureMap?: { path: string; ids: string[] };
  // Review: the code's feature map verdict. Ignored by a findings-only review.
  featureCheck?: FeatureVerdict;
  // Implement: an advisor has looked at the repeated test failure, so the prompt starts by pointing at its verdict.
  advised?: boolean;
};

export type StepSkill = { name: string; path?: string };

// The text after "Also use these skills: ". Skill names never hold ", " or " (", so parseSkills can split it.
export function formatSkills(skills: StepSkill[]) {
  return skills.map((skill) => (skill.path ? `${skill.name} (${skill.path})` : skill.name)).join(", ");
}

export function parseSkills(text: string): StepSkill[] {
  return text
    .split(", ")
    .filter(Boolean)
    .map((part) => {
      const match = /^(.+?) \((.+)\)$/.exec(part);
      return match ? { name: match[1], path: match[2] } : { name: part };
    });
}

const STATE = ".harness/state.md";
// The plan is pasted into each cycle prompt so the agent starts from it instead of re-exploring.
const PLAN_LINES = 60;

// How an Implement agent hands the plugin its commit subject: the line after the marker.
const DONE = `\`${MARKERS.implementDone}\` and put the commit subject on the next line: one line in plain words,
imperative mood (e.g. "Let Claude commit, push and open PRs in this repo"),
under 72 characters, with no story id, no "Cycle N" and no \`feat:\` prefix`;

// The story's working file in its worktree. The plugin seeds it; every step reads and updates it.
export function seedState(story: StoryContext) {
  return `# ${story.id} — ${story.title}

## Status
starting

## Plan

## Open decisions

## Cycles

## Proof

## Evidence

## Review findings

## Preview
`;
}

function context(story: StoryContext, missing: string[] = []) {
  const where = [
    story.initiativeFile ? `- Initiative "${story.initiativeTitle ?? ""}": ${story.initiativeFile}` : "",
    story.phaseLabel
      ? `- ${story.phaseLabel} — ${story.phaseTitle ?? ""}${story.architectureFile ? `: plan in ${story.architectureFile}` : ""}`
      : "",
    story.storiesDir ? `- Stories folder: ${story.storiesDir}` : "",
    `- Branch ${story.branch || "(this worktree's branch)"}, cut from ${story.base}. This worktree is the story's only checkout.`,
  ].filter(Boolean);
  return [
    `## Story ${story.id} — ${story.title}`,
    story.storyFile ? `Story file: ${story.storyFile}` : "",
    story.ticketUrl ? `Jira: ${story.ticketUrl}` : "",
    "",
    story.body.trim() ||
      (story.ticketUrl ? "_(Read the ticket with the Jira tools when your step needs it.)_" : "_(no body)_"),
    "",
    missing.length
      ? `These paths in ## Plan don't exist: ${missing.join(", ")}. Find the right ones and correct ## Plan.`
      : "",
    "",
    "## Where it sits",
    ...where,
  ]
    .filter((line, i, all) => line !== "" || (i > 0 && all[i - 1] !== ""))
    .join("\n");
}

function followUps(story: StoryContext) {
  if (!story.storiesDir) {
    return `- Work found outside this story (a bug elsewhere, missing groundwork, a follow-up) is not done here.
  Note it under \`## Review findings\` as "follow-up: <what and why>".`;
  }
  return `- Work found outside this story (a bug elsewhere, missing groundwork, a follow-up) is not done here. File it as a
  new story file in the stories folder named under \`## Where it sits\`, named NN-<slug>.md (NN after the highest
  existing number) with frontmatter \`id\` (next free id in the same style), \`title\`, \`status: todo\`,
  \`depends_on\` (only stories that must merge first) and \`discovered_from\` set to this story's id, and a short
  body saying what and why. At most three per story; after that, note it under \`## Review findings\` instead.`;
}

const FRESH = "You are a fresh agent for this step only, inside the Orchestrator story loop.";

const RULES = (story: StoryContext) => `## Rules for every step
- Work only in this worktree, on this story. Follow the repo's instructions (AGENTS.md, CLAUDE.md, .cursor/rules,
  .kiro/steering, CONTRIBUTING.md) and its own scripts for tests, lint and build. Your tool already loaded some
  of those files into your context; don't open them again, only the ones that exist and aren't there yet.
- ${STATE} is this story's working file. Keep its section headings; update only the sections your step owns.
- Keep context small: open the files in \`## Plan\` first,
  search further only when they turn out wrong or incomplete, and when they do, correct \`## Plan\`.
  Run the narrowest test command that covers your work,
  and run tests, lint and build through \`.harness/bin/brief\` (for example \`.harness/bin/brief npm test\`).
  Its output is failures plus a summary; the full log is in \`.harness/logs/\`.
- End the step by replacing everything under \`## Status\` with your marker on its own line. The plugin reads
  that line when your turn ends and starts the next step in a fresh agent. Do not start the next step yourself.
- Do not commit, push or merge. The plugin commits each finished step and opens the PR.
${followUps(story)}
- If the human messages you, answer and follow their direction, then finish this step.`;

// A Jira ticket has a ticket URL and no story file text of its own.
const isJira = (story: StoryContext) => Boolean(story.ticketUrl) && !story.body.trim();

const SECOND_PATH_CAP = 30;

function secondReviewLine(second: { paths: string[] } | undefined) {
  if (!second) return "";
  const { paths } = second;
  const shown = paths.slice(0, SECOND_PATH_CAP).join(", ");
  const more = paths.length > SECOND_PATH_CAP ? ` and ${paths.length - SECOND_PATH_CAP} more` : "";
  return `You are the second reviewer, a deeper second look at these high-risk files: ${shown}${more}. Judge the diff yourself before you read the existing ## Review findings. Tag each finding you add \`[2nd]\`.`;
}

// The steering principles for a step. Empty outside plan, implement and review, or with no text. Review
// also names the principle it cites, so findings can be counted.
const PRINCIPLES_STEPS: readonly LoopStep[] = ["plan", "implement", "review"];
const REVIEW_CITES = "When a finding flags added code, start \"what is wrong\" with the principle's name, for example `speculative abstraction: …`.";
function principlesBlock(step: LoopStep, text: string | undefined): string {
  const body = text?.trim();
  if (!body || !PRINCIPLES_STEPS.includes(step)) return "";
  return step === "review" ? `${body}\n${REVIEW_CITES}` : body;
}

export function stepPrompt(step: LoopStep, story: StoryContext, extra: StepExtra) {
  const label = extra.cycle ? `${STEP_LABELS[step]} cycle ${extra.cycle.number}` : STEP_LABELS[step];
  const head = `${label} for story ${story.id} — ${story.title}${extra.round > 1 ? ` (round ${extra.round})` : ""}.`;
  const skills = extra.skills?.length ? `Also use these skills: ${formatSkills(extra.skills)}.` : "";
  const jira = isJira(story);
  // Text shared by every story at this step comes first, so the provider can cache it across agents.
  // STEPS get no story; story values go after the head, in STEP_DATA and context().
  const data = STEP_DATA[step]?.(story, extra) ?? "";
  // The testing pointer is the same for every story in a repo, so it sits with the shared step text. The
  // subagent parent carries it inside its cycle brief instead, so each subagent gets it.
  const testing = isParent(step, extra) ? "" : testingLine(step, extra.testingSkill);
  const principles = isParent(step, extra) ? "" : principlesBlock(step, extra.principles);
  const runApp = step === "implement" && extra.runApp && !isParent(step, extra) ? runAppLine() : "";
  const evidence = step === "review" && !extra.findingsOnly ? evidenceLine(extra.evidence) : "";
  const mapImplement = step === "implement" && !isParent(step, extra) ? featureMapImplementLine(extra.featureMap) : "";
  const mapReview = step === "review" && !extra.findingsOnly ? featureMapReviewLine(extra.featureCheck) : "";
  const second = step === "review" ? secondReviewLine(extra.second) : "";
  const advisor = step === "implement" && extra.advised ? ADVISED_LINE : "";
  return [...(advisor ? [advisor] : []), FRESH, "", RULES(story), "", STEPS[step](extra, jira), testing, principles, runApp, evidence, mapImplement, mapReview, second, "", head, skills, "", data, "", context(story, extra.missing)]
    .filter((line, i, all) => line !== "" || all[i - 1] !== "")
    .join("\n");
}

// The first line of an Implement prompt that follows the advisor.
const ADVISED_LINE = "Read `## Advisor` in `.harness/state.md` first: an advisor has looked at the repeated test failure and left a verdict there.";

// Implement's first round with unticked cycles and no single cycle: one parent runs them in subagents.
const isParent = (step: LoopStep, { round, cycle, cycles }: StepExtra) =>
  step === "implement" && !cycle && Boolean(cycles?.length) && round === 1;

const IMPLEMENT_CYCLE = `## This step: one implement cycle
Work the one cycle under \`## Cycle N only\` below the story head, from the plan pasted there.
1. Write this cycle's test. Run it and confirm it fails for the reason you expect.
2. Make the smallest production change that passes it. Do not weaken the test.
3. Revert the production change, confirm the test fails again, restore it, confirm it passes.
4. Tick this cycle's line in \`## Cycles\` (\`- [x]\`) and add one line to \`## Evidence\`: the command and the
   fail → pass result.
Work only this cycle; a fresh agent takes the next one. Then set \`## Status\` to ${DONE}.
If you cannot go on (a missing decision, broken tooling, a dependency that isn't there), set it to
\`${MARKERS.implementBlocked}\` and put the reason on the next line.`;

const implementParent = (testingSkill: string | undefined, principles: string, runApp: boolean | undefined, featureMap: string) => `## This step: run the cycles in subagents
The cycles to run are under \`## Cycles to run\` below the story head, in order, with the plan pasted there.
1. Work the cycles one at a time, in order, never in parallel. For each, start a subagent and give it the
   \`## Cycle brief\` below plus that cycle's line. Run it in the foreground (\`run_in_background: false\`) and
   wait for its fail → pass report. Never end your turn while a subagent is running: the loop reads that as a
   stall.
2. When it reports the cycle done, tick its line in \`## Cycles\` (\`- [x]\`) and move on to the next cycle.
3. If a subagent cannot go on, stop: set \`## Status\` to \`${MARKERS.implementBlocked}\` and put its reason on the
   next line.
If you can't start subagents, work the cycles yourself, one at a time, in the same order, following the brief.
When every cycle is ticked, ${featureMap ? `${featureMap} Then ` : ""}${runApp ? `${runAppLine()} Then ` : ""}set \`## Status\` to ${DONE}.

## Cycle brief
Work the one cycle you were given, from \`## Plan\` in ${STATE}. The worktree may hold a half-finished cycle
from an earlier agent; check what is already there before you start.
1. Write this cycle's test. Run it and confirm it fails for the reason you expect.
2. Make the smallest production change that passes it. Do not weaken the test.
3. Revert the production change, confirm the test fails again, restore it, confirm it passes.
4. Add one line to \`## Evidence\`: the command and the fail → pass result.
Do not touch \`## Status\` or tick \`## Cycles\`; the parent does both. Report fail → pass, or why you
cannot go on.${testingSkill ? `\n${testingLine("implement", testingSkill)}` : ""}${principles ? `\n${principles}` : ""}`;

// What to look at. The live Review also runs the full suite; a findings-only one does not.
const REVIEW_LOOK = `Review the diff with the \`peer-review\` skill in its Own branch mode. If the repo has
docs/review-patterns.md (from \`review-patterns\`), use it. Also check:
- Every acceptance check is met, and each cycle has a test that would fail without its change.
- Nothing changed outside the story's scope.`;

const REVIEW_CHECKS = `${REVIEW_LOOK}
- The full test suite, lint and build pass (run them; keep only the summary and any failures).`;

// Both light prompts: the changed-files lint and the light type-check when the repo's AGENTS.md says how, and nothing
// else of the full gate. Local verification before the merge runs lint, type-check, the full suite and build.
const LIGHT_LINT = `If AGENTS.md gives a changed-files lint or a light type-check command, run each one it gives;
any error is a blocking finding. Do not run the full test suite, full lint or build; they run before the merge.`;

// Light mode's round 1: the same look, but only the story's own tests, the changed-files lint and the light
// type-check run.
const LIGHT_TESTS = `Run only the story's own test commands: the narrowest one under \`**Commands:**\` in \`## Plan\` and the
commands on the \`## Cycles\` lines (keep only the summary and any failures).
${LIGHT_LINT}`;

const LIGHT_REVIEW_CHECKS = `${REVIEW_LOOK}
- The story's own tests pass. ${LIGHT_TESTS}`;

// The plugin reads the checklist, not the marker, to decide between a fix round and the PR (afterReview).
const REVIEW_END = `Write \`## Preview\`: one line per app route or screen the story changes, "- <route> — what to look at", or
\`none — <why>\` when nothing is visible.
Write .harness/pr-body.md: a short Purpose, the Changes Made as bullets, and how it was tested.
When the review is written, set \`## Status\` to \`${MARKERS.reviewDone}\` with nothing after it. The plugin reads
the checklist: any unticked line goes to a fresh agent to fix, and when none is left the plugin commits and opens
the PR.`;

// The live Review only lists; a fresh agent fixes every unticked line.
const REVIEW_LIST = `Do not fix anything, even where a skill says you may: do not edit source or tests. The only files you may edit are ${STATE} and
.harness/pr-body.md, plus a follow-up story file when the rules above say to file one. A fresh agent fixes every
unticked line, blocking and non-blocking, and the next review checks those fixes.`;

// Replaces the fix and end parts when the Review only lists findings (the memory replay).
const FINDINGS_END = `Do not fix anything, and do not edit any file except ${STATE}. Do not run the full test suite, lint or build;
reading code, and running one targeted test to confirm a suspected bug, is fine. Do not write \`## Preview\` or
.harness/pr-body.md.
When the findings are written, set \`## Status\` to \`${MARKERS.reviewDone}\` with nothing after it.`;

const REVIEW_DIFF = `Review the diff against the base branch named under \`## Where it sits\` (\`git diff <base>...HEAD\`): check it
against the story, its acceptance, \`## Plan\` and \`## Cycles\`.`;

const REVIEW_FORMAT = `Replace what is under \`## Review findings\` with one checklist line per problem, keeping "follow-up:" lines:
- \`- [ ] blocking: file:line — what is wrong — what would fix it\` when it is wrong: an acceptance check not met,
  a bug, a security gap, a failing test, lint or build.
- \`- [ ] non-blocking: file:line — what could be better — how\` when it works but should improve: naming,
  readability, a missing edge-case test, a repo convention.`;

const REVIEW = `## This step: review the change as a fresh critic and list what you find
${REVIEW_DIFF}
${REVIEW_CHECKS}
${REVIEW_FORMAT}
${REVIEW_LIST}
${REVIEW_END}`;

const LIGHT_REVIEW = `## This step: review the change as a fresh critic and list what you find
${REVIEW_DIFF}
${LIGHT_REVIEW_CHECKS}
${REVIEW_FORMAT}
${REVIEW_LIST}
${REVIEW_END}`;

const REVIEW_FINDINGS = `## This step: review the change as a fresh critic and list what you find
${REVIEW_DIFF}
${REVIEW_LOOK}
${REVIEW_FORMAT}
${FINDINGS_END}`;

const REREVIEW_STEPS = `1. For each ticked line, check the fix in the diff against the base branch named under \`## Where it sits\`
   (\`git diff <base>...HEAD\`). If it isn't fixed, untick it and say why at the end of the line. A
   "won't fix" line you disagree with is unticked too.
2. Review the whole diff again. Add only new \`blocking:\` lines (\`- [ ] blocking: file:line — what is wrong — what
   would fix it\`): something the fixes broke, or a real defect missed before. Do not add new non-blocking lines.`;

const REREVIEW = `## This step: re-review the change after the fixes and list what you find
\`## Review findings\` holds the last review's checklist; the fix agent ticked each line it fixed.
${REREVIEW_STEPS}
${REVIEW_CHECKS}
${REVIEW_LIST}
${REVIEW_END}`;

const REREVIEW_FINDINGS = `## This step: re-review the change after the fixes and list what you find
\`## Review findings\` holds the last review's checklist; the fix agent ticked each line it fixed.
${REREVIEW_STEPS}
${REVIEW_LOOK}
${FINDINGS_END}`;

// Light mode's rounds 2 and later: check the fixes only, from the findings list and the diff. No review skill and
// no full checks beyond the changed-files lint and the light type-check. findingsOnly's re-review doesn't fit: it
// re-reviews the whole diff with peer-review and must not write \`## Preview\` or .harness/pr-body.md, which the PR needs.
const LIGHT_REREVIEW = `## This step: check the review fixes and list what is still open
Read only \`## Review findings\` in ${STATE} and the diff against the base branch named under \`## Where it sits\`
(\`git diff <base>...HEAD\`). The fix agent ticked each line it fixed. Do not use the peer-review or review-patterns
skills, and do not re-review the whole diff.
1. For each ticked line, check the fix is in the diff and run the story test that covers it (from \`## Cycles\` or
   \`**Commands:**\` in \`## Plan\`). If it isn't fixed, untick it and say why at the end of the line. A
   "won't fix" line you disagree with is unticked too.
2. Add only new \`blocking:\` lines (\`- [ ] blocking: file:line — what is wrong — what would fix it\`) for something
   a fix broke. Do not add new non-blocking lines.
${LIGHT_LINT}
${REVIEW_LIST}
Keep \`## Preview\` and .harness/pr-body.md; update them only where a fix changed them.
When the check is written, set \`## Status\` to \`${MARKERS.reviewDone}\` with nothing after it. The plugin reads
the checklist: any unticked line goes to a fresh agent to fix, and when none is left it commits and opens the PR.`;

function planData(plan: string | undefined) {
  const planLines = (plan ?? "").trim().split("\n");
  const planText = planLines.slice(0, PLAN_LINES).join("\n") + (planLines.length > PLAN_LINES ? "\n…" : "");
  return `The plan, from \`## Plan\`:
${planText || "_(empty — read ## Plan in the state file)_"}`;
}

function cyclesData(cycles: Cycle[], plan: string | undefined) {
  return `## Cycles to run
${cycles
  .filter((cycle) => !cycle.done)
  .map((cycle) => cycle.line)
  .join("\n")}

${planData(plan)}`;
}

function cycleData(cycle: Cycle, plan: string | undefined) {
  return `## Cycle ${cycle.number} only
${cycle.line}

${planData(plan)}`;
}

const STEPS: Record<LoopStep, (extra: StepExtra, jira: boolean) => string> = {
  plan: (_extra, jira) => `## This step: plan the story, then wait for approval
1. Read the story${jira ? " (the Jira ticket and its acceptance criteria)" : ""}, its phase plan and the code it touches. Use real paths from this checkout. Keep exploration tight: start from named files, use targeted searches, and stop exploring once you can write the plan instead of running broad repo-wide grepping loops.
2. Write \`## Plan\` in ${STATE}: the approach in a few lines, then these labelled lines, then how the story's
   acceptance will be checked. Later agents start from this section alone, so use real paths.
   - \`**Shape:**\` \`<shape> — <why>\`: feature, bugfix, refactor, perf, experiment or subtract; the shape picks the playbook.
   - \`**Files:**\` the paths you expect to change, with \`(new)\` after each new one.
   - \`**Calls:**\` the functions or interfaces the change uses, each with its path.
   - \`**Commands:**\` the narrowest test command for this work, and the gate.
   - \`**Out of scope:**\` nearby work this story does not do.
3. Write \`## Open decisions\`: each real choice as "question → recommended answer → what changes either way".
   List small defaults you assumed as "assumption → answer" lines.
4. Write \`## Cycles\`: the work as test-first cycles, one checklist line each, in order:
   \`- [ ] Cycle N — <name>: <failing test to write> → <smallest change that passes it>\`.
   Include the command that runs each cycle's test. Each cycle runs in its own fresh agent, so keep each one
   small and self-contained.
5. Write \`## Proof\`: one command that runs the changed path for real, and the text its output must contain:
   \`**Run:**\` and the command in backticks, then \`**Expect:** <text>\`. It passes when the command exits 0 and its output contains the
   Expect text. A UI story or a docs-only story writes \`**Exempt:** ui\` or \`**Exempt:** docs\` instead.
6. Do not write production code or tests.
7. Summarise the plan and the open decisions for the human, then ask them to approve it. Answer questions and
   rewrite the plan as they push back.
8. Only when they explicitly approve, set \`## Status\` to \`${MARKERS.planDone}\`. Waiting for them is expected.`,

  diagnose: () => `## This step: diagnose the bug, then plan the fix
The bug's Jira ticket is under \`## Bug\` below the story head.
1. Read the ticket and the code it touches. Keep exploration tight: start from named files and use targeted searches instead of broad repo-wide grepping loops. Reproduce the bug: a failing test where you can, else exact steps.
2. Then find the cause. Note what you ruled out on the way.
3. Write \`## Plan\` in ${STATE}: the cause and the fix in a few lines, then the same labelled lines a plan has
   (\`**Files:**\`, \`**Calls:**\`, \`**Commands:**\`, \`**Out of scope:**\`), then how the fix will be checked.
4. Write \`## Cycles\` as test-first checklist lines,
   \`- [ ] Cycle N — <name>: <failing test to write> → <smallest change that passes it>\`, each with its command.
   The first cycle is a failing regression test that reproduces the bug.
5. Write \`## Proof\`: a command that shows the bug is gone, and the text its output must contain:
   \`**Run:**\` and the command in backticks, then \`**Expect:** <text>\`. A UI or docs-only fix writes \`**Exempt:** ui\` or \`**Exempt:** docs\`.
6. Do not write production code or tests.
7. When all are written, set \`## Status\` to \`${MARKERS.diagnoseDone}\` without waiting for approval; Implement starts from your plan.
If you cannot reproduce the bug or find its cause, set it to \`${MARKERS.diagnoseBlocked}\` and put the reason on
the next line.`,

  implement: ({ round, cycle, cycles, testingSkill, principles, runApp, featureMap, verifyFailed }) => {
    if (cycle) {
      return IMPLEMENT_CYCLE;
    }
    if (cycles?.length && round === 1) {
      return implementParent(testingSkill, principlesBlock("implement", principles), runApp, featureMapImplementLine(featureMap));
    }
    if (round > 1 && verifyFailed) {
      return `## This step: fix the failing verify
The repo's verify commands failed on your last commit. \`## Verify failures\` has the failing command and its output, or
the files outside the plan. Fix the cause: give each fix to behaviour a test that fails before the fix, and add one
line per fix to \`## Evidence\`. Do not weaken a test or the verify commands to make them pass.
Then set \`## Status\` to ${DONE}.
If you cannot go on, set it to \`${MARKERS.implementBlocked}\` and put the reason on the next line.`;
    }
    if (round > 1) {
      return `## This step: fix the review findings
Review found problems. Fix every unticked line under \`## Review findings\`, blocking and non-blocking (skip
"follow-up:" lines). Give each fix to behaviour a test that fails before the fix, and add one line per fix to
\`## Evidence\`. Tick each line you fixed (\`- [x]\`). If a non-blocking line is wrong, tick it and end it with
"— won't fix: <why>"; the next review can reopen it. Do not work unticked cycles; fresh agents take those.
Then set \`## Status\` to ${DONE}.
If you cannot go on, set it to \`${MARKERS.implementBlocked}\` and put the reason on the next line.`;
    }
    // No checklist in ## Cycles: one agent does the whole change.
    return `## This step: implement the story
\`## Cycles\` has no checklist, so work the change test-first from \`## Plan\`:
1. Write a test, run it and confirm it fails for the reason you expect.
2. Make the smallest production change that passes it. Do not weaken the test.
3. Add a line to \`## Evidence\`: the command and the fail → pass result. Repeat until the story is done.
Then set \`## Status\` to ${DONE}.
If you cannot go on, set it to \`${MARKERS.implementBlocked}\` and put the reason on the next line.`;
  },

  review: ({ round, findingsOnly, light }) => {
    if (findingsOnly) return round > 1 ? REREVIEW_FINDINGS : REVIEW_FINDINGS;
    if (light) return round > 1 ? LIGHT_REREVIEW : LIGHT_REVIEW;
    return round > 1 ? REREVIEW : REVIEW;
  },

  // Verify runs no agent, so this is never sent; the record needs an entry for every step.
  verify: () => "## This step: verify the story\nThe loop runs the repo's verify commands itself. No agent runs here.",

  // Kept for stories that were already at this step; new stories get their PR from the plugin.
  pr: () => `## This step: open the pull request
1. Push the branch with the push command under \`## PR commands\`.
2. Open the PR with the \`gh pr create\` command under \`## PR commands\`.
   If a PR for the branch already exists, keep it.
3. Set \`## Status\` to \`${MARKERS.prDone}\` with the PR URL on the next line.
This step may push. Do not wait for CI and do not merge.`,

  fix: ({ round }) => `## This step: fix the failing CI checks (attempt ${round})
The checks that failed on the PR's latest commit are under \`## Failing checks\` below the story head.

1. Reproduce each failure locally with the repo's own command where you can.
2. Fix the cause, not the check. Do not skip, disable or weaken tests or lint rules.
3. Set \`## Status\` to \`${MARKERS.fixDone}\` with one line on what you changed.
   That line is the commit subject: plain words, imperative mood, under 72 characters, no story id. The plugin
   commits and pushes.
If the failure is not caused by this branch (flaky infrastructure, a broken base branch), change nothing and say so
on the line after \`${MARKERS.fixDone}\`.`,
};

const MEMORY_REPORT_LINE =
  "Notes in `## Memory brief` point at code; trust the code. If a note is wrong, add `- <note line> — <why>` under `## Memory reports` in `.harness/state.md`.";

// The `## Memory brief` block, then (when `report` is set) the line that says how to report a wrong note.
// Empty when there are no lines, so the prompt is unchanged.
function memoryBrief(brief: string[] | undefined, { report }: { report: boolean }) {
  if (!brief?.length) return "";
  const lines = brief.map((l) => `- ${l}`).join("\n");
  return `## Memory brief\n${lines}${report ? `\n${MEMORY_REPORT_LINE}` : ""}`;
}

// The `## Known mistakes` block: the lines as bullets, then one closing line. Empty when there are none.
function knownMistakesBlock(mistakes: string[] | undefined) {
  if (!mistakes?.length) return "";
  const lines = mistakes.map((l) => `- ${l}`).join("\n");
  return `## Known mistakes\n${lines}\nPast stories here made these mistakes; plan so this one doesn't.`;
}

// The `## Previous related story` block: the lines as bullets. Empty when there are none.
function relatedBlock(related: string[] | undefined) {
  if (!related?.length) return "";
  return `## Previous related story\n${related.map((l) => `- ${l}`).join("\n")}`;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

// The `## Expected result` block. Implement also gets the line that asks why it went past the expected files.
// Empty when there is nothing expected, so the prompt is unchanged.
function expectedBlock(expected: ExpectedResult | undefined, { files }: { files: boolean }) {
  if (!expected) return "";
  const { actual } = expected;
  const from = expected.n === undefined ? "" : `, from ${expected.n} comparable ${expected.n === 1 ? "story" : "stories"}`;
  const so: string[] = [];
  if (actual.costUsd !== null) so.push(`$${actual.costUsd.toFixed(2)} so far`);
  if (actual.reviewRounds !== null) so.push(plural(actual.reviewRounds, "review round"));
  if (actual.fixAttempts !== null) so.push(plural(actual.fixAttempts, "fix attempt"));
  const lines = [
    "## Expected result",
    `Expected: $${expected.costUsd.toFixed(2)}, ${plural(expected.reviewRounds, "review round")}, ${plural(expected.files, "file")}${from}.`,
    so.length ? `Actual: ${so.join(", ")}.` : "",
    files ? "If you change more files than expected, say why in `## Evidence`." : "",
  ];
  return lines.filter(Boolean).join("\n");
}

// Story-specific data a step needs, placed after the head so it does not break the shared prefix.
const STEP_DATA: Partial<Record<LoopStep, (story: StoryContext, extra: StepExtra) => string>> = {
  diagnose: (story) => `## Bug
${[story.ticketKey, story.ticketUrl].filter(Boolean).join(" — ") || "(no ticket; the story body describes the bug)"}`,
  plan: (_story, { brief, mistakes, related }) =>
    [memoryBrief(brief, { report: true }), knownMistakesBlock(mistakes), relatedBlock(related)].filter(Boolean).join("\n\n"),
  implement: (_story, { round, cycle, cycles, plan, failing, brief, expected }) => {
    // The checks a QA seat saw fail, for the Implement round that follows it.
    const failed = failing ? `## Failing checks\n${failing}` : "";
    const memory = memoryBrief(brief, { report: true });
    const result = expectedBlock(expected, { files: true });
    if (cycle) return [cycleData(cycle, plan), failed, memory, result].filter(Boolean).join("\n\n");
    return [cycles?.length && round === 1 ? cyclesData(cycles, plan) : "", failed, memory, result].filter(Boolean).join("\n\n");
  },
  review: (_story, { brief, findingsOnly, expected }) =>
    [memoryBrief(brief, { report: !findingsOnly }), expectedBlock(expected, { files: false })].filter(Boolean).join("\n\n"),
  fix: (_story, { failing, brief, expected }) =>
    [`## Failing checks\n${failing ?? "(see the PR's checks)"}`, memoryBrief(brief, { report: true }), expectedBlock(expected, { files: false })]
      .filter(Boolean)
      .join("\n\n"),
  pr: (story) => `## PR commands
- Push: \`git push -u origin ${story.branch}\`
- Open: \`gh pr create --base ${story.base.replace(/^origin\//, "")} --head ${story.branch} --title "${prTitle({ ...story, jira: isJira(story) }).replace(/"/g, "'")}" --body-file .harness/pr-body.md\``,
};

// The first non-empty line under the last `## Status`, and the lines after it (a reason or a URL).
export function readMarker(state: string) {
  const lines = statusSection(state)
    .split("\n")
    .map((line) => line.trim().replace(/^`|`$/g, ""))
    .filter(Boolean);
  return { marker: lines[0]?.toLowerCase() ?? null, detail: lines.slice(1).join(" ") };
}

// Replaces the body of `## Status` with one line. Extra Status sections (an agent that wrote its own) are dropped.
export function writeMarker(state: string, marker: string) {
  if (!/^##\s+Status\s*$/m.test(state)) return `${state.trimEnd()}\n\n## Status\n${marker}\n`;
  let first = true;
  return state.replace(/^(##\s+Status\s*\n)([\s\S]*?)(?=^##\s|(?![\s\S]))/gm, (_match, head: string) => {
    if (!first) return "";
    first = false;
    return `${head}${marker}\n\n`;
  });
}

// The body of the last `## Status` section. A step that rewrites state.md may leave the seeded one above its own.
export function statusSection(state: string) {
  const bodies = [...state.matchAll(/^##\s+Status\s*\n([\s\S]*?)(?=^##\s|(?![\s\S]))/gm)];
  return bodies.at(-1)?.[1] ?? "";
}

// The body of a `## <heading>` section, or "" when it is missing.
export function readSection(state: string, heading: string) {
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`^##\\s+${escaped}\\s*\\n([\\s\\S]*?)(?=^##\\s|(?![\\s\\S]))`, "m").exec(state);
  return match?.[1] ?? "";
}

// The checklist under `## Cycles`: `- [ ] Cycle N — <name>: …` lines, in order.
export function readCycles(state: string): Cycle[] {
  const cycles: Cycle[] = [];
  for (const raw of readSection(state, "Cycles").split("\n")) {
    const item = /^\s*[-*]\s*\[([ xX])\]\s*(.+)$/.exec(raw);
    if (!item) continue;
    const text = item[2].trim();
    const numbered = /^Cycle\s+(\d+)\s*[—–:-]?\s*(.*)$/i.exec(text);
    const rest = numbered ? numbered[2] : text;
    cycles.push({
      number: numbered ? Number(numbered[1]) : cycles.length + 1,
      name: (rest.split(":")[0] ?? rest).trim() || text,
      line: raw.trim(),
      done: item[1] !== " ",
    });
  }
  return cycles;
}

// How Implement starts. Round 1 with cycles open and `subagentCycles` on is one parent that runs every open cycle in
// subagents; anything else (a later round, subagents off, nothing open) is one agent on the next open cycle, if any.
export type ImplementStart = { cycles: Cycle[] } | { cycle: Cycle | undefined };

export function implementStart(state: string, round: number, subagentCycles: boolean): ImplementStart {
  const open = readCycles(state).filter((cycle) => !cycle.done);
  if (round === 1 && subagentCycles && open.length) return { cycles: open };
  return { cycle: open[0] };
}

// What an Implement agent was given, from its story's frontmatter: "all" for a subagents parent, its cycle number, or null.
export function finishedCycles(meta: Record<string, string>): "all" | number | null {
  return meta.cycles === "subagents" ? "all" : meta.cycle ? Number(meta.cycle) : null;
}

export type AfterImplement =
  | { kind: "cycle"; cycle: Cycle }
  | { kind: "review" }
  | { kind: "blocked"; reason: string };

// What follows an Implement agent that wrote implement-done. `finished` is the cycle it was given,
// "all" for a parent that ran every cycle in subagents, or null for a whole-story or fix-findings
// agent. A cycle that was not ticked stops the loop, so a confused agent can't make the plugin start
// the same cycle forever.
export function afterImplement(state: string, finished: number | "all" | null): AfterImplement {
  const cycles = readCycles(state);
  if (finished === "all") {
    const open = cycles.find((cycle) => !cycle.done);
    return open
      ? { kind: "blocked", reason: `Cycle ${open.number} was not ticked in ## Cycles when Implement finished.` }
      : { kind: "review" };
  }
  if (finished !== null) {
    const own = cycles.find((cycle) => cycle.number === finished);
    if (own && !own.done) {
      return { kind: "blocked", reason: `Cycle ${finished} ended without being ticked in ## Cycles.` };
    }
  }
  const next = cycles.find((cycle) => !cycle.done);
  return next ? { kind: "cycle", cycle: next } : { kind: "review" };
}

export type Finding = { severity: "blocking" | "non-blocking"; done: boolean; text: string };

// The checklist under `## Review findings`: `- [ ] blocking: …` and `- [ ] non-blocking: …` lines.
// An untagged checklist line counts as blocking. "follow-up:" lines and prose are not findings.
export function readFindings(state: string): Finding[] {
  const findings: Finding[] = [];
  for (const raw of readSection(state, "Review findings").split("\n")) {
    const item = /^\s*[-*]\s*\[([ xX])\]\s*(.+)$/.exec(raw);
    if (!item) continue;
    const tagged = /^(blocking|non-blocking)\s*:\s*(.*)$/i.exec(item[2].trim());
    findings.push({
      severity: tagged?.[1].toLowerCase() === "non-blocking" ? "non-blocking" : "blocking",
      done: item[1] !== " ",
      text: (tagged ? tagged[2] : item[2]).trim(),
    });
  }
  return findings;
}

export type AfterReview =
  | { kind: "fix" }
  | { kind: "pr"; unfixed: string[] }
  | { kind: "blocked"; reason: string };

// The review round limit: the base from config plus the rounds a human granted the story (`extra_rounds`).
export function reviewLimit(base: number, extra: unknown) {
  const granted = Number(extra);
  return Number.isFinite(granted) && granted > 0 ? base + Math.floor(granted) : base;
}

// The one wording of the round-limit block reason; roundLimitBlock reads it back.
function roundLimitReason(blocking: number, rounds: number) {
  const noun = blocking === 1 ? "finding" : "findings";
  return `Review still has ${blocking} blocking ${noun} after ${rounds} rounds; see ## Review findings in the worktree.`;
}

// Parses afterReview's round-limit reason into its counts; null for any other block reason.
export function roundLimitBlock(reason: string) {
  const found = /^Review still has ([0-9]+) blocking findings? after ([0-9]+) rounds;/.exec(reason);
  return found ? { blocking: Number(found[1]), rounds: Number(found[2]) } : null;
}

// The one wording of the PR conflict block reason; conflictBlock recognises it.
export function conflictReason(pr: number) {
  return `PR #${pr} conflicts with its base: GitHub can't merge it until the branch is updated.`;
}

// True for the PR conflict block reason (conflictReason's wording); false for any other block reason.
export function conflictBlock(reason: string) {
  return /^PR #[0-9]+ conflicts with its base:/.test(reason);
}

// The base branch name a conflict names: any `origin/` prefix removed; `main` when none is known.
export function baseBranch(base: string | null | undefined) {
  return (base || "main").replace(/^origin\//, "") || "main";
}

// The Conflict fixer agent's prompt: bring the base into the story branch, resolve, prove, push.
export function conflictFixerPrompt(branch: string, base: string) {
  return [
    `The PR for branch ${branch} conflicts with ${base}. Resolve the conflicts and push the branch.`,
    "",
    `1. Run: git fetch origin && git merge origin/${base}`,
    "2. Resolve every conflict, keeping the intent of both sides. Do not discard the story's changes.",
    "   Keep both sides' additions and removals: what the base added stays, what the story added stays,",
    "   and an entry either side removed stays removed.",
    "   Example, a `// size-ceiling: N` marker at the top of a big file: if both sides changed the same marker, keep the smaller",
    "   unless the story's file really grew past it. The marker must stay a whole number in the file's first 5 lines.",
    "3. Run the tests with .harness/bin/brief npm test and fix anything the merge broke.",
    "4. Commit the merge.",
    `5. Push ${branch} to origin. Never force-push.`,
  ].join("\n");
}

// The Debrief agent's prompt: write `.harness/debrief/notes.json` from the diff, the plan and the review findings.
export function debriefPrompt(input: { base: string; branch: string; plan: string; findings: string }) {
  return [
    `Write the Debrief notes for branch ${input.branch}. The notes file is the only file you write: .harness/debrief/notes.json.`,
    "Change no other file, and do not commit.",
    "",
    `1. Read the change: git diff ${input.base}...HEAD`,
    "2. Read the plan and the review findings below.",
    "3. Write .harness/debrief/notes.json: the summary, the stops, and Decision, Watch and Note texts, graph box labels and the \"Built\" column.",
    "   Anchor every note to real lines, branches and scenarios in the diff; the renderer checks each field and lists what fails.",
    "4. Every non-blocking review finding that is still unfixed (unticked) becomes a Watch note on its line.",
    "",
    "## Plan",
    input.plan.trim() || "(none)",
    "",
    "## Review findings",
    input.findings.trim() || "(none)",
  ].join("\n");
}

// What follows a Review agent that wrote review-done (or review-failed). The checklist decides, not the
// marker: any unticked finding, blocking or not, goes to a fresh fix agent until `maxRounds`. At the
// limit, open blocking findings block the story and open non-blocking ones go into the PR as unfixed.
// A review-failed with no checklist (a reviewer from before it) still gets a fix round.
export function afterReview(state: string, marker: string, round: number, maxRounds: number): AfterReview {
  const findings = readFindings(state);
  const open = findings.filter((finding) => !finding.done);
  const legacy = marker === MARKERS.reviewFailed && findings.length === 0;
  if (!open.length && !legacy) return { kind: "pr", unfixed: [] };
  if (round < maxRounds) return { kind: "fix" };
  if (legacy) return { kind: "blocked", reason: `Review failed ${round} times; see ## Review findings in the worktree.` };
  const blocking = open.filter((finding) => finding.severity === "blocking").length;
  if (blocking) {
    return { kind: "blocked", reason: roundLimitReason(blocking, round) };
  }
  return { kind: "pr", unfixed: open.map((finding) => finding.text) };
}

// The commit subject a finished step wrote on the line after its marker, cleaned; else `fallback`.
export function commitSubject(state: string, fallback: string) {
  const line = statusSection(state)
    .split("\n")
    .map((text) => text.trim())
    .filter(Boolean)[1];
  return (line && cleanSubject(line)) ?? fallback;
}
