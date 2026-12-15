import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_LOOP_CONFIG, type LoopConfig } from "../shared/initiative-loop";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { fakeLoopHost } from "../test-support/fake-loop-host";
import { frontmatter, readStoryFiles, writeFrontmatter } from "./harness-layout";
import { RESUME_LINE } from "./initiative-loop/common";
import { storyDecisions } from "./decision-log";
import { createContext } from "./initiative-loop/context";
import { recover } from "./recovery";
import { RESTART_LINE } from "./story-steps";

// A story file in a repo of its own, and a loop context whose host is a fake with one live agent.
function fixture(config: Partial<LoopConfig> = {}) {
  const root = mkdtempSync(join(tmpdir(), "recovery-"));
  const initDir = join(root, ".harness", "initiatives", "demo");
  const phase = join(initDir, "phases", "1-meter");
  const worktree = join(root, "wt");
  mkdirSync(join(phase, "stories"), { recursive: true });
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  // The loop commits each finished step in the worktree, so it has to be a repo.
  execFileSync("git", ["init", "-q"], { cwd: worktree });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "demo" }));
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1\n\n## Status\nimplement-running\n", "utf8");
  writeFileSync(
    join(phase, "stories", "01-story.md"),
    `---\nid: S1\ntitle: Demo story\nstatus: implementing\nstep: implement\nround: 1\nbranch: feature/s1\nbase: origin/main\nworkspace: ws1\nworktree: ${worktree}\nagent: a1\n---\n\n## Goal\n\nShip it.\n`,
    "utf8",
  );
  const fake = fakeLoopHost([{ id: "a1", labels: {} }]);
  const ctx = createContext({
    readConfig: async () => ({ ...DEFAULT_LOOP_CONFIG, ...config }),
    readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
    readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    readInitials: async () => null,
    readAdopted: () => new Set(),
    readFactoryRoot: async () => null,
    registryFile: join(root, "registry.json"),
  });
  ctx.host = fake.host;
  // The story as the loop reads it, fresh from disk.
  const story = () => readStoryFiles(phase)[0];
  const meta = () => frontmatter(readFileSync(story().path, "utf8"));
  // Where the loop keeps this story, which a restart needs to start the step again.
  const loop = { init: { root, slug: "demo", dir: initDir }, phaseDir: phase };
  return { ...fake, ctx, story, meta, loop };
}

test("an idle story under the cap gets a plain nudge and its idle count goes up by one", async () => {
  // Arrange
  const { ctx, story, meta, sent } = fixture();

  // Act
  await recover(ctx, story(), "idle", { reason: "It ended its turn without writing the step's marker." });

  // Assert: a nudge with the reason, sent with no interrupt, and the attempt counted
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, "a1");
  assert.match(sent[0].text, /without writing the step's marker/);
  assert.equal(sent[0].options, undefined);
  assert.equal(meta().cause_tally, "idle:1");
  assert.notEqual(meta().status, "blocked");
});

test("a nudge into a running turn steers it, and one for a call that never returns interrupts it", async () => {
  // Arrange
  const mid = fixture();
  const long = fixture();

  // Act
  await recover(mid.ctx, mid.story(), "idle", { reason: "no edits", turn: "mid-turn" });
  await recover(long.ctx, long.story(), "idle", { reason: "one call for 40 minutes", turn: "long-run" });

  // Assert
  assert.deepEqual(mid.sent[0].options, { activeTurnBehavior: "steer" });
  assert.deepEqual(long.sent[0].options, { activeTurnBehavior: "interrupt" });
  assert.equal(long.meta().cause_tally, "idle:1");
});

test("the count of one cause is kept beside the others", async () => {
  // Arrange
  const { ctx, story, meta } = fixture();
  writeFrontmatter(story().path, { cause_tally: "ceremony:1,idle:1" });

  // Act
  await recover(ctx, story(), "idle", { reason: "quiet" });

  // Assert
  assert.equal(meta().cause_tally, "idle:2,ceremony:1");
});

test("a story at the cap is blocked with its cause, the evidence's kind and signal, and nothing is sent", async () => {
  // Arrange
  const { ctx, story, meta, sent } = fixture();
  writeFrontmatter(story().path, { cause_tally: "idle:2" });

  // Act
  await recover(ctx, story(), "idle", { reason: "stuck: no edits", kind: "stuck", signal: "mid-idle" });

  // Assert
  assert.equal(meta().status, "blocked");
  assert.equal(meta().block_cause, "idle");
  assert.equal(meta().block_kind, "stuck");
  assert.equal(meta().stuck_signal, "mid-idle");
  assert.equal(meta().blocked_reason, "stuck: no edits");
  assert.equal(meta().cause_tally, "idle:2");
  assert.equal(sent.length, 0);
});

test("a cause that always escalates blocks at once, without a nudge", async () => {
  // Arrange
  const { ctx, story, meta, sent } = fixture();

  // Act
  await recover(ctx, story(), "guardrail", { reason: "Touched a protected file.", kind: "step" });

  // Assert
  assert.equal(meta().status, "blocked");
  assert.equal(meta().block_cause, "guardrail");
  assert.equal(meta().block_kind, "step");
  assert.equal(sent.length, 0);
});

test("advice is treated as an escalation: a test that keeps failing past the cap blocks", async () => {
  // Arrange
  const { ctx, story, meta } = fixture();
  writeFrontmatter(story().path, { cause_tally: "same-test-failing:2" });

  // Act
  await recover(ctx, story(), "same-test-failing", { reason: "stuck: same test failing", kind: "stuck", signal: "fail-tests" });

  // Assert
  assert.equal(meta().status, "blocked");
  assert.equal(meta().block_cause, "same-test-failing");
  assert.equal(meta().stuck_signal, "fail-tests");
});

test("a nudge that fails to send still counts the attempt", async () => {
  // Arrange
  const { ctx, story, meta, host } = fixture();
  host.sendToStep = async () => {
    throw new Error("daemon down");
  };

  // Act
  await recover(ctx, story(), "idle", { reason: "quiet" });

  // Assert: no throw, counted, not blocked yet
  assert.equal(meta().cause_tally, "idle:1");
  assert.notEqual(meta().status, "blocked");
});

test("the cap is the loop's maxRetries", async () => {
  // Arrange
  const { ctx, story, meta, sent } = fixture({ maxRetries: 1 });
  writeFrontmatter(story().path, { cause_tally: "idle:1" });

  // Act
  await recover(ctx, story(), "idle", { reason: "quiet" });

  // Assert
  assert.equal(meta().status, "blocked");
  assert.equal(sent.length, 0);
});

test("a dead session is restarted: the step starts again as attempt one, resuming from state.md", async () => {
  // Arrange
  const { ctx, story, meta, created, loop } = fixture();

  // Act
  await recover(ctx, story(), "session-died", { reason: "Its session is gone.", loop });

  // Assert: a new Implement agent, labelled as attempt 1, the story follows it, the attempt is counted
  assert.equal(created.length, 1);
  assert.equal(created[0].labels["loop-step"], "implement");
  assert.equal(created[0].labels["loop-attempt"], "1");
  assert.ok(created[0].prompt?.endsWith(`\n\n${RESTART_LINE}`));
  assert.equal(meta().agent, "n1");
  assert.equal(meta().cause_tally, "session-died:1");
});

test("a second restart of the same cause is attempt two", async () => {
  // Arrange
  const { ctx, story, created, loop } = fixture();
  writeFrontmatter(story().path, { cause_tally: "session-died:1" });

  // Act
  await recover(ctx, story(), "session-died", { reason: "Its session is gone.", loop });

  // Assert
  assert.equal(created[0].labels["loop-attempt"], "2");
});

test("a full context starts a fresh session whose prompt ends with the resume line", async () => {
  // Arrange
  const { ctx, story, meta, created, loop } = fixture();

  // Act
  await recover(ctx, story(), "context-full", { reason: "Its context is full.", loop });

  // Assert
  assert.equal(created.length, 1);
  assert.ok(created[0].prompt?.endsWith(`\n\n${RESUME_LINE}`));
  assert.ok(!created[0].prompt?.includes(RESTART_LINE));
  assert.equal(meta().agent, "n1");
  assert.equal(meta().cause_tally, "context-full:1");
});

test("a provider error waits 60 seconds the first time and 300 the second, starting nothing yet", async () => {
  // Arrange
  const first = fixture();
  const second = fixture();
  writeFrontmatter(second.story().path, { cause_tally: "provider-error:1" });
  const before = Date.now();

  // Act
  await recover(first.ctx, first.story(), "provider-error", { reason: "The provider failed.", loop: first.loop });
  await recover(second.ctx, second.story(), "provider-error", { reason: "The provider failed.", loop: second.loop });

  // Assert: the wait is written with the bumped tally; no session started and no nudge sent
  const wait = (meta: Record<string, string | undefined>) => (Date.parse(meta.backoff_until ?? "") - before) / 1000;
  assert.ok(Math.abs(wait(first.meta()) - 60) < 5, String(wait(first.meta())));
  assert.ok(Math.abs(wait(second.meta()) - 300) < 5, String(wait(second.meta())));
  assert.equal(first.meta().cause_tally, "provider-error:1");
  assert.equal(second.meta().cause_tally, "provider-error:2");
  assert.deepEqual([first.created.length, first.sent.length, second.created.length, second.sent.length], [0, 0, 0, 0]);
});

test("once the backoff has passed, a dead session is restarted without counting the error again", async () => {
  // Arrange
  const { ctx, story, meta, created, loop } = fixture();
  writeFrontmatter(story().path, { cause_tally: "provider-error:1", backoff_until: new Date(Date.now() - 1000).toISOString() });

  // Act
  await recover(ctx, story(), "provider-error", { reason: "The provider failed.", loop, dueBackoff: true });

  // Assert
  assert.equal(created.length, 1);
  assert.equal(created[0].labels["loop-attempt"], "1");
  assert.equal(meta().cause_tally, "provider-error:1");
  assert.equal(meta().backoff_until, undefined);
});

test("once the backoff has passed, a session that is still alive is nudged, not replaced", async () => {
  // Arrange
  const { ctx, story, meta, created, sent, loop } = fixture();
  writeFrontmatter(story().path, { cause_tally: "provider-error:1", backoff_until: new Date(Date.now() - 1000).toISOString() });

  // Act
  await recover(ctx, story(), "provider-error", { reason: "The provider failed.", loop, dueBackoff: true, alive: true });

  // Assert
  assert.equal(created.length, 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, "a1");
  assert.equal(meta().cause_tally, "provider-error:1");
  assert.equal(meta().backoff_until, undefined);
});

test("a usage limit pauses the story until the reset and leaves the tally alone", async () => {
  // Arrange
  const { ctx, story, meta, created, sent } = fixture();
  writeFrontmatter(story().path, { cause_tally: "idle:1", stalled: "It stopped." });
  const until = new Date(Date.now() + 3_600_000);

  // Act
  await recover(ctx, story(), "usage-limit", { reason: "Plan limit.", limit: { until, provider: "claude" } });

  // Assert
  assert.equal(meta().paused_until, until.toISOString());
  assert.equal(meta().paused_for, "claude");
  assert.equal(meta().stalled, undefined);
  assert.equal(meta().cause_tally, "idle:1");
  assert.notEqual(meta().status, "blocked");
  assert.deepEqual([created.length, sent.length], [0, 0]);
});

test("a merge conflict under the cap blocks the story on its PR, counts the attempt and starts the conflict fixer", async () => {
  // Arrange
  const { ctx, story, meta, created, loop } = fixture();
  const reason = "PR #45 conflicts with its base: GitHub can't merge it until the branch is updated.";

  // Act
  await recover(ctx, story(), "pr-conflict", { reason, kind: "pr", loop });

  // Assert: blocked with the conflict wording, attempt 1 counted, one fixer started and recorded, no alert.
  assert.equal(meta().status, "blocked");
  assert.equal(meta().block_cause, "pr-conflict");
  assert.equal(meta().block_kind, "pr");
  assert.equal(meta().blocked_reason, reason);
  assert.equal(meta().cause_tally, "pr-conflict:1");
  assert.equal(created.length, 1);
  assert.equal(created[0].labels.kind, "conflict-fixer");
  assert.equal(meta().conflict_fixer, "n1");
  assert.equal(meta().alert, undefined);
});

test("a merge conflict at the cap blocks with `alert: pr-conflict` and starts no fixer", async () => {
  // Arrange
  const { ctx, story, meta, created, loop } = fixture();
  writeFrontmatter(story().path, { cause_tally: "pr-conflict:2" });

  // Act
  await recover(ctx, story(), "pr-conflict", { reason: "PR #45 conflicts with its base: GitHub can't merge it until the branch is updated.", kind: "pr", loop });

  // Assert: the tally is left at the cap and the person is alerted.
  assert.equal(meta().status, "blocked");
  assert.equal(meta().alert, "pr-conflict");
  assert.equal(meta().cause_tally, "pr-conflict:2");
  assert.equal(created.length, 0);
});

test("an escalation because the tally reached the cap writes `alert: <cause>`; an escalation for a cause with no retry policy, or a usage limit with no reset time, doesn't", async () => {
  // Arrange: one story per case, each in its own repo.
  const capped = fixture();
  writeFrontmatter(capped.story().path, { cause_tally: "idle:2" });
  const advised = fixture();
  writeFrontmatter(advised.story().path, { cause_tally: "same-test-failing:2" });
  const noPolicy = fixture();
  const noReset = fixture();
  const verify = fixture();

  // Act
  await recover(capped.ctx, capped.story(), "idle", { reason: "stuck", kind: "stuck" });
  await recover(advised.ctx, advised.story(), "same-test-failing", { reason: "stuck", kind: "stuck" });
  await recover(noPolicy.ctx, noPolicy.story(), "guardrail", { reason: "Touched a protected file.", kind: "step" });
  await recover(noReset.ctx, noReset.story(), "usage-limit", { reason: "Plan limit.", kind: "step" });
  await recover(verify.ctx, verify.story(), "verify", { reason: "Verify failed.", kind: "step" });

  // Assert: only the two at-cap give-ups are blocked with the alert; the rest are blocked without it.
  assert.equal(capped.meta().alert, "idle");
  assert.equal(advised.meta().alert, "same-test-failing");
  for (const rig of [noPolicy, noReset, verify]) {
    assert.equal(rig.meta().status, "blocked");
    assert.equal(rig.meta().alert, undefined);
  }
});

test("a test that keeps failing past the cap starts the advisor instead of blocking", async () => {
  // Arrange: the tally is at the cap and the story has not been advised
  const { ctx, story, meta, created, loop } = fixture();
  writeFrontmatter(story().path, { cause_tally: "same-test-failing:2" });

  // Act
  const handled = await recover(ctx, story(), "same-test-failing", { reason: "stuck: same test failing", kind: "stuck", signal: "fail-tests", loop });

  // Assert: one advisor agent is running and the story is still going, not blocked
  assert.equal(handled, true);
  assert.equal(created.length, 1);
  assert.equal(created[0].labels["loop-step"], "advisor");
  assert.equal(meta().advised_for, "implement:1");
  assert.notEqual(meta().status, "blocked");
});

test("once advised, a detection after the cap blocks with an alert that points to the advisor's section", async () => {
  // Arrange: advised for this step and round, and the one more nudge is used up
  const { ctx, story, meta, created, loop } = fixture();
  writeFrontmatter(story().path, { cause_tally: "same-test-failing:1", advised_for: "implement:1" });

  // Act
  await recover(ctx, story(), "same-test-failing", { reason: "stuck: same test failing", kind: "stuck", signal: "fail-tests", loop });

  // Assert: blocked with the alert, no second advisor, and the reason names ## Advisor
  assert.equal(meta().status, "blocked");
  assert.equal(meta().alert, "same-test-failing");
  assert.match(meta().blocked_reason ?? "", /## Advisor/);
  assert.equal(created.length, 0);
});

test("the same step and round never starts a second advisor, and a new round may", async () => {
  // Arrange: advised for implement round 1, with the tally back at 0
  const same = fixture();
  writeFrontmatter(same.story().path, { cause_tally: "same-test-failing:0", advised_for: "implement:1" });
  const later = fixture();
  writeFrontmatter(later.story().path, { cause_tally: "same-test-failing:2", advised_for: "implement:0" });

  // Act
  await recover(same.ctx, same.story(), "same-test-failing", { reason: "stuck", kind: "stuck", loop: same.loop });
  await recover(later.ctx, later.story(), "same-test-failing", { reason: "stuck", kind: "stuck", loop: later.loop });

  // Assert: the advised round gets a nudge; advice for another round does not count
  assert.equal(same.created.length, 0);
  assert.equal(same.sent.length, 1);
  assert.equal(later.created.length, 1);
});

// The recover decision lines, as the Activity view and Story trail read them.
const recoverLines = (rig: ReturnType<typeof fixture>) => storyDecisions(rig.loop.init.dir, "S1").filter((e) => e.kind === "recover");

test("a counted retry writes a recover line that names the cause and the attempt out of the cap", async () => {
  // Arrange: one idle detection already counted, so this is attempt two
  const rig = fixture();
  writeFrontmatter(rig.story().path, { cause_tally: "idle:1" });

  // Act
  await recover(rig.ctx, rig.story(), "idle", { reason: "It ended its turn without writing the step's marker." });

  // Assert: one line by the policy, with the cause and "attempt 2 of 2" in its text and the evidence as why
  const lines = recoverLines(rig);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].by, "policy");
  assert.equal(lines[0].who, "loop");
  assert.match(lines[0].text, /idle, attempt 2 of 2/);
  assert.match(lines[0].why ?? "", /without writing the step's marker/);
});

test("starting the advisor writes a recover line saying the retries ran out", async () => {
  // Arrange: a failing test at the cap that has not been advised
  const rig = fixture();
  writeFrontmatter(rig.story().path, { cause_tally: "same-test-failing:2" });

  // Act
  await recover(rig.ctx, rig.story(), "same-test-failing", { reason: "stuck: same test failing", kind: "stuck", loop: rig.loop });

  // Assert
  const lines = recoverLines(rig);
  assert.equal(lines.length, 1);
  assert.match(lines[0].text, /advisor/i);
  assert.match(lines[0].why ?? "", /same-test-failing/);
});

test("pausing for a usage limit writes a recover line with the reset time", async () => {
  // Arrange
  const rig = fixture();
  const until = new Date(Date.now() + 3_600_000);

  // Act
  await recover(rig.ctx, rig.story(), "usage-limit", { reason: "Plan limit.", limit: { until, provider: "claude" } });

  // Assert: the line keeps the pause wording and says why it waits
  const lines = recoverLines(rig);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].text, "Loop paused S1 (usage limit)");
  assert.match(lines[0].why ?? "", /claude/);
  assert.match(lines[0].why ?? "", new RegExp(until.toISOString()));
});

test("giving up is one recover line, then one block line whose why names the cause and the reason", async () => {
  // Arrange: a cause at the cap
  const rig = fixture();
  writeFrontmatter(rig.story().path, { cause_tally: "idle:2" });

  // Act
  await recover(rig.ctx, rig.story(), "idle", { reason: "stuck: no edits", kind: "stuck" });

  // Assert: one giving-up recover line comes first, and the block line keeps the cause and reason.
  const lines = storyDecisions(rig.loop.init.dir, "S1");
  assert.deepEqual(recoverLines(rig).map((l) => l.text), ["Loop is giving up on S1 (idle)"]);
  assert.deepEqual(lines.filter((l) => l.kind === "block").map((l) => l.why), ["idle: stuck: no edits"]);
});

test("a merge conflict under the cap writes one retry line for the fixer, not a give-up line", async () => {
  // Arrange
  const rig = fixture();

  // Act
  await recover(rig.ctx, rig.story(), "pr-conflict", { reason: "PR #45 conflicts with its base.", kind: "pr", loop: rig.loop });

  // Assert
  const lines = recoverLines(rig);
  assert.equal(lines.filter((l) => /giving up/i.test(l.text)).length, 0);
  assert.equal(lines.filter((l) => /pr-conflict, attempt 1 of 2/.test(l.text)).length, 1);
});
