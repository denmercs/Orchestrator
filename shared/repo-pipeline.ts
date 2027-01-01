import { z } from "zod";
import { DEFAULT_FEATURE_MAP } from "./feature-map";
import { DEFAULT_UI_GLOBS } from "./runtime-evidence";
import { PHASE_IDS, REVIEW_MODES, THEN_CHOICES, THEN_VALUES, type Phase, type PipelineConfig, type ReviewMode } from "./pipeline";

// A repo's own Story pipeline: `.orchestrator/pipeline.json` at the repo root, committed with the code.
// It overrides the host's pipeline settings for stories started in that repo. Anything it leaves out
// keeps the host value. Skill sources stay host-wide, so a ref names a source the host has connected.
export const REPO_PIPELINE_FILE = ".orchestrator/pipeline.json";

const VERIFY_SCOPES = ["strict", "warn", "off"] as const;

// The agent CLIs a `hosts.cli` choice may name. shared/ can't import server code, so this repeats
// AGENT_CLI_IDS in server/agent-clis.ts; shared/repo-pipeline.test.ts fails if the two drift.
export const HOST_CLI_IDS = ["claude", "codex", "cursor", "opencode"] as const;

// "claude" or "claude/opus": a CLI id, then an optional model.
const cliChoice = z
  .string()
  .trim()
  .min(1)
  .refine((spec) => (HOST_CLI_IDS as readonly string[]).includes(spec.split("/")[0]), `CLI must be one of ${HOST_CLI_IDS.join(", ")}`);

const skillRef = z.object({ name: z.string(), source: z.string() });

const REPO_PATH_MESSAGE = "must be a path inside the repo (relative, no ..)";
// A relative path that stays inside the repo: no leading /, ~ or drive letter, no .. segment.
function isRepoPath(path: string) {
  return !/^([/\\~]|[A-Za-z]:)/.test(path) && !path.split(/[/\\]/).includes("..");
}

const phaseOverride = z.object({
  label: z.string().optional(),
  runs: skillRef.nullable().optional(),
  extras: z.array(skillRef.extend({ required: z.boolean().optional(), optional: z.boolean().optional() })).optional(),
  then: z.enum(THEN_VALUES).optional(),
  profile: z.string().optional(),
});

export const repoPipelineFile = z.object({
  phases: z.partialRecord(z.enum(PHASE_IDS), phaseOverride).optional(),
  reviewRounds: z.number().int().min(1).max(20).optional(),
  // Fix CI attempts per story PR. 0 turns Fix CI off for this repo; the CI watch then only waits for the merge.
  maxFixes: z.number().int().min(0).max(20).optional(),
  closeOnMerge: z.boolean().optional(),
  // The testing-guidelines skill Implement and Review load (shared/testing-skill.ts). Absent or true uses the
  // plugin's built-in one, a repo-relative path to a Markdown file uses the repo's own, false loads none.
  testingSkill: z.union([z.boolean(), z.string().trim().min(1).refine(isRepoPath, REPO_PATH_MESSAGE)]).optional(),
  // How the loop's Review runs (shared/story-method.ts). Absent or "full" is today's Review. "light" runs only the
  // story's own tests in round 1 (local verification before merge covers lint, type-check, suite and build) and gives
  // rounds 2 and later a short fix check without the peer-review and review-patterns skills.
  reviewMode: z.enum(REVIEW_MODES).optional(),
  // Plan's `## Known mistakes` section and the `held_corrections` record. False turns both off; absent is on.
  knownMistakes: z.boolean().optional(),
  // Merge a story PR once Review has passed and every check on its head is green. Absent or false leaves the
  // merge to you. The initiative loop reads it from the repo's own checkout, so turning it on takes no new story.
  autoMerge: z.boolean().optional(),
  // The `## Expected result` block Implement, Review and Fix get when the story has an `expected`. Absent or true
  // shows it, false leaves it out for this repo.
  expectedResult: z.boolean().optional(),
  // The `## Previous related story` block Plan gets when an earlier story in the initiative shares a file. Absent or
  // true shows it, false leaves it out (and records nothing) for this repo.
  relatedStory: z.boolean().optional(),
  // The phase net-lines line (SC-7): a fully merged phase over it gets one subtract story before acceptance. 0 turns
  // the gate off for this repo. Absent uses SC7_PHASE_LINE.
  subtractLine: z.number().int().min(0).max(1_000_000).optional(),
  // The command that lints this repo, such as `npx biome check`. Promoting a repeated convention correction names it
  // in the story it files, and Verify runs it on the story's changed files when the repo also sets `verify`.
  lint: z.string().trim().min(1).optional(),
  // How this repo proves a story's work (nothing reads it until the verify runner): commands run in order in the
  // story's worktree. `scope` is how a change outside the story's planned files is treated; strict by default.
  // Strict, so a misspelt key is refused rather than ignored.
  verify: z
    .object({
      commands: z.array(z.string().trim().min(1)).min(1).max(20),
      install: z.string().trim().min(1).optional(),
      timeoutMinutes: z.number().int().min(1).max(120).optional(),
      scope: z.enum(VERIFY_SCOPES).optional(),
      githubStatus: z.boolean().optional(),
      // How many Verify runs of this repo may be live at once (per machine). Absent is 1.
      parallel: z.number().int().min(1).max(8).optional(),
    })
    .strict()
    .optional(),
  // High-risk paths (globs, repo-relative) whose changes get a second Review under `profile`, a Paseo agent profile.
  // Nothing reads it until the second Review exists. Strict, like verify.
  secondReview: z
    .object({
      paths: z.array(z.string().trim().min(1).refine(isRepoPath, REPO_PATH_MESSAGE)).min(1).max(50),
      profile: z.string().trim().min(1),
    })
    .strict()
    .optional(),
  // Kit rules (the kit's rules/<name>.mdc) the story agents in this repo get, by bare name. The regex is the trust
  // boundary: it rules out paths and `..`, so a name can only ever pick a file inside the kit's rules folder.
  rules: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "must be a bare rule name like frontend-engineering")).max(20).optional(),
  // quickpress-rea factory only: consecutive Test-seat failures on the same git HEAD before `run: off` (see mission.md).
  factoryQaFailCap: z.number().int().min(1).max(20).optional(),
  // quickpress-rea factory only: when true, also apply the REA evidence pack gate in this repo.
  // The gate already applies to the quickpress-rea mission by id; this flag is optional.
  factoryReaGate: z.boolean().optional(),
  // Which changed paths make a story a UI story (shared/runtime-evidence.ts). A non-empty glob list replaces the
  // default list, false turns the runtime-evidence check off, true or absent keeps the default.
  uiGlobs: z.union([z.boolean(), z.array(z.string().min(1)).min(1)]).optional(),
  // Repo-relative path of the feature map (shared/feature-map.ts). Absent keeps the default.
  featureMap: z.string().trim().min(1).refine(isRepoPath, REPO_PATH_MESSAGE).optional(),
  // Where an already-running app can be reached; counts as a way to start the app for run-the-app.
  appUrl: z.string().trim().min(1).optional(),
  // Which agent CLI the headless runner uses for deep and fast work on a host without Paseo. Paseo ignores it.
  hosts: z.object({ cli: z.object({ deep: cliChoice.optional(), fast: cliChoice.optional() }).strict().optional() }).strict().optional(),
});
export type RepoPipeline = z.infer<typeof repoPipelineFile>;

// A repo-only setting, like testingSkill: the host has no review mode, so a repo that sets none runs the full one.
export function reviewModeOf(override: RepoPipeline | null): ReviewMode {
  return override?.reviewMode ?? "full";
}

// A repo-only setting: Plan shows known mistakes unless the repo sets `"knownMistakes": false`.
export function knownMistakesOf(override: RepoPipeline | null): boolean {
  return override?.knownMistakes ?? true;
}

// A repo-only setting: a repo that lists no rules gets none copied in, and keeps whatever the host links globally.
export function rulesOf(override: RepoPipeline | null): string[] {
  return override?.rules ?? [];
}

// A repo-only setting: the host never merges for you, so a repo that sets none waits for your merge.
export function autoMergeOf(override: RepoPipeline | null): boolean {
  return override?.autoMerge ?? false;
}

// A repo-only setting: the Expected result block is on unless the repo turned it off.
export function expectedResultOf(override: RepoPipeline | null): boolean {
  return override?.expectedResult ?? true;
}

// A repo-only setting: the related story block is on unless the repo turned it off.
export function relatedStoryOf(override: RepoPipeline | null): boolean {
  return override?.relatedStory ?? true;
}

// The default phase net-lines line (SC-7), shared by the gate and the repo setting.
export const SC7_PHASE_LINE = 5_000;

// A repo-only setting: the phase net-lines line, SC7_PHASE_LINE when the repo sets none. 0 means the gate is off.
export function subtractLineOf(override: RepoPipeline | null): number {
  return override?.subtractLine ?? SC7_PHASE_LINE;
}

// A repo-only setting: the lint command, or null when the repo has none.
export function lintOf(override: RepoPipeline | null): string | null {
  return override?.lint ?? null;
}

// A repo-only setting: the verify block with defaults filled in (20 minutes, strict scope, no GitHub status), or null
// when the repo has none, which callers treat as "not verified: no verify commands".
export type RepoVerify = {
  commands: string[];
  install?: string;
  lint?: string;
  timeoutMinutes: number;
  scope: (typeof VERIFY_SCOPES)[number];
  githubStatus: boolean;
  parallel: number;
};
export function verifyOf(override: RepoPipeline | null): RepoVerify | null {
  const verify = override?.verify;
  if (!verify) return null;
  return {
    ...verify,
    ...(override.lint ? { lint: override.lint } : {}),
    timeoutMinutes: verify.timeoutMinutes ?? 20,
    scope: verify.scope ?? "strict",
    githubStatus: verify.githubStatus ?? false,
    parallel: verify.parallel ?? 1,
  };
}

// A repo-only setting: the second Review block, or null when the repo has none.
export type RepoSecondReview = { paths: string[]; profile: string };
export function secondReviewOf(override: RepoPipeline | null): RepoSecondReview | null {
  return override?.secondReview ?? null;
}

// A repo-only setting: the UI globs, or false when the repo turned the check off.
export function uiGlobsOf(override: RepoPipeline | null): string[] | false {
  const value = override?.uiGlobs;
  if (value === false) return false;
  return Array.isArray(value) ? value : DEFAULT_UI_GLOBS;
}

// A repo-only setting: where the repo keeps its feature map.
export function featureMapOf(override: RepoPipeline | null): string {
  return override?.featureMap ?? DEFAULT_FEATURE_MAP;
}

// Parsed file text, or the reason it can't be used. Empty text is no override.
export function parseRepoPipeline(text: string): { override: RepoPipeline | null; error: string | null } {
  if (text.trim() === "") return { override: null, error: null };
  try {
    const parsed = repoPipelineFile.safeParse(JSON.parse(text));
    if (parsed.success) return { override: parsed.data, error: null };
    return { override: null, error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
  } catch (error) {
    return { override: null, error: error instanceof Error ? error.message : String(error) };
  }
}

// `then` must be a handoff the phase allows (Done only ever merges); a bad one keeps the host's.
export function applyRepoPipeline(config: PipelineConfig, override: RepoPipeline | null): PipelineConfig {
  if (!override) return config;
  const phases: Phase[] = config.phases.map((phase) => {
    const change = override.phases?.[phase.id];
    if (!change) return phase;
    return {
      ...phase,
      label: change.label ?? phase.label,
      runs: change.runs === undefined ? phase.runs : change.runs,
      extras: change.extras ?? phase.extras,
      profile: change.profile ?? phase.profile,
      then: change.then && THEN_CHOICES[phase.id].includes(change.then) ? change.then : phase.then,
    };
  });
  return {
    ...config,
    phases,
    reviewRounds: override.reviewRounds ?? config.reviewRounds,
    maxFixes: override.maxFixes ?? config.maxFixes,
    closeOnMerge: override.closeOnMerge ?? config.closeOnMerge,
  };
}
