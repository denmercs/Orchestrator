import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, } from "node:path";
import type { PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import { loopTurnEnded } from "../server/loop-host-paseo";
import type { LoopHost } from "../shared/loop-host";
import { fakeLoopHost, type FakeAgent } from "./fake-loop-host";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_PHASES, type SkillSource } from "../shared/pipeline";
import type { TelemetryRow } from "../server/context-telemetry";
import { frontmatter, writeFrontmatter } from "../server/harness-layout";
import { sourceId } from "../server/skill-sources";
import { activityFile, readActivity } from "../server/activity-log";
import { nodeStub } from "./platform.mjs";

// A home folder of this run's own: the loop's registry and the fake gh live here.
export const home = mkdtempSync(join(tmpdir(), "loop-home-"));
process.env.HOME = home;
// gh answers `pr view` with whatever ghPr() last set, and fails when nothing is set.
export const ghReply = join(home, "gh-reply.json");
// Every call's arguments are appended to ghCalls, so a test can see that `pr merge` was never run.
export const ghCalls = join(home, "gh-calls.txt");
export const ghAfterMerge = join(home, "gh-after-merge.json");
// A merge that works: the view after it answers with ghOnMerge.
export const ghOnMerge = join(home, "gh-on-merge.json");
process.env.GH_BIN = nodeStub(
  home,
  "gh.mjs",
  `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(ghCalls)}, process.argv.slice(2).join(" ") + "\\n");
// A merge that fails because the PR merged meanwhile: the next view answers with ghAfterMerge.
if (process.argv.includes("merge") && fs.existsSync(${JSON.stringify(ghAfterMerge)})) {
  fs.renameSync(${JSON.stringify(ghAfterMerge)}, ${JSON.stringify(ghReply)});
  process.stderr.write("Pull request is already merged");
  process.exit(1);
}
if (process.argv.includes("merge") && fs.existsSync(${JSON.stringify(ghOnMerge)})) {
  fs.renameSync(${JSON.stringify(ghOnMerge)}, ${JSON.stringify(ghReply)});
  process.exit(0);
}
if (!fs.existsSync(${JSON.stringify(ghReply)})) process.exit(1);
process.stdout.write(fs.readFileSync(${JSON.stringify(ghReply)}));
`,
);
export const ghPr = (state: string | null, statusCheckRollup: unknown[] = [], mergedAt?: string, headRefOid = "abc", mergeable = "MERGEABLE", mergeCommit?: string) => {
  if (state) writeFileSync(ghReply, JSON.stringify({ number: 45, url: "https://pr/45", state, headRefOid, statusCheckRollup, mergedAt, mergeable, mergeCommit: mergeCommit ? { oid: mergeCommit } : null }), "utf8");
  else rmSync(ghReply, { force: true });
};
export const failedCheck = {
  __typename: "CheckRun",
  name: "test",
  workflowName: "CI",
  status: "COMPLETED",
  conclusion: "FAILURE",
  detailsUrl: "https://gh/actions/runs/9/job/1",
  completedAt: "2026-10-08T12:00:00Z",
};
export const { createInitiativeLoop: createLoop, initiativeLoopsFile, RESUME_LINE, RESTART_LINE, phaseHeld } = await import("../server/initiative-loop");
// Every loop in this file reads and writes this run's registry, never the real home folder's (on Windows,
// HOME doesn't move homedir()).
export const registry = initiativeLoopsFile(home);
export const createInitiativeLoop = (...args: Parameters<typeof createLoop>) => {
  const withRegistry: Parameters<typeof createLoop> = [...args];
  withRegistry[9] ??= registry;
  return createLoop(...withRegistry);
};

export type Agent = FakeAgent;

// A repo with one initiative (loop on), one phase and one story mid-Implement in a worktree.
export function fixture(agent = "a1", packageName = "@denmercs/orchestrator") {
  const root = mkdtempSync(join(tmpdir(), "loop-repo-"));
  const worktree = join(root, "wt");
  const init = join(root, ".harness", "initiatives", "demo");
  const phase = join(init, "phases", "1-meter");
  mkdirSync(join(phase, "stories"), { recursive: true });
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  // The loop commits each finished step in the worktree, so it has to be a repo.
  execFileSync("git", ["init", "-q"], { cwd: worktree });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: packageName }));
  writeFileSync(join(init, "initiative.md"), "---\nloop: on\n---\n# Initiative: Demo\n", "utf8");
  writeFileSync(join(phase, "phase.md"), "---\nphase: 1\ntitle: Meter\n---\n", "utf8");
  const story = join(phase, "stories", "01-story.md");
  writeFileSync(
    story,
    `---\nid: S1\ntitle: Demo story\nstatus: implementing\nstep: implement\nround: 1\nbranch: feature/s1\nbase: origin/main\nworkspace: ws1\nworktree: ${worktree}\nagent: ${agent}\n---\n\n## Goal\n\nShip it.\n`,
    "utf8",
  );
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nimplement-running\n", "utf8");
  mkdirSync(dirname(registry), { recursive: true });
  writeFileSync(registry, JSON.stringify([root]), "utf8");
  const labels = {
    kind: "initiative-loop",
    "loop-repo": root,
    "loop-initiative": "demo",
    "loop-phase": "1-meter",
    "loop-story": "S1",
    "loop-step": "implement",
    "loop-round": "1",
  };
  return { root, worktree, story, labels };
}

// A fake LoopHost: `api` is an alias of `host` so tests can pass either name into the loop.
export function fakePaseo(live: Agent[], usage?: { providers: unknown[] | null }) {
  const bag = fakeLoopHost(live, usage);
  const host: LoopHost = {
    ...bag.host,
    refreshSession: async (id) => {
      const found = await bag.host.refreshSession(id);
      return found ? { ...found, status: found.status ?? "idle" } : found;
    },
  };
  return { host, api: host, created: bag.created, sent: bag.sent, archived: bag.archived, live: bag.live };
}

export const noExtras = async () => ({ phases: DEFAULT_PHASES, sources: [] });
export const loop = () =>
  createInitiativeLoop(async () => DEFAULT_LOOP_CONFIG, async () => FALLBACK_AGENT_CONFIG, noExtras);
export const storyMeta = (file: string) => frontmatter(readFileSync(file, "utf8"));

// A folder source holding skills/tdd/SKILL.md.
export function tddSource(): SkillSource {
  const location = join(realpathSync(mkdtempSync(join(tmpdir(), "loop-source-"))), "source");
  mkdirSync(join(location, "skills", "tdd"), { recursive: true });
  writeFileSync(join(location, "skills", "tdd", "SKILL.md"), "---\nname: tdd\ndescription: Red, green.\n---\n# TDD\n", "utf8");
  return { id: sourceId(location), label: "source", location, kind: "personal", enabled: true, pin: null };
}

// Fakes the turn end of the story's plan agent a1, with Implement cycle 1 next.
export function planDone() {
  const fx = fixture("a1");
  writeFrontmatter(fx.story, { status: "planning", step: "plan" });
  const { api, created, sent } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": "plan" } }]);
  writeFileSync(
    join(fx.worktree, ".harness", "state.md"),
    "# S1 — Demo story\n\n## Status\nplan-done\n\n## Plan\nChange `server/meter.ts`.\n\n**Files:**\n- `server/meter.ts`\n\n## Cycles\n- [ ] Cycle 1 — Reads: test → change\n",
    "utf8",
  );
  const turnEnded = (id: string) =>
    ({ agentId: id, outcome: { kind: "completed" } }) as unknown as Parameters<ReturnType<typeof loop>["onTurnEnded"]>[1];
  return { ...fx, api, created, sent, turnEnded };
}

type TurnEnded = Parameters<ReturnType<typeof loop>["onTurnEnded"]>[1];
// Takes the outcome as Paseo words it (`error: { message }`) and hands the loop its own event.
export const ended = (id: string, outcome: Record<string, unknown>, timeline: unknown[] = []): TurnEnded =>
  loopTurnEnded({ agent: { id } as PluginHookAgent, outcome: outcome as unknown as PluginTurnOutcome, timeline });

export const limitMessage = (resets: Date) => `Claude AI usage limit reached|${Math.floor(resets.getTime() / 1000)}`;

// Live plan usage from the daemon: Claude's five-hour window at `usedPct`, resetting in an hour.
export const claudeAt = (usedPct: number, resetsAt = new Date(Date.now() + 3_600_000)) => [
  { providerId: "claude", status: "available", planLabel: "Max", windows: [{ id: "five_hour", label: "5h", usedPct, resetsAt: resetsAt.toISOString() }] },
];
export const cursorAt = (usedPct: number, resetsAt = new Date(Date.now() + 3_600_000)) => [
  { providerId: "cursor", status: "available", planLabel: "Pro", windows: [{ id: "five_hour", label: "5h", usedPct, resetsAt: resetsAt.toISOString() }] },
];

export const stuckLoop = () =>
  createInitiativeLoop(async () => ({ ...DEFAULT_LOOP_CONFIG, stuckTurns: 3 }), async () => FALLBACK_AGENT_CONFIG, noExtras);
export const readCall = { type: "tool_call", status: "completed", detail: { type: "read", filePath: "a.ts", content: "abc" } };

// A repo with a todo story and the loop on; Start creates its workspace through a fake Paseo that
// records the branch it was asked for.
export async function startNewStory(
  options: {
    branch?: string;
    existing?: string[];
    frontmatter?: string;
    pipeline?: Parameters<typeof createInitiativeLoop>[2];
    usage?: unknown[];
    agentConfig?: Parameters<typeof createInitiativeLoop>[1];
    // Agent profiles `paseo.config.get` returns, so a phase profile id can resolve to a provider.
    profiles?: { id: string; name: string; provider: string; model?: string | null }[];
    // Written to `.orchestrator/pipeline.json` and copied into the new worktree, as a committed file would be.
    repoPipeline?: unknown;
  packageName?: string;
  } = {},
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "loop-start-")));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("commit", "-q", "--allow-empty", "-m", "init");
  if (options.packageName) writeFileSync(join(root, "package.json"), JSON.stringify({ name: options.packageName }));
  for (const name of options.existing ?? []) git("branch", name);
  const init = join(root, ".harness", "initiatives", "demo");
  const phase = join(init, "phases", "1-meter");
  mkdirSync(join(phase, "stories"), { recursive: true });
  writeFileSync(join(init, "initiative.md"), "---\nloop: on\n---\n# Initiative: Demo\n", "utf8");
  writeFileSync(join(phase, "phase.md"), "---\nphase: 1\ntitle: Meter\n---\n", "utf8");
  const story = join(phase, "stories", "01-story.md");
  const saved = options.branch ? `branch: ${options.branch}\n` : "";
  const extra = options.frontmatter ?? "";
  writeFileSync(story, `---\nid: S1\ntitle: Add search\nstatus: todo\n${saved}${extra}---\n\n## Goal\n\nShip it.\n`, "utf8");
  if (options.repoPipeline !== undefined) {
    mkdirSync(join(root, ".orchestrator"), { recursive: true });
    writeFileSync(join(root, ".orchestrator", "pipeline.json"), JSON.stringify(options.repoPipeline), "utf8");
  }
  const fake = fakePaseo([], options.usage ? { providers: options.usage } : undefined);
  const requested: string[] = [];
  const api = fake.api;
  api.listProjects = async () => [];
  api.createStoryWorkspace = async (input) => {
    requested.push(input.branchName);
    const directory = join(root, "wt");
    mkdirSync(directory, { recursive: true });
    // A real worktree checks out the repo's pipeline file; the fake has to copy it.
    const pipelineFile = join(root, ".orchestrator", "pipeline.json");
    if (existsSync(pipelineFile)) {
      mkdirSync(join(directory, ".orchestrator"), { recursive: true });
      writeFileSync(join(directory, ".orchestrator", "pipeline.json"), readFileSync(pipelineFile));
    }
    const pkg = join(root, "package.json");
    if (existsSync(pkg)) writeFileSync(join(directory, "package.json"), readFileSync(pkg));
    return { id: "ws-new", directory };
  };
  if (options.profiles) {
    api.readRunnerProfiles = async () =>
      ({ daemon: { agentProfiles: options.profiles } }) as unknown as Awaited<ReturnType<LoopHost["readRunnerProfiles"]>>;
  }
  const initiative = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    options.agentConfig ?? (async () => FALLBACK_AGENT_CONFIG),
    options.pipeline ?? noExtras,
    async () => "dm",
  );
  const result = await initiative.start(fake.api, { repo: root, initiative: "demo" });
  assert.equal(result.error, null);
  return { requested, meta: storyMeta(story), created: fake.created, reason: result.reason, story };
}

export const grokProfile = { id: "grok", name: "Grok", provider: "cursor", model: "grok-4.7" };
export const completed = { agentId: "a1", outcome: { kind: "completed" } } as unknown as Parameters<ReturnType<typeof loop>["onTurnEnded"]>[1];

// The cost cap: a fake readCost, and the ending agent's live cost from lastUsage.
export function capped(
  live: number,
  cap: number,
  outcome: "completed" | "failed" | "canceled" = "completed",
  marker = "implement-done",
  onCostCap?: (agentId: string) => void,
) {
  const fx = fixture("a1");
  const { api, created } = fakePaseo([{ id: "a1", labels: fx.labels, lastUsage: { totalCostUsd: live } }]);
  writeFileSync(join(fx.worktree, ".harness", "state.md"), `# S1 — Demo story\n\n## Status\n${marker}\n`, "utf8");
  const rows = [
    { at: "2026-10-01T10:00:00.000Z", agentId: "p0", step: "plan", event: "turn", initiative: "demo", story: "S1", costUsd: 1 },
  ] as unknown as TelemetryRow[];
  const initiative = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    noExtras,
    async () => null,
    { cap: async () => cap, rows: async () => rows },
    onCostCap,
  );
  const event = { agentId: "a1", outcome: outcome === "failed" ? { kind: "failed", error: { message: "boom" } } : { kind: outcome } };
  const end = () => initiative.onTurnEnded(api, event as unknown as Parameters<typeof initiative.onTurnEnded>[1]);
  return { ...fx, api, created, end };
}

// Continue and Leave stopped on a cost-cap block.
export function capBlocked(kind: string, extra: Record<string, unknown> = {}, spent = 0) {
  const fx = fixture("a1");
  const marker = "implement-done";
  const state = join(fx.worktree, ".harness", "state.md");
  writeFileSync(state, `# S1 — Demo story\n\n## Status\n${marker}\n`, "utf8");
  writeFrontmatter(fx.story, {
    status: "blocked",
    blocked_from: "implementing",
    block_kind: kind,
    blocked_reason: "cost cap ($5.12 of $5)",
    ...extra,
  });
  const rows = (
    spent ? [{ at: "2026-10-01T10:00:00.000Z", agentId: "p0", step: "plan", event: "turn", initiative: "demo", story: "S1", costUsd: spent }] : []
  ) as unknown as TelemetryRow[];
  const initiative = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    noExtras,
    async () => null,
    { cap: async () => 5, rows: async () => rows },
  );
  return { ...fx, state, initiative, ref: { repo: fx.root, initiative: "demo", storyId: "S1" } };
}

// A finished Implement step in a worktree repo with a file to commit; `state` is the whole state.md.
export function implementEnded(state: string, frontmatter: Record<string, string | number | null>, labels: Record<string, string>) {
  const fx = fixture("a1");
  writeFrontmatter(fx.story, frontmatter);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: fx.worktree, encoding: "utf8" }).trim();
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(fx.worktree, "meter.ts"), "export const meter = 1;\n", "utf8");
  writeFileSync(join(fx.worktree, ".harness", "state.md"), state, "utf8");
  const { api, created } = fakePaseo([{ id: "a1", labels: { ...fx.labels, ...labels } }]);
  return { ...fx, api, created, git, end: (initiative = loop()) => initiative.onTurnEnded(api, completed) };
}

// A story at review-done whose feature branch has one unpushed change over origin/main.
export function reviewPassed() {
  const fx = fixture("a1");
  writeFrontmatter(fx.story, { status: "reviewing", step: "review" });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: fx.worktree, encoding: "utf8" }).trim();
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  const origin = join(fx.root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", origin]);
  git("remote", "add", "origin", origin);
  git("checkout", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "start");
  git("push", "-q", "-u", "origin", "main");
  git("checkout", "-q", "-b", "feature/s1");
  writeFileSync(join(fx.worktree, "meter.ts"), "export const meter = 1;\n", "utf8");
  writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nreview-done\n", "utf8");
  const { api } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": "review" } }]);
  return { ...fx, api, git };
}

// A loop whose factory adopts the given story files (as namedStories would give them).
export const adoptingLoop = (...stories: string[]) =>
  createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    noExtras,
    async () => null,
    { cap: async () => 5, rows: () => [] },
    undefined,
    async () => new Set(stories.map((file) => realpathSync(file))),
  );

export const passedCheck = { ...failedCheck, conclusion: "SUCCESS" };

// A story blocked at the review round limit: Review has run `round` rounds and a blocking finding is open.
export function roundBlocked(extra: Record<string, unknown> = {}, reason?: string) {
  const fx = fixture("a1");
  writeFileSync(
    join(fx.worktree, ".harness", "state.md"),
    "# S1 — Demo story\n\n## Status\nreview-done\n\n## Review findings\n- [ ] blocking: handle the empty list\n- [x] blocking: fixed one\n- [ ] non-blocking: rename a helper\n",
    "utf8",
  );
  writeFrontmatter(fx.story, {
    status: "blocked",
    block_kind: "step",
    step: "review",
    round: 3,
    blocked_reason:
      reason ?? `Review still has 1 blocking finding after ${DEFAULT_LOOP_CONFIG.reviewRounds} rounds; see ## Review findings in the worktree.`,
    ...extra,
  });
  const initiative = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    noExtras,
    async () => null,
    { cap: async () => 5, rows: async () => [] },
  );
  return { ...fx, initiative, ref: { repo: fx.root, initiative: "demo", storyId: "S1" } };
}

// A pr-open story at PR #45 with a loop that has a host, for the button merge.
export function prOpen(extra: Record<string, unknown> = {}) {
  const fx = fixture("a1");
  writeFrontmatter(fx.story, { status: "pr-open", step: "pr", agent: null, pr: 45, ci: "green", ...extra });
  const initiative = loop();
  initiative.rememberHost(fakePaseo([{ id: "a1", labels: fx.labels }]).api);
  rmSync(ghCalls, { force: true });
  return { ...fx, initiative, ref: { repo: fx.root, initiative: "demo", storyId: "S1" } };
}

// What the loop wrote to the story's initiative: the plain-words lines, oldest first.
export const loopLines = (story: string) =>
  readActivity([activityFile(dirname(dirname(dirname(dirname(story)))))], { who: "loop" })
    .reverse()
    .map((entry) => entry.text);
