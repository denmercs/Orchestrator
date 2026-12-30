import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { fakeLoopHost } from "../test-support/fake-loop-host";
import { frontmatter, readStoryFiles, writeFrontmatter } from "./harness-layout";

// The `step.end` rows the loop writes when a step is done or blocked, read back from the telemetry file in a temp HOME.

const home = mkdtempSync(join(tmpdir(), "loop-step-durations-home-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
const { createInitiativeLoop, initiativeLoopsFile } = await import("./initiative-loop");
const { block } = await import("./initiative-loop/common");
const { readTelemetry } = await import("./context-telemetry");
const { createContext } = await import("./initiative-loop/context");
const { recover } = await import("./recovery");

const completed = { outcome: { kind: "completed" } };
const STARTED = "2026-10-01T10:00:00.000Z";

// One story with a running step, on a git worktree with one commit over origin/main.
function storyAt(opts: { step: "plan" | "implement"; status: string; state: string }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "loop-step-durations-")));
  const worktree = join(root, "wt");
  const init = join(root, ".harness", "initiatives", "demo");
  const phase = join(init, "phases", "1-meter");
  mkdirSync(join(phase, "stories"), { recursive: true });
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: worktree, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "demo" }));
  writeFileSync(join(init, "initiative.md"), "---\nloop: on\n---\n# Initiative: Demo\n", "utf8");
  writeFileSync(join(phase, "phase.md"), "---\nphase: 1\ntitle: Meter\n---\n", "utf8");
  const bare = join(root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", bare]);
  git("remote", "add", "origin", bare);
  git("commit", "-q", "--allow-empty", "-m", "start");
  git("push", "-q", "-u", "origin", "main");
  git("checkout", "-q", "-b", "feature/s1");
  const story = join(phase, "stories", "01-story.md");
  writeFileSync(story, `---\nid: S1\ntitle: Demo story\nstatus: ${opts.status}\nstep: ${opts.step}\nround: 1\nbranch: feature/s1\nbase: origin/main\nworkspace: ws1\nworktree: ${worktree.replaceAll("\\", "/")}\nagent: a1\n---\n\n## Goal\n\nShip it.\n`, "utf8");
  writeFrontmatter(story, { step_started_at: STARTED });
  writeFileSync(join(worktree, ".harness", "state.md"), opts.state, "utf8");
  const registry = initiativeLoopsFile(home);
  mkdirSync(join(registry, ".."), { recursive: true });
  writeFileSync(registry, JSON.stringify([root]), "utf8");
  const labels = { kind: "initiative-loop", "loop-repo": root, "loop-initiative": "demo", "loop-phase": "1-meter", "loop-story": "S1", "loop-step": opts.step, "loop-round": "1" };
  const fake = fakeLoopHost([{ id: "a1", labels }]);
  fake.host.readRunnerProfiles = async () => ({ requestId: "fake", config: { daemon: { agentProfiles: [] } } }) as never;
  const loop = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG, async () => FALLBACK_AGENT_CONFIG, async () => ({ phases: DEFAULT_PHASES, sources: [] }), async () => "dm",
    undefined, undefined, undefined, undefined, undefined, registry,
  );
  const end = () => loop.onTurnEnded(fake.host, { agentId: "a1", ...completed } as never);
  const file = () => readStoryFiles(phase)[0]!;
  const cancel = () => loop.onTurnEnded(fake.host, { agentId: "a1", outcome: { kind: "canceled" } } as never);
  // A context on the same fake host, and where the story lives, for driving recovery directly.
  const ctx = createContext({
    readConfig: async () => DEFAULT_LOOP_CONFIG, readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
    readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }), readInitials: async () => null,
    readAdopted: () => new Set(), readFactoryRoot: async () => null, registryFile: registry,
  });
  ctx.host = fake.host;
  const where = { init: { root, slug: "demo", dir: init }, phaseDir: phase };
  return { end, cancel, ctx, where, created: fake.created, file, story, meta: () => frontmatter(readFileSync(story, "utf8")) };
}

// The `step.end` rows written so far. The loop does not await the write, so poll until at least `min` rows exist (3 s cap).
async function stepRows(min = 0) {
  const deadline = Date.now() + 3000;
  for (;;) {
    const rows = (await readTelemetry()).filter((row) => row.event === "step.end");
    if (rows.length >= min || Date.now() > deadline) return rows;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("a plan step that wrote plan-done writes one done row that starts at the plan's step_started_at", async () => {
  // Arrange: a Plan step that finished, with the plan's start time on the story.
  const fx = storyAt({ step: "plan", status: "planning", state: "# S1 — Demo story\n\n## Status\nplan-done\n\n## Plan\n\n**Files:**\n- `docs/notes.md`\n\n## Cycles\n- [ ] Cycle 1 — notes\n" });

  // Act: its turn ends and the loop moves the story to Implement (which writes a newer step_started_at).
  await fx.end();

  // Assert: one done row for the plan step, dated from the plan's own start, not the implement step's.
  assert.equal(fx.meta().step, "implement");
  assert.notEqual(fx.meta().step_started_at, STARTED);
  const rows = (await stepRows(1)).filter((row) => row.story === "S1");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.outcome, "done");
  assert.equal(rows[0]!.step, "plan");
  assert.equal(rows[0]!.startedAt, STARTED);
  assert.deepEqual(rows[0]!.errors, []);
});

test("blocking an implementing story writes one blocked row with the reason", async () => {
  // Arrange: an implementing story with a running step.
  const fx = storyAt({ step: "implement", status: "implementing", state: "# S1 — Demo story\n\n## Status\nimplement-running\n" });
  const before = (await stepRows()).length;

  // Act
  block(fx.file(), "Needs a decision from you.", "bad-output", "step");

  // Assert: one new row, blocked, with the reason, from the step's start.
  const rows = (await stepRows(before + 1)).slice(before);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.outcome, "blocked");
  assert.equal(rows[0]!.step, "implement");
  assert.equal(rows[0]!.startedAt, STARTED);
  assert.deepEqual(rows[0]!.errors, ["Needs a decision from you."]);
});

test("a block with the verify cause writes a blocked row carrying that cause", async () => {
  // Arrange
  const fx = storyAt({ step: "implement", status: "implementing", state: "# S1 — Demo story\n\n## Status\nimplement-running\n" });
  const before = (await stepRows()).length;

  // Act
  block(fx.file(), "Verify failed.", "verify", "step");

  // Assert: the row names the cause, so the overhead reader can tell loop causes from story causes.
  const rows = (await stepRows(before + 1)).slice(before);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.outcome, "blocked");
  assert.equal(rows[0]!.cause, "verify");
});

test("blocking a story whose PR is open writes no row", async () => {
  // Arrange: an open-PR story still carrying an old step_started_at, and one implementing story as the positive control.
  const open = storyAt({ step: "implement", status: "pr-open", state: "# S1 — Demo story\n\n## Status\nimplement-done\n" });
  const running = storyAt({ step: "implement", status: "implementing", state: "# S1 — Demo story\n\n## Status\nimplement-running\n" });
  const before = (await stepRows()).length;

  // Act
  block(open.file(), "CI is red.", "bad-output", "ci");
  block(running.file(), "Stuck.", "bad-output", "step");

  // Assert: only the running story's block wrote a row.
  const rows = (await stepRows(before + 1)).slice(before);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0]!.errors, ["Stuck."]);
});

test("a recovery relaunch of a dead session writes one failed row from the old start, with the reason", async () => {
  // Arrange: an implementing story whose session died.
  const fx = storyAt({ step: "implement", status: "implementing", state: "# S1 — Demo story\n\n## Status\nimplement-running\n" });
  const before = (await stepRows()).length;

  // Act: recovery replaces the session with a new attempt.
  await recover(fx.ctx, fx.file(), "session-died", { reason: "Its session is gone.", loop: fx.where });

  // Assert: the new attempt started (a newer step_started_at), and the old one has one failed row dated from its own start.
  assert.equal(fx.created.length, 1);
  assert.notEqual(fx.meta().step_started_at, STARTED);
  const rows = (await stepRows(before + 1)).slice(before);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.outcome, "failed");
  assert.equal(rows[0]!.step, "implement");
  assert.equal(rows[0]!.startedAt, STARTED);
  assert.deepEqual(rows[0]!.errors, ["Its session is gone."]);
  assert.equal(rows[0]!.cause, "session-died");
});

test("a canceled turn of the step's own agent, still running, writes one canceled row", async () => {
  // Arrange
  const fx = storyAt({ step: "implement", status: "implementing", state: "# S1 — Demo story\n\n## Status\nimplement-running\n" });
  const before = (await stepRows()).length;

  // Act
  await fx.cancel();

  // Assert
  const rows = (await stepRows(before + 1)).slice(before);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.outcome, "canceled");
  assert.equal(rows[0]!.step, "implement");
  assert.equal(rows[0]!.startedAt, STARTED);
});

test("a canceled turn of an older agent, or of a step that is no longer running, writes no row", async () => {
  // Arrange: one story whose current agent is another session, one whose step already wrote its marker, and a running control.
  const older = storyAt({ step: "implement", status: "implementing", state: "# S1 — Demo story\n\n## Status\nimplement-running\n" });
  writeFrontmatter(older.story, { agent: "a2" });
  const done = storyAt({ step: "implement", status: "implementing", state: "# S1 — Demo story\n\n## Status\nimplement-done\n" });
  const running = storyAt({ step: "implement", status: "implementing", state: "# S1 — Demo story\n\n## Status\nimplement-running\n" });
  const before = (await stepRows()).length;

  // Act
  await older.cancel();
  await done.cancel();
  await running.cancel();

  // Assert: only the running control wrote a row.
  const rows = (await stepRows(before + 1)).slice(before);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.outcome, "canceled");
});
