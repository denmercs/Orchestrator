import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { defaultTree, type LoopTree } from "../shared/loop-tree";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { fakeLoopHost } from "../test-support/fake-loop-host";
import { frontmatter } from "./harness-layout";
import { writeStoryTree } from "./story-tree";
import { setTuning } from "./tuning";

// A home folder of this run's own, so the loop's registry never touches the real one.
const home = mkdtempSync(join(tmpdir(), "loop-tuning-home-"));
process.env.HOME = home;
const { createInitiativeLoop, initiativeLoopsFile } = await import("./initiative-loop");

const pipeline = async () => ({ phases: DEFAULT_PHASES, sources: [] });
const FAILED_REVIEW = "# S1\n\n## Status\nreview-failed\n\n## Review findings\n* server/x.ts:12 — wrong — fix it\n";

// A story whose Review just failed at `round`, in a worktree under a repo root. `tuning` is the repo's reviewRounds
// (no file when undefined); `retries` puts a limit on the tree's review phase.
async function failedReview(round: number, opts: { tuning?: number; retries?: number; arm?: string } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "loop-tuning-")));
  const worktree = join(root, "wt");
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  // A package.json marks the root as the initiative's repo, where the tuning file lives (the worktree is a separate checkout).
  writeFileSync(join(root, "package.json"), "{}", "utf8");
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
  const head = Object.entries({ id: "S1", title: "Demo story", status: "reviewing", step: "review", branch: "feature/s1", base: "origin/main", workspace: "ws1", worktree, agent: "a1", round: String(round), ...(opts.arm ? { memory_arm: opts.arm } : {}) })
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n");
  writeFileSync(story, `---\n${head}\n---\n\n## Goal\n\nShip it.\n`, "utf8");
  writeFileSync(join(worktree, ".harness", "state.md"), FAILED_REVIEW, "utf8");
  if (opts.retries !== undefined) {
    const tree: LoopTree = defaultTree({ phases: DEFAULT_PHASES } as Parameters<typeof defaultTree>[0]);
    writeStoryTree(worktree, { ...tree, phases: tree.phases.map((p) => (p.id === "review" ? { ...p, retries: opts.retries } : p)) });
  }
  if (opts.tuning !== undefined) setTuning(root, "reviewRounds", opts.tuning, "test", "2026-12-29T00:00:00Z");
  const registry = initiativeLoopsFile(home);
  mkdirSync(dirname(registry), { recursive: true });
  writeFileSync(registry, JSON.stringify([root]), "utf8");
  const labels = { kind: "initiative-loop", "loop-repo": root, "loop-initiative": "demo", "loop-phase": "1-meter", "loop-story": "S1", "loop-step": "review", "loop-round": String(round) };
  const fake = fakeLoopHost([{ id: "a1", labels }]);
  fake.host.refreshSession = async (id) => (id === "a1" ? { id, labels, status: "idle" } : null);
  const loop = createInitiativeLoop(async () => DEFAULT_LOOP_CONFIG, async () => FALLBACK_AGENT_CONFIG, pipeline, async () => "dm", undefined, undefined, undefined, undefined, undefined, registry);
  await loop.onTurnEnded(fake.host, { agentId: "a1", outcome: { kind: "completed" } } as Parameters<typeof loop.onTurnEnded>[1]);
  return {
    meta: frontmatter(readFileSync(story, "utf8")),
    started: fake.created.map((c) => [c.labels["loop-step"], c.labels["loop-round"]]),
  };
}

test("reviewRounds: 1 in the repo's tuning file blocks a failing review after round 1", async () => {
  // Arrange + Act: the host allows more rounds, but the repo tunes the limit down to 1.
  const run = await failedReview(1, { tuning: 1 });

  // Assert: the story blocks at the round limit and no fix round starts.
  assert.deepEqual([run.meta.status, run.meta.block_kind], ["blocked", "step"]);
  assert.deepEqual(run.started, []);
});

test("a holdout story runs on the host's review limit, not the tuned one", async () => {
  // Arrange + Act: the repo tunes the limit down to 1, but this story is in the holdout arm
  const run = await failedReview(1, { tuning: 1, arm: "holdout" });

  // Assert: round 1 still gets its fix round
  assert.deepEqual(run.started, [["implement", "2"]]);
  assert.notEqual(run.meta.status, "blocked");
});

test("with no tuning file a failing review at round 1 starts a fix round as before", async () => {
  const run = await failedReview(1);

  assert.deepEqual(run.started, [["implement", "2"]]);
  assert.notEqual(run.meta.status, "blocked");
});

test("a tuned limit of 5 lets a review past the host's limit start another fix round", async () => {
  const round = DEFAULT_LOOP_CONFIG.reviewRounds;

  const run = await failedReview(round, { tuning: 5 });

  assert.deepEqual(run.started, [["implement", String(round + 1)]]);
});

test("the review phase's retries win over the tuned limit", async () => {
  // Arrange: tuning says 1 round, the tree's review phase allows 2.
  const run = await failedReview(1, { tuning: 1, retries: 2 });

  // Assert: round 1 still gets its fix round.
  assert.deepEqual(run.started, [["implement", "2"]]);
});

async function roundLimit(arm?: string) {
  // Arrange: a story blocked at round 1, in a repo whose tuning file sets reviewRounds: 2 (the host's limit is higher).
  const root = realpathSync(mkdtempSync(join(tmpdir(), "loop-tuning-info-")));
  const worktree = join(root, "wt");
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  writeFileSync(join(root, "package.json"), "{}", "utf8");
  const phase = join(root, ".harness", "initiatives", "demo", "phases", "1-meter");
  mkdirSync(join(phase, "stories"), { recursive: true });
  writeFileSync(join(root, ".harness", "initiatives", "demo", "initiative.md"), "---\nloop: on\n---\n# Initiative: Demo\n", "utf8");
  writeFileSync(join(phase, "phase.md"), "---\nphase: 1\ntitle: Meter\n---\n", "utf8");
  writeFileSync(join(phase, "stories", "01-story.md"), `---\nid: S1\ntitle: Demo story\nstatus: blocked\nstep: review\nround: 1\nworktree: ${worktree}\n${arm ? `memory_arm: ${arm}\n` : ""}---\n\n## Goal\n\nShip it.\n`, "utf8");
  setTuning(root, "reviewRounds", 2, "test", "2026-12-29T00:00:00Z");
  const registry = initiativeLoopsFile(home);
  mkdirSync(dirname(registry), { recursive: true });
  writeFileSync(registry, JSON.stringify([root]), "utf8");
  const loop = createInitiativeLoop(async () => DEFAULT_LOOP_CONFIG, async () => FALLBACK_AGENT_CONFIG, pipeline, async () => "dm", undefined, undefined, undefined, undefined, undefined, registry);

  return (await loop.roundInfo({ repo: root, initiative: "demo", storyId: "S1" }))?.limit;
}

test("roundInfo reports the repo's tuned review limit", async () => {
  // Arrange + Act: a story blocked at round 1, in a repo whose tuning file sets reviewRounds: 2 (the host's limit is higher)
  // Assert: the limit is the tuned one, not the host's.
  assert.equal(await roundLimit(), 2);
});

test("roundInfo reports the host's limit for a holdout story", async () => {
  assert.equal(await roundLimit("holdout"), DEFAULT_LOOP_CONFIG.reviewRounds);
});
