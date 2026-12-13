import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { defaultTree, type LoopTree, type TreePhase } from "../shared/loop-tree";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { fakeLoopHost } from "../test-support/fake-loop-host";
import { nodeStub } from "../test-support/platform.mjs";
import { frontmatter, writeFrontmatter } from "./harness-layout";
import { writeStoryTree } from "./story-tree";

// A home folder of this run's own, so the loop's registry never touches the real one.
const home = mkdtempSync(join(tmpdir(), "loop-tree-home-"));
process.env.HOME = home;
// gh answers `pr view` with whatever ghReply holds (failing PR checks for the watchPr tests), and fails when it is absent.
const ghReply = join(home, "gh-reply.json");
process.env.GH_BIN = nodeStub(home, "gh.mjs", `import fs from "node:fs";
if (!fs.existsSync(${JSON.stringify(ghReply)})) process.exit(1);
process.stdout.write(fs.readFileSync(${JSON.stringify(ghReply)}));
`);
const failingPr = (headRefOid: string) => {
  const check = { __typename: "CheckRun", name: "test", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://gh/actions/runs/9/job/1", completedAt: "2026-10-08T12:00:00Z" };
  writeFileSync(ghReply, JSON.stringify({ number: 45, url: "https://pr/45", state: "OPEN", headRefOid, statusCheckRollup: [check], mergeable: "MERGEABLE" }), "utf8");
};
const { createInitiativeLoop, initiativeLoopsFile } = await import("./initiative-loop");

const pipeline = async () => ({ phases: DEFAULT_PHASES, sources: [] });
const builtIn = (): LoopTree => defaultTree({ phases: DEFAULT_PHASES } as Parameters<typeof defaultTree>[0]);

// A repo with one todo story; starting the loop creates its worktree at <repo>/wt and runs its first step.
async function startFixture(track: "story" | "diagnose", readTree?: (repo: string) => LoopTree | null | undefined) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "loop-tree-")));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("commit", "-q", "--allow-empty", "-m", "init");
  const init = join(root, ".harness", "initiatives", "demo");
  const phase = join(init, "phases", "1-meter");
  mkdirSync(join(phase, "stories"), { recursive: true });
  writeFileSync(join(init, "initiative.md"), "---\nloop: on\n---\n# Initiative: Demo\n", "utf8");
  writeFileSync(join(phase, "phase.md"), "---\nphase: 1\ntitle: Meter\n---\n", "utf8");
  const story = join(phase, "stories", "01-story.md");
  const trackLine = track === "diagnose" ? "track: diagnose\n" : "";
  writeFileSync(story, `---\nid: S1\ntitle: Add search\nstatus: todo\n${trackLine}---\n\n## Goal\n\nShip it.\n`, "utf8");
  const fake = fakeLoopHost([]);
  fake.host.listProjects = async () => [];
  fake.host.createStoryWorkspace = async () => {
    const directory = join(root, "wt");
    mkdirSync(directory, { recursive: true });
    return { id: "ws-new", directory };
  };
  const registry = initiativeLoopsFile(home);
  const loop = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    pipeline,
    async () => "dm",
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    registry,
    undefined,
    readTree,
  );
  const result = await loop.start(fake.host, { repo: root, initiative: "demo" });
  assert.equal(result.error, null);
  return {
    snapshot: join(root, "wt", ".harness", "loop-tree.json"),
    step: frontmatter(readFileSync(story, "utf8")).step,
    meta: frontmatter(readFileSync(story, "utf8")),
    loop,
    fake,
    story,
    labels: fake.created[0]?.labels ?? {},
    prompt: fake.created[0]?.prompt ?? "",
  };
}

test("a repo with a saved tree gets it written into the worktree when the story starts", async () => {
  // Arrange: a saved tree whose story track starts at diagnose, so the start phase is not the default one.
  const saved: LoopTree = { ...builtIn(), start: { story: "diagnose", bug: "plan" } };

  // Act
  const run = await startFixture("story", () => saved);

  // Assert: the snapshot is the saved tree, and the story began on its start.story phase.
  assert.deepEqual(JSON.parse(readFileSync(run.snapshot, "utf8")), saved);
  assert.equal(run.step, "diagnose");
  assert.equal(run.labels["loop-step"], "diagnose");
});

test("a diagnose-track story starts on the saved tree's start.bug phase", async () => {
  const saved: LoopTree = { ...builtIn(), start: { story: "diagnose", bug: "plan" } };

  const run = await startFixture("diagnose", () => saved);

  assert.deepEqual(JSON.parse(readFileSync(run.snapshot, "utf8")), saved);
  assert.equal(run.step, "plan");
});

test("with no saved tree no snapshot is written and the story starts on plan or diagnose as before", async () => {
  const none = await startFixture("story");
  const nothing = await startFixture("diagnose", () => null);

  assert.equal(existsSync(none.snapshot), false);
  assert.equal(none.step, "plan");
  assert.equal(existsSync(nothing.snapshot), false);
  assert.equal(nothing.step, "diagnose");
});

test("a custom phase id of kind implement starts as the implement step under its own id, extras and label", async () => {
  // Arrange: the built-in tree with its implement phase renamed to `build`, carrying an extra of its own.
  const base = builtIn();
  const extras = [{ name: "build-craft", source: "repo" }];
  const saved: LoopTree = {
    start: { story: "build", bug: "diagnose" },
    phases: base.phases.map((p) => {
      const to = (id: string | null) => (id === "implement" ? "build" : id);
      const moved = { ...p, onPass: to(p.onPass), onFail: to(p.onFail) };
      return p.id === "implement" ? { ...moved, id: "build", label: "Build", extras } : moved;
    }),
  };

  // Act
  const run = await startFixture("story", () => saved);

  // Assert: telemetry carries the phase id and its kind; behaviour (implement prompt, marker) is the kind's step.
  assert.equal(run.step, "build");
  assert.equal(run.labels["loop-step"], "build");
  assert.equal(run.labels["loop-kind"], "implement");
  assert.match(run.prompt, /implement-done/);
  assert.match(run.prompt, /build-craft/);
});

test("the default tree starts with the step id as loop-step and no loop-kind label", async () => {
  const run = await startFixture("story");

  assert.equal(run.labels["loop-step"], "plan");
  assert.equal(run.labels["loop-kind"], undefined);
});

// A story mid-run in a worktree whose snapshot is `tree`, with its agent's turn just ended and `state` on disk.
// `tree` null leaves the worktree without a snapshot (a story started before snapshots existed).
async function walkSetup(tree: LoopTree | null, meta: Record<string, string>, state: string, readTree?: (repo: string) => LoopTree | null | undefined, kind?: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "loop-walk-")));
  const worktree = join(root, "wt");
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const origin = join(root, "origin.git");
  git(root, "init", "-q", "--bare", origin);
  git(worktree, "init", "-q", "-b", "main");
  git(worktree, "config", "user.email", "test@example.com");
  git(worktree, "config", "user.name", "Test");
  git(worktree, "commit", "-q", "--allow-empty", "-m", "start");
  git(worktree, "remote", "add", "origin", origin);
  git(worktree, "push", "-q", "-u", "origin", "main");
  git(worktree, "checkout", "-q", "-b", "feature/s1");
  const init = join(root, ".harness", "initiatives", "demo");
  const phase = join(init, "phases", "1-meter");
  mkdirSync(join(phase, "stories"), { recursive: true });
  writeFileSync(join(init, "initiative.md"), "---\nloop: on\n---\n# Initiative: Demo\n", "utf8");
  writeFileSync(join(phase, "phase.md"), "---\nphase: 1\ntitle: Meter\n---\n", "utf8");
  const story = join(phase, "stories", "01-story.md");
  const fields = { id: "S1", title: "Demo story", branch: "feature/s1", base: "origin/main", workspace: "ws1", worktree, agent: "a1", round: "1", ...meta };
  const head = Object.entries(fields).map(([key, value]) => `${key}: ${value}`).join("\n");
  writeFileSync(story, `---\n${head}\n---\n\n## Goal\n\nShip it.\n`, "utf8");
  writeFileSync(join(worktree, ".harness", "state.md"), state, "utf8");
  if (tree) writeStoryTree(worktree, tree);
  const registry = initiativeLoopsFile(home);
  mkdirSync(dirname(registry), { recursive: true });
  writeFileSync(registry, JSON.stringify([root]), "utf8");
  const labels = { kind: "initiative-loop", "loop-repo": root, "loop-initiative": "demo", "loop-phase": "1-meter", "loop-story": "S1", "loop-step": meta.step, ...(kind ? { "loop-kind": kind } : {}), "loop-round": fields.round };
  const fake = fakeLoopHost([{ id: "a1", labels }]);
  fake.host.refreshSession = async (id) => (id === "a1" ? { id, labels, status: "idle" } : null);
  const loop = createInitiativeLoop(async () => DEFAULT_LOOP_CONFIG, async () => FALLBACK_AGENT_CONFIG, pipeline, async () => "dm", undefined, undefined, undefined, undefined, undefined, registry, undefined, readTree);
  const result = () => ({ meta: frontmatter(readFileSync(story, "utf8")), started: fake.created.map((c) => [c.labels["loop-step"], c.labels["loop-kind"], c.labels["loop-round"]]) });
  return { loop, fake, worktree, result, story, labels, root };
}

async function walkFixture(tree: LoopTree | null, meta: Record<string, string>, state: string, readTree?: (repo: string) => LoopTree | null | undefined) {
  const { loop, fake, result } = await walkSetup(tree, meta, state, readTree);
  await loop.onTurnEnded(fake.host, { agentId: "a1", outcome: { kind: "completed" } } as Parameters<typeof loop.onTurnEnded>[1]);
  return result();
}

// The built-in tree with its phases renamed: plan -> scope, implement -> build, review -> check, pr -> ship, fix -> repair.
const NAMES: Record<string, string> = { plan: "scope", implement: "build", review: "check", pr: "ship", fix: "repair" };
const renamed = (change: (phase: TreePhase) => TreePhase = (phase) => phase): LoopTree => {
  const to = (id: string | null) => (id ? (NAMES[id] ?? id) : id);
  return {
    start: { story: "scope", bug: "diagnose" },
    phases: builtIn().phases.map((p) => change({ ...p, id: to(p.id) as string, onPass: to(p.onPass), onFail: to(p.onFail) })),
  };
};

test("a saved tree moves on the markers through its own edges: scope, build, check, ship", async () => {
  const tree = renamed();
  const cycles = "\n## Cycles\n- [ ] Cycle 1 — Reads: test → change\n";

  // Plan done starts the phase scope's onPass (build), as the implement step.
  const planned = await walkFixture(tree, { status: "planning", step: "scope" }, `# S1\n\n## Status\nplan-done\n\n## Plan\nChange \`server/meter.ts\`.\n\n**Files:**\n- \`server/meter.ts\`\n\n${cycles}`);
  assert.deepEqual(planned.started, [["build", "implement", "1"]]);
  assert.equal(planned.meta.step, "build");

  // Implement done starts check (the review step).
  const built = await walkFixture(tree, { status: "implementing", step: "build" }, "# S1\n\n## Status\nimplement-done\n");
  assert.deepEqual(built.started, [["check", "review", "1"]]);

  // A clean review hands to ship, an open-pr phase; nothing is ahead of main, so the story ends as no change.
  const reviewed = await walkFixture(tree, { status: "reviewing", step: "check" }, "# S1\n\n## Status\nreview-done\n");
  assert.equal(reviewed.meta.status, "merged");
  assert.equal(reviewed.meta.step, "ship");
  assert.deepEqual(reviewed.started, []);
});

test("a failed review takes check's onFail with round + 1, and its retries replace the repo's round limit", async () => {
  const findings = "# S1\n\n## Status\nreview-failed\n\n## Review findings\n* server/x.ts:12 — wrong — fix it\n";
  const limit = DEFAULT_LOOP_CONFIG.reviewRounds;
  const at = (round: number) => ({ status: "reviewing", step: "check", round: String(round) });

  // Under the phase's own limit: back to build at the next round, though the repo's limit is spent.
  const more = renamed((p) => (p.id === "check" ? { ...p, retries: limit + 1 } : p));
  const again = await walkFixture(more, at(limit), findings);
  assert.deepEqual(again.started, [["build", "implement", String(limit + 1)]]);

  // A tighter limit blocks at round 1, though the repo's limit would allow a fix round.
  const tight = renamed((p) => (p.id === "check" ? { ...p, retries: 1 } : p));
  const stopped = await walkFixture(tight, at(1), findings);
  assert.deepEqual([stopped.meta.status, stopped.meta.block_kind], ["blocked", "step"]);
  assert.deepEqual(stopped.started, []);

  // Without retries the repo's limit decides: spent at that round, it blocks.
  const spent = await walkFixture(renamed(), at(limit), findings);
  assert.equal(spent.meta.status, "blocked");
});

test("a custom phase reached blocks the story until custom phases run", async () => {
  // Arrange: build hands to a custom phase before check.
  const tree = renamed((p) => (p.id === "build" ? { ...p, onPass: "audit" } : p));
  tree.phases.push({ id: "audit", label: "Audit", kind: "custom", runs: null, extras: [], onPass: "check", onFail: null });

  const run = await walkFixture(tree, { status: "implementing", step: "build" }, "# S1\n\n## Status\nimplement-done\n");

  assert.deepEqual([run.meta.status, run.meta.block_kind], ["blocked", "step"]);
  assert.equal(run.meta.blocked_reason, "Phase Audit is a custom phase; custom phases run from S4");
  assert.deepEqual(run.started, []);
});

test("a phase that passes into nothing, and is not the PR phase, blocks the story", async () => {
  // Arrange: a side phase off the start path (so the tree is valid) whose onPass is null.
  const tree = renamed();
  tree.phases.push({ id: "hotfix", label: "Hotfix", kind: "implement", runs: null, extras: [], onPass: null, onFail: null });

  const run = await walkFixture(tree, { status: "implementing", step: "hotfix" }, "# S1\n\n## Status\nimplement-done\n");

  assert.deepEqual([run.meta.status, run.meta.block_kind], ["blocked", "step"]);
  assert.equal(run.meta.blocked_reason, "Phase Hotfix ended the run without opening a PR");
  assert.deepEqual(run.started, []);
});

test("a running story keeps its snapshot when the repo's saved tree changes mid-run", async () => {
  // Arrange: the story's snapshot is the renamed tree (scope -> build); the repo has since saved another that names plan -> implement.
  const cycles = "\n## Cycles\n- [ ] Cycle 1 — Reads: test → change\n";
  const other: LoopTree = { ...builtIn(), start: { story: "plan", bug: "diagnose" } };

  // Act: plan is done under the snapshot while readTree answers with the other tree.
  const run = await walkFixture(renamed(), { status: "planning", step: "scope" }, `# S1\n\n## Status\nplan-done\n\n## Plan\nChange \`server/meter.ts\`.\n\n**Files:**\n- \`server/meter.ts\`\n\n${cycles}`, () => other);

  // Assert: the story followed the snapshot's edge (build), not the repo's current tree (implement).
  assert.deepEqual(run.started, [["build", "implement", "1"]]);
});

test("a story with no snapshot resumes on the default tree even when the repo has a saved one", async () => {
  // Arrange: a legacy in-flight story at step implement; the repo's saved tree renames implement to build.
  const saved = renamed();

  // Act
  const run = await walkFixture(null, { status: "implementing", step: "implement" }, "# S1\n\n## Status\nimplement-done\n", () => saved);

  // Assert: the default tree's edge (implement -> review) ran, under the built-in id, with no phase kind label.
  assert.deepEqual(run.started, [["review", undefined, "1"]]);
  assert.equal(existsSync(join(run.meta.worktree ?? "", ".harness", "loop-tree.json")), false);
});

// A story whose PR is open and CI is failing, on a snapshot whose fix phase (repair) has the given retries.
async function failingPrStory(retries: number | undefined, repoMaxFixes?: number) {
  const tree = renamed((p) => (p.id === "repair" ? { ...p, retries } : p));
  const { loop, fake, worktree, story, result } = await walkSetup(tree, { status: "pr-open", step: "pr", pr: "45", ci: "pending" }, "# S1\n\n## Status\npr-done\n");
  if (repoMaxFixes !== undefined) {
    mkdirSync(join(worktree, ".orchestrator"), { recursive: true });
    writeFileSync(join(worktree, ".orchestrator", "pipeline.json"), JSON.stringify({ maxFixes: repoMaxFixes }), "utf8");
  }
  writeFrontmatter(story, { agent: null });
  loop.rememberHost(fake.host);
  const tick = async (head: string) => {
    failingPr(head);
    await loop.tick();
  };
  return { tick, story, result };
}

test("a failing PR starts the open-pr phase's onFail phase, and its retries replace the fix limit", async () => {
  try {
    // Two retries: heads abc and def each get a repair agent under the phase's id and kind; ghi blocks.
    const two = await failingPrStory(2, 5);
    await two.tick("abc");
    await two.tick("def");
    assert.deepEqual(two.result().started, [["repair", "fix-ci", "1"], ["repair", "fix-ci", "2"]]);
    writeFrontmatter(two.story, { status: "pr-open" });
    await two.tick("ghi");
    assert.equal(two.result().meta.status, "blocked");
    assert.match(two.result().meta.blocked_reason ?? "", /after 2 fix attempts/);

    // Retries 0 still means no fixes, though the repo allows five.
    const none = await failingPrStory(0, 5);
    await none.tick("abc");
    assert.deepEqual(none.result().started, []);
    assert.equal(none.result().meta.ci_fix, "skipped");

    // No retries: the repo's maxFixes decides (1: one fix, then blocked).
    const repo = await failingPrStory(undefined, 1);
    await repo.tick("abc");
    writeFrontmatter(repo.story, { status: "pr-open" });
    await repo.tick("def");
    assert.deepEqual(repo.result().started, [["repair", "fix-ci", "1"]]);
    assert.equal(repo.result().meta.status, "blocked");
  } finally {
    rmSync(ghReply, { force: true });
  }
});

test("a repair agent's completed turn with fix-done pushes the CI fix, as the fix step does", async () => {
  // Arrange: a story with an open PR whose fix phase is `repair`; the agent left a change in the worktree.
  const { loop, fake, worktree, root, result } = await walkSetup(renamed(), { status: "pr-open", step: "pr", pr: "45", ci: "pending" }, "# S1\n\n## Status\nfix-done\nFix the failing check\n", undefined, "fix-ci");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: worktree, encoding: "utf8" }).trim();
  git("push", "-q", "-u", "origin", "feature/s1");
  const origin = () => execFileSync("git", ["rev-parse", "feature/s1"], { cwd: join(root, "origin.git"), encoding: "utf8" }).trim();
  const before = origin();
  writeFileSync(join(worktree, "fix.txt"), "fixed\n", "utf8");
  const labels = { kind: "initiative-loop", "loop-repo": root, "loop-initiative": "demo", "loop-phase": "1-meter", "loop-story": "S1", "loop-step": "repair", "loop-kind": "fix-ci" };
  fake.host.refreshSession = async (id) => ({ id, labels, status: "idle" });

  // Act
  await loop.onTurnEnded(fake.host, { agentId: "a1", outcome: { kind: "completed" } } as Parameters<typeof loop.onTurnEnded>[1]);

  // Assert: the fix reached the remote, and the story is not blocked.
  assert.notEqual(origin(), before);
  assert.equal(result().meta.status, "pr-open");
});

test("a renamed phase's labels resume as its kind's step and stay active while that step's marker runs", async () => {
  // Arrange: a `build` agent (kind implement) whose marker is implement-running.
  const { loop, labels } = await walkSetup(renamed(), { status: "implementing", step: "build" }, "# S1\n\n## Status\nimplement-running\n", undefined, "implement");

  // Act / Assert: the implement prompt is rebuilt, and the context watch still sees the step as active.
  const prompt = await loop.resumePrompt(labels);
  assert.match(prompt ?? "", /## This step: implement the story/);
  assert.equal(await loop.stepActive(labels, "a1"), true);
});

test("a saved tree whose start phase is custom blocks the story instead of starting plan", async () => {
  const saved = renamed();
  saved.phases.push({ id: "audit", label: "Audit", kind: "custom", runs: null, extras: [], onPass: "build", onFail: null });
  saved.start.story = "audit";

  const run = await startFixture("story", () => saved);

  assert.deepEqual([run.meta.status, run.meta.block_kind], ["blocked", "step"]);
  assert.match(run.meta.blocked_reason ?? "", /Audit/);
  assert.equal(run.labels["loop-step"], undefined);
});

test("an extra review round on a renamed tree starts check's onFail phase under its own id and kind", async () => {
  // Arrange: a story blocked at the round limit on the check phase, whose onFail edge goes back to scope (a plan phase).
  const reason = "Review still has 1 blocking finding after 3 rounds; give it more rounds or take over.";
  const { loop, fake, result, root } = await walkSetup(renamed((p) => (p.id === "check" ? { ...p, onFail: "scope" } : p)), { status: "blocked", block_kind: "step", step: "check", round: "3", blocked_reason: reason }, "# S1\n\n## Status\nreview-failed\n", undefined, "review");

  // Act
  const granted = await loop.grantRound(fake.host, { repo: root, initiative: "demo", phase: "1-meter", storyId: "S1" } as Parameters<typeof loop.grantRound>[1]);

  // Assert: the next round runs as scope, the plan kind the edge names, not always as implement.
  assert.equal(granted.error, null);
  assert.deepEqual(result().started, [["scope", "plan", "4"]]);
  assert.match(fake.created[0]?.prompt ?? "", /plan-done/);
});

test("a story started on one saved tree keeps it when the repo saves another before the turn ends", async () => {
  // Arrange: the repo's tree is the renamed one at start, so the story snapshots it and begins on scope.
  let current: LoopTree = renamed();
  const run = await startFixture("story", () => current);
  assert.equal(run.step, "scope");

  // Act: the repo then saves a tree whose plan phase hands to review, not implement; plan is done under the snapshot.
  const other = builtIn();
  other.phases = other.phases.map((p) => (p.id === "plan" ? { ...p, onPass: "review" } : p));
  current = other;
  writeFileSync(join(dirname(run.snapshot), "state.md"), "# S1\n\n## Status\nplan-done\n\n## Plan\nChange `server/meter.ts`.\n\n**Files:**\n- `server/meter.ts`\n\n## Cycles\n- [ ] Cycle 1 — Reads: test → change\n", "utf8");
  await run.loop.onTurnEnded(run.fake.host, { agentId: "n1", outcome: { kind: "completed" } } as Parameters<typeof run.loop.onTurnEnded>[1]);

  // Assert: the story followed the tree it started on (scope -> build), not the repo's current one (plan -> review).
  const next = run.fake.created[1]?.labels;
  assert.deepEqual([next?.["loop-step"], next?.["loop-kind"]], ["build", "implement"]);
});
