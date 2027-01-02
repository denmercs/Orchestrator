import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import type { LoopHost } from "../../shared/loop-host";
import { DEFAULT_LOOP_CONFIG } from "../../shared/initiative-loop";
import { FALLBACK_AGENT_CONFIG } from "../../shared/agent-runner";
import { readMarker } from "../../shared/story-method";
import { readOutcome } from "../../shared/story-outcome";
import { writeFrontmatter } from "../harness-layout";
import { passingVerifyDriver } from "../../test-support/passing-verify-driver";
import { ghReply, ghPr, failedCheck, createInitiativeLoop, fixture, fakePaseo, noExtras, loop, storyMeta, planDone, ended, startNewStory, completed, capBlocked, implementEnded } from "../../test-support/initiative-loop-fixtures";

// A story at review-done whose feature branch has one unpushed change over origin/main.
function reviewPassed() {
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

// A story blocked at the review round limit: Review has run `round` rounds and a blocking finding is open.
function roundBlocked(extra: Record<string, unknown> = {}, reason?: string) {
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

test("review-done with only a non-blocking finding open starts a fix round; at the round limit a blocking one blocks", async () => {
  const { story, worktree, labels } = fixture("a1");
  const reviewLabels = { ...labels, "loop-step": "review" };
  writeFrontmatter(story, { status: "reviewing", step: "review", round: 1 });
  const findings = (body: string) =>
    writeFileSync(join(worktree, ".harness", "state.md"), `# S1 — Demo story\n\n## Status\nreview-done\n\n## Review findings\n${body}\n`, "utf8");
  findings("- [x] blocking: a.ts:1 — off by one — use <=\n- [ ] non-blocking: b.ts:2 — unclear name — rename");
  const { api, created } = fakePaseo([{ id: "a1", labels: reviewLabels }]);
  const initiative = loop();

  await initiative.onTurnEnded(api, { agentId: "a1", outcome: { kind: "completed" } } as never);

  assert.deepEqual(created.map((agent) => [agent.labels["loop-step"], agent.labels["loop-round"]]), [["implement", "2"]]);
  assert.match(created[0].prompt ?? "", /fix the review findings/);

  writeFrontmatter(story, { status: "reviewing", step: "review", round: DEFAULT_LOOP_CONFIG.reviewRounds, agent: "a2" });
  findings("- [ ] blocking: a.ts:1 — still off by one — use <=");
  const { api: later } = fakePaseo([{ id: "a2", labels: { ...reviewLabels, "loop-round": "3" } }]);
  await initiative.onTurnEnded(later, { agentId: "a2", outcome: { kind: "completed" } } as never);

  assert.equal(storyMeta(story).status, "blocked");
  assert.equal(
    storyMeta(story).blocked_reason,
    `Review still has 1 blocking finding after ${DEFAULT_LOOP_CONFIG.reviewRounds} rounds; see ## Review findings in the worktree.`,
  );
});

test("a story granted one extra round gets a fix round at the base limit and blocks only after the extended one", async () => {
  // Arrange: round 3 (the base limit) ends with a blocking finding, but the story carries extra_rounds: 1.
  const { story, worktree, labels } = fixture("a1");
  const base = DEFAULT_LOOP_CONFIG.reviewRounds;
  const reviewLabels = { ...labels, "loop-step": "review", "loop-round": String(base) };
  writeFrontmatter(story, { status: "reviewing", step: "review", round: base, extra_rounds: 1 });
  writeFileSync(
    join(worktree, ".harness", "state.md"),
    "# S1 — Demo story\n\n## Status\nreview-done\n\n## Review findings\n- [ ] blocking: a.ts:1 — still off by one — use <=\n",
    "utf8",
  );
  const { api, created } = fakePaseo([{ id: "a1", labels: reviewLabels }]);
  const initiative = loop();

  // Act
  await initiative.onTurnEnded(api, { agentId: "a1", outcome: { kind: "completed" } } as never);

  // Assert: a fix round starts instead of the block.
  assert.deepEqual(created.map((agent) => [agent.labels["loop-step"], agent.labels["loop-round"]]), [["implement", String(base + 1)]]);
  assert.notEqual(storyMeta(story).status, "blocked");

  // Act: the extended round ends with the finding still open (the new step cleared the marker).
  writeFileSync(
    join(worktree, ".harness", "state.md"),
    "# S1 — Demo story\n\n## Status\nreview-done\n\n## Review findings\n- [ ] blocking: a.ts:1 — still off by one — use <=\n",
    "utf8",
  );
  writeFrontmatter(story, { status: "reviewing", step: "review", round: base + 1, agent: "a2" });
  const { api: later } = fakePaseo([{ id: "a2", labels: { ...reviewLabels, "loop-round": String(base + 1) } }]);
  await initiative.onTurnEnded(later, { agentId: "a2", outcome: { kind: "completed" } } as never);

  // Assert: now the extended limit is reached and the story blocks.
  assert.equal(storyMeta(story).status, "blocked");
  assert.match(storyMeta(story).blocked_reason ?? "", new RegExp(`after ${base + 1} rounds`));
});

test("an open PR's failing head gets one Fix CI agent; a new failing head gets the next; past maxFixes it blocks", async (t) => {
  t.after(() => ghPr(null));
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { status: "pr-open", step: "pr", agent: null, pr: 45, ci: "pending" });
  const { api, created } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);

  ghPr("OPEN", [failedCheck], undefined, "abc");
  await initiative.tick();
  await initiative.tick();
  assert.deepEqual(created.map((agent) => [agent.labels["loop-step"], agent.labels["loop-round"]]), [["fix", "1"]]);
  assert.match(created[0].prompt ?? "", /CI \/ test/);
  assert.deepEqual([storyMeta(story).ci, storyMeta(story).fixed_sha, storyMeta(story).fix_attempts], ["failing", "abc", "1"]);

  writeFrontmatter(story, { fix_attempts: DEFAULT_LOOP_CONFIG.maxFixes - 1, status: "pr-open" });
  ghPr("OPEN", [failedCheck], undefined, "def");
  await initiative.tick();
  assert.equal(created.length, 2);
  writeFrontmatter(story, { status: "pr-open" });

  ghPr("OPEN", [failedCheck], undefined, "ghi");
  await initiative.tick();
  assert.equal(created.length, 2);
  assert.equal(storyMeta(story).status, "blocked");
  assert.equal(storyMeta(story).blocked_reason, `CI still failing after ${DEFAULT_LOOP_CONFIG.maxFixes} fix attempts: CI / test`);
});

test("a repo pipeline maxFixes of 0 overrides the host's 3: a failing PR starts no Fix CI agent and waits for the merge", async (t) => {
  t.after(() => ghPr(null));
  const { story, worktree, labels } = fixture("a1");
  mkdirSync(join(worktree, ".orchestrator"), { recursive: true });
  writeFileSync(join(worktree, ".orchestrator", "pipeline.json"), JSON.stringify({ maxFixes: 0 }));
  writeFrontmatter(story, { status: "pr-open", step: "pr", agent: null, pr: 45, ci: "pending" });
  const { api, created } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);
  assert.equal(DEFAULT_LOOP_CONFIG.maxFixes, 3);

  ghPr("OPEN", [failedCheck], undefined, "abc");
  await initiative.tick();
  await initiative.tick();
  ghPr("OPEN", [failedCheck], undefined, "def");
  await initiative.tick();
  assert.equal(created.length, 0);
  const meta = storyMeta(story);
  assert.deepEqual([meta.status, meta.ci, meta.fixed_sha, meta.ci_fix, meta.fix_attempts], ["pr-open", "failing", "def", "skipped", undefined]);

  ghPr("MERGED");
  await initiative.tick();
  assert.equal(storyMeta(story).status, "merged");
});

test("a repo pipeline without maxFixes keeps the host limit: a failing PR gets a Fix CI agent", async (t) => {
  t.after(() => ghPr(null));
  const { story, worktree, labels } = fixture("a1");
  mkdirSync(join(worktree, ".orchestrator"), { recursive: true });
  writeFileSync(join(worktree, ".orchestrator", "pipeline.json"), JSON.stringify({ reviewRounds: 2 }));
  writeFrontmatter(story, { status: "pr-open", step: "pr", agent: null, pr: 45, ci: "pending" });
  const { api, created } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);

  ghPr("OPEN", [failedCheck], undefined, "abc");
  await initiative.tick();
  assert.deepEqual(created.map((agent) => agent.labels["loop-step"]), ["fix"]);
  assert.equal(storyMeta(story).ci_fix, undefined);
});

test("a step whose worktree is gone and whose PR merged is recorded merged and its workspace archived", async (t) => {
  t.after(() => ghPr(null));
  const { story, worktree, labels } = fixture("a1");
  rmSync(worktree, { recursive: true });
  ghPr("MERGED");
  const { api, created, sent, archived } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);
  const before = Date.now();

  await initiative.tick();

  const meta = storyMeta(story);
  assert.deepEqual([meta.status, meta.pr, meta.agent], ["merged", "45", undefined]);
  const stamped = Date.parse(String(meta.merged_at));
  assert.ok(stamped >= before && stamped <= Date.now(), `merged_at ${meta.merged_at} is not within the run`);
  assert.deepEqual(archived, ["ws1"]);
  assert.deepEqual([created.filter((agent) => agent.labels["loop-step"] !== "acceptance"), sent], [[], []]); // the merge finished the phase, so only its acceptance check starts
});

test("a worktree folder left behind without its .git counts as gone, for a step and for an open PR", async (t) => {
  t.after(() => ghPr(null));
  ghPr("MERGED", [], "2026-12-07T05:36:10Z");
  for (const status of ["implementing", "pr-open"]) {
    // Arrange: the archived workspace left the folder but took the checkout with it.
    const { story, worktree, labels } = fixture("a1");
    rmSync(join(worktree, ".git"), { recursive: true, force: true });
    if (status === "pr-open") writeFrontmatter(story, { status, step: "pr", agent: null, pr: 45 });
    const { api, created } = fakePaseo([{ id: "a1", labels }]);
    const initiative = loop();
    initiative.rememberHost(api);

    // Act
    await initiative.tick();

    // Assert: the PR was read from the initiative root and the merge recorded; no step was started in the dead folder.
    const meta = storyMeta(story);
    assert.deepEqual([meta.status, meta.merged_at], ["merged", "2026-12-07T05:36:10Z"], status);
    assert.deepEqual(created.filter((agent) => agent.labels["loop-step"] !== "acceptance"), [], status);
  }
});

test("a merged PR stamps the merge time GitHub reports, not the time the loop noticed", async (t) => {
  t.after(() => ghPr(null));
  const { story, worktree, labels } = fixture("a1");
  rmSync(worktree, { recursive: true });
  ghPr("MERGED", [], "2026-09-01T12:00:00Z");
  const { api } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.equal(storyMeta(story).merged_at, "2026-09-01T12:00:00Z");
});

test("a step whose worktree is gone with an open PR is handed to the PR watcher", async (t) => {
  t.after(() => ghPr(null));
  const { story, worktree, labels } = fixture("a1");
  writeFrontmatter(story, { cause_tally: "session-died:1" });
  rmSync(worktree, { recursive: true });
  ghPr("OPEN");
  const { api, created } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  const meta = storyMeta(story);
  assert.deepEqual([meta.status, meta.step, meta.pr, meta.ci, meta.cause_tally], ["pr-open", "pr", "45", "none", undefined]);
  assert.deepEqual(created, []);
});

test("a step whose worktree is gone with a closed PR blocks", async (t) => {
  t.after(() => ghPr(null));
  const { story, worktree, labels } = fixture("a1");
  rmSync(worktree, { recursive: true });
  ghPr("CLOSED");
  const { api } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.equal(storyMeta(story).status, "blocked");
  assert.equal(storyMeta(story).blocked_reason, "Its worktree is gone and PR #45 was closed without merging.");
  assert.equal(storyMeta(story).block_kind, "pr");
});

test("a step whose worktree is gone with no PR counts session-died each tick, then blocks past maxRetries", async () => {
  const { story, worktree, labels } = fixture("a1");
  rmSync(worktree, { recursive: true });
  const { api, created } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);

  for (let tick = 0; tick < DEFAULT_LOOP_CONFIG.maxRetries; tick++) await initiative.tick();
  assert.equal(storyMeta(story).status, "implementing");
  assert.equal(storyMeta(story).cause_tally, `session-died:${DEFAULT_LOOP_CONFIG.maxRetries}`);

  await initiative.tick();
  assert.equal(storyMeta(story).status, "blocked");
  assert.equal(storyMeta(story).blocked_reason, "Its worktree is gone and feature/s1 has no PR.");
  assert.deepEqual([storyMeta(story).block_kind, storyMeta(story).block_cause], ["pr", "session-died"]);
  assert.deepEqual(created, []);
});

test("each block site writes its kind: step for a blocked or failed step, ci for the fix limit, pr for a closed PR", async (t) => {
  t.after(() => ghPr(null));
  const marker = async (status: string, step: string, round: number) => {
    const fx = fixture("a1");
    writeFrontmatter(fx.story, { step, round, status: step === "review" ? "reviewing" : "implementing" });
    writeFileSync(join(fx.worktree, ".harness", "state.md"), `# S1 — Demo story\n\n## Status\n${status}\n`, "utf8");
    const labels = { ...fx.labels, "loop-step": step, "loop-round": String(round) };
    const { api } = fakePaseo([{ id: "a1", labels }]);
    await loop().onTurnEnded(api, ended("a1", { kind: "completed" }));
    return storyMeta(fx.story);
  };
  const blocked = await marker("implement-blocked\nNeeds a key.", "implement", 1);
  assert.deepEqual([blocked.status, blocked.block_kind], ["blocked", "step"]);
  const failed = await marker("review-failed", "review", DEFAULT_LOOP_CONFIG.reviewRounds);
  assert.deepEqual([failed.status, failed.block_kind], ["blocked", "step"]);

  const watched = async (reply: Record<string, unknown>) => {
    const fx = fixture("a1");
    writeFrontmatter(fx.story, { status: "pr-open", step: "pr", pr: 45, ci: "failing", fix_attempts: DEFAULT_LOOP_CONFIG.maxFixes });
    writeFileSync(ghReply, JSON.stringify({ number: 45, url: "https://pr/45", headRefOid: "abc", ...reply }), "utf8");
    const { api } = fakePaseo([]);
    const initiative = loop();
    initiative.rememberHost(api);
    await initiative.tick();
    return storyMeta(fx.story);
  };
  const failing = { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "", completedAt: "1" };
  const ci = await watched({ state: "OPEN", statusCheckRollup: [failing] });
  assert.deepEqual([ci.status, ci.block_kind], ["blocked", "ci"]);
  const closed = await watched({ state: "CLOSED" });
  assert.deepEqual([closed.status, closed.block_kind], ["blocked", "pr"]);
});

test("reopen puts a blocked story back on blocked_from with the block fields cleared; anything else is left alone", async () => {
  const { root, story } = fixture("a1");
  writeFrontmatter(story, {
    status: "blocked",
    blocked_reason: "Implement: stuck. Gave up after 2 retries.",
    blocked_from: "implementing",
    stalled: "Its last turn failed: boom",
    cause_tally: "idle:2",
    block_kind: "step",
    block_cause: "idle",
    waiting_on: "permission",
  });
  const initiative = loop();
  const ref = { repo: root, initiative: "demo", storyId: "S1" };

  await initiative.reopen(ref);
  const meta = storyMeta(story);
  assert.deepEqual(
    [meta.status, meta.blocked_reason, meta.blocked_from, meta.stalled, meta.cause_tally, meta.block_kind, meta.waiting_on, meta.agent],
    ["implementing", undefined, undefined, undefined, undefined, undefined, undefined, "a1"],
  );

  // Not blocked any more, or blocked with nowhere to go back to: nothing changes.
  const reopened = readFileSync(story, "utf8");
  await initiative.reopen(ref);
  assert.equal(readFileSync(story, "utf8"), reopened);
  writeFrontmatter(story, { status: "blocked", cause_tally: "idle:1" });
  const noFrom = readFileSync(story, "utf8");
  await initiative.reopen(ref);
  await initiative.reopen({ ...ref, storyId: "S9" });
  assert.equal(readFileSync(story, "utf8"), noFrom);
});

// What the Review agent leaves in the worktree's state.md when it fails a round.
const reviewFailed = (worktree: string) =>
  writeFileSync(
    join(worktree, ".harness", "state.md"),
    "# S1 — Demo story\n\n## Status\nreview-failed\n\n## Review findings\n* server/x.ts:12 — wrong — fix it\n- shared/y.ts:3 — bad — fix too\n",
    "utf8",
  );
const failingTest = { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "", completedAt: "2026-01-01T00:00:00Z" };

test("a failed Review round is copied into the story file with review_rounds; at the limit it is recorded before the block", async () => {
  const fx = fixture("a1");
  writeFrontmatter(fx.story, { step: "review" });
  reviewFailed(fx.worktree);
  const { api, created } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": "review" } }]);

  await loop().onTurnEnded(api, completed);

  const text = readFileSync(fx.story, "utf8");
  assert.match(text, /### Review round 1\n- server\/x\.ts:12 — wrong — fix it\n- shared\/y\.ts:3 — bad — fix too\n/);
  assert.equal(storyMeta(fx.story).review_rounds, "1");
  assert.deepEqual(created.map((agent) => agent.labels["loop-round"]), ["2"]);

  const last = fixture("a1");
  writeFrontmatter(last.story, { step: "review", round: DEFAULT_LOOP_CONFIG.reviewRounds });
  reviewFailed(last.worktree);
  const again = fakePaseo([{ id: "a1", labels: { ...last.labels, "loop-step": "review" } }]);
  await loop().onTurnEnded(again.api, completed);
  const limit = readFileSync(last.story, "utf8");
  assert.equal(storyMeta(last.story).status, "blocked");
  assert.match(limit, new RegExp(`### Review round ${DEFAULT_LOOP_CONFIG.reviewRounds}\\n- server`));
  assert.match(limit, /### Blocked\n- Review failed \d+ times/);
});

test("a PR with a failing check starts Fix CI and records the attempt and the check", async (t) => {
  t.after(() => ghPr(null));
  const fx = fixture("a1");
  writeFrontmatter(fx.story, { status: "pr-open", step: "pr", pr: 45 });
  ghPr("OPEN", [failingTest]);
  const { api, created } = fakePaseo([]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.deepEqual(created.map((agent) => agent.labels["loop-step"]), ["fix"]);
  const meta = storyMeta(fx.story);
  assert.deepEqual([meta.fix_attempts, meta.failed_checks, meta.fixed_sha], ["1", "test", "abc"]);
  assert.match(readFileSync(fx.story, "utf8"), /### CI fix attempt 1\n- failing: test\n/);
});

test("block() records its reason in the story file; a permission wait does not", async () => {
  const fx = fixture("a1");
  writeFrontmatter(fx.story, { step: "diagnose" });
  writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1\n\n## Status\ndiagnose-blocked\nCannot reproduce on main.\n", "utf8");
  const { api } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": "diagnose" } }]);
  await loop().onTurnEnded(api, completed);
  assert.match(readFileSync(fx.story, "utf8"), /### Blocked\n- Cannot reproduce on main\.\n/);

  const waiting = fixture("a1");
  const second = fakePaseo([{ id: "a1", labels: waiting.labels }]);
  await loop().onPermissionRequested(second.api, { agentId: "a1", request: { name: "Bash", title: "Run it" } } as never);
  assert.equal(storyMeta(waiting.story).status, "blocked");
  assert.doesNotMatch(readFileSync(waiting.story, "utf8"), /## Outcome/);
});

test("after merge and archive, the story file alone shows the rounds, findings, fix attempt and total", async (t) => {
  t.after(() => ghPr(null));
  const fx = fixture("a1");
  const { api, created, archived } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": "review" } }]);
  const initiative = loop();
  initiative.rememberHost(api);
  writeFrontmatter(fx.story, { step: "review" });
  reviewFailed(fx.worktree);
  await initiative.onTurnEnded(api, completed);
  assert.equal(created.length, 1);

  // Review passes in round 2 and the PR opens: `round` goes back to 1.
  writeFrontmatter(fx.story, { status: "pr-open", step: "pr", round: 1, pr: 45 });
  ghPr("OPEN", [failingTest]);
  await initiative.tick();
  assert.equal(created.at(-1)?.labels["loop-step"], "fix");

  writeFrontmatter(fx.story, { status: "pr-open", step: "pr" });
  rmSync(fx.worktree, { recursive: true });
  ghPr("MERGED");
  await initiative.tick();

  const text = readFileSync(fx.story, "utf8");
  const meta = storyMeta(fx.story);
  assert.deepEqual(
    [meta.status, meta.review_rounds, meta.fix_attempts, meta.failed_checks],
    ["merged", "1", "1", "test"],
  );
  assert.match(text, /### Review round 1\n- server\/x\.ts:12 — wrong — fix it/);
  assert.match(text, /### CI fix attempt 1\n- failing: test\n/);
  assert.match(text, /### Merged\n- 2 review rounds, 1 CI fix attempt\n/);
  assert.deepEqual(archived, ["ws1"]);
});

test("reopen gives a ci block a fresh fix budget, and puts a step block's marker back to running", async () => {
  const { root, worktree, story } = fixture("a1");
  const initiative = loop();
  const ref = { repo: root, initiative: "demo", storyId: "S1" };
  const marker = () => readMarker(readFileSync(join(worktree, ".harness", "state.md"), "utf8")).marker;

  writeFrontmatter(story, {
    status: "blocked",
    blocked_reason: "CI still failing after 2 fixes.",
    blocked_from: "pr-open",
    block_kind: "ci",
    step: "pr",
    fix_attempts: 2,
    fixed_sha: "abc123",
  });
  await initiative.reopen(ref);
  let meta = storyMeta(story);
  assert.deepEqual(
    [meta.status, meta.block_kind, meta.fix_attempts, meta.fixed_sha],
    ["pr-open", undefined, undefined, undefined],
  );

  writeFileSync(join(worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nreview-failed\nStill broken.\n", "utf8");
  writeFrontmatter(story, { status: "blocked", blocked_reason: "Review failed twice.", blocked_from: "reviewing", block_kind: "step", step: "review" });
  await initiative.reopen(ref);
  meta = storyMeta(story);
  assert.deepEqual([meta.status, meta.block_kind, marker()], ["reviewing", undefined, "review-running"]);

  // Any other kind leaves the marker alone.
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nreview-done\n", "utf8");
  writeFrontmatter(story, { status: "blocked", blocked_reason: "Could not open the PR.", blocked_from: "reviewing", block_kind: "pr" });
  await initiative.reopen(ref);
  assert.deepEqual([storyMeta(story).status, marker()], ["reviewing", "review-done"]);
});

test("a clean review-done pushes the branch and records the open PR as pr-open with ci pending", async (t) => {
  t.after(() => ghPr(null));
  ghPr("OPEN");
  const fx = reviewPassed();

  await loop().onTurnEnded(fx.api, completed);

  const meta = storyMeta(fx.story);
  assert.deepEqual([meta.status, meta.step, meta.pr, meta.ci], ["pr-open", "pr", "45", "pending"]);
  assert.equal(meta.agent, undefined);
  assert.equal(fx.git("log", "-1", "--format=%s"), "Commit remaining changes");
  assert.match(fx.git("ls-remote", "--heads", "origin", "feature/s1"), /refs\/heads\/feature\/s1/);
  assert.match(readFileSync(join(fx.worktree, ".harness", "state.md"), "utf8"), /pr-done\nhttps:\/\/pr\/45/);
});

test("coverage: opening the PR writes the story's coverage snapshot in the initiative dir", async (t) => {
  t.after(() => ghPr(null));
  ghPr("OPEN");
  const fx = reviewPassed();

  await loop().onTurnEnded(fx.api, completed);

  const file = join(fx.root, ".harness", "initiatives", "demo", "coverage", "S1.json");
  const snapshot = JSON.parse(readFileSync(file, "utf8")) as { storyId: string; base: string | null; headSha: string | null };
  assert.deepEqual([snapshot.storyId, snapshot.base, snapshot.headSha], ["S1", "origin/main", fx.git("rev-parse", "HEAD")]);
});

test("openPr writes no snapshot when the repo has verify commands, and does when it has none", async (t) => {
  t.after(() => ghPr(null));
  ghPr("OPEN");
  const snapshotFile = (fx: { root: string }) => join(fx.root, ".harness", "initiatives", "demo", "coverage", "S1.json");
  const verified = reviewPassed();
  mkdirSync(join(verified.worktree, ".orchestrator"), { recursive: true });
  writeFileSync(join(verified.worktree, ".orchestrator", "pipeline.json"), JSON.stringify({ verify: { commands: ["npm test"] } }), "utf8");
  const withRunner = createInitiativeLoop(async () => DEFAULT_LOOP_CONFIG, async () => FALLBACK_AGENT_CONFIG, noExtras, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, passingVerifyDriver());
  await withRunner.onTurnEnded(verified.api, completed);
  await withRunner.tick();
  assert.deepEqual([storyMeta(verified.story).status, existsSync(snapshotFile(verified))], ["pr-open", false]);
  const plain = reviewPassed();
  await loop().onTurnEnded(plain.api, completed);
  assert.equal(storyMeta(plain.story).status, "pr-open");
  assert.equal(existsSync(snapshotFile(plain)), true);
});

test("coverage: a snapshot that can't be written warns and leaves the story pr-open", async (t) => {
  t.after(() => ghPr(null));
  ghPr("OPEN");
  const fx = reviewPassed();
  // A file where the coverage folder should be makes the write fail.
  writeFileSync(join(fx.root, ".harness", "initiatives", "demo", "coverage"), "not a folder", "utf8");
  const warn = mock.method(console, "warn", () => {});
  t.after(() => warn.mock.restore());

  await loop().onTurnEnded(fx.api, completed);

  const meta = storyMeta(fx.story);
  assert.deepEqual([meta.status, meta.pr, meta.ci], ["pr-open", "45", "pending"]);
  assert.equal(warn.mock.calls.length, 1);
  assert.match(String(warn.mock.calls[0].arguments[0]), /coverage/i);
});

test("commits that touch .harness block the story", async (t) => {
  t.after(() => ghPr(null));
  ghPr("OPEN");
  const fx = reviewPassed();
  // A .harness file committed by hand (force past the ignore), which commitStory would never stage.
  fx.git("add", "-f", ".harness/state.md");
  fx.git("commit", "-q", "-m", "keep the working file");

  await loop().onTurnEnded(fx.api, completed);

  const meta = storyMeta(fx.story);
  assert.deepEqual([meta.status, meta.block_kind], ["blocked", "pr"]);
  assert.match(String(meta.blocked_reason), /^Could not open the PR: Refusing to push: .*\.harness\/state\.md/);
  assert.equal(fx.git("ls-remote", "--heads", "origin", "feature/s1"), "");
});

test("a PR that can't be opened blocks the story with kind pr and the reason", async (t) => {
  t.after(() => ghPr(null));
  ghPr(null);
  const fx = reviewPassed();

  await loop().onTurnEnded(fx.api, completed);

  const meta = storyMeta(fx.story);
  assert.deepEqual([meta.status, meta.block_kind], ["blocked", "pr"]);
  assert.match(meta.blocked_reason ?? "", /^Could not open the PR: /);
});

test("a PR that still can't be opened after Retry keeps one open Blocked entry and resolves nothing", async (t) => {
  t.after(() => ghPr(null));
  ghPr(null);
  const fx = reviewPassed();
  const initiative = loop();

  await initiative.onTurnEnded(fx.api, completed);
  assert.equal(storyMeta(fx.story).status, "blocked");
  // Retry puts the story back on its step; review-done is still in state.md and the PR still fails.
  writeFrontmatter(fx.story, { status: "reviewing", blocked_reason: null, blocked_from: null, blocked_at: null, block_kind: null });
  await initiative.onTurnEnded(fx.api, completed);

  assert.equal(storyMeta(fx.story).status, "blocked");
  const titles = readOutcome(readFileSync(fx.story, "utf8")).entries.map((entry) => entry.title);
  assert.deepEqual(titles, ["Blocked"]);
});

test("pr-done resolves an open Block in the story's Outcome", async (t) => {
  t.after(() => ghPr(null));
  ghPr("OPEN");
  const fx = fixture("a1");
  writeFrontmatter(fx.story, { status: "reviewing", step: "pr" });
  writeFileSync(fx.story, `${readFileSync(fx.story, "utf8")}\n## Outcome\n\n### Blocked\n- Could not open the PR: boom\n`, "utf8");
  writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\npr-done\nhttps://pr/45\n", "utf8");
  const { api } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": "pr" } }]);

  await loop().onTurnEnded(api, completed);

  const text = readFileSync(fx.story, "utf8");
  assert.equal(storyMeta(fx.story).status, "pr-open");
  assert.match(text, /### Blocked \(resolved: Open PR finished\)\n- Could not open the PR: boom/);
  assert.doesNotMatch(text, /### Blocked\n/);
});

test("pr-done with no PR yet on a tick leaves the open Blocked entry open", async (t) => {
  t.after(() => ghPr(null));
  ghPr(null);
  const fx = fixture("a1");
  writeFrontmatter(fx.story, { status: "reviewing", step: "pr" });
  writeFileSync(fx.story, `${readFileSync(fx.story, "utf8")}\n## Outcome\n\n### Blocked\n- Open PR finished but there is no open PR for feature/s1.\n`, "utf8");
  writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\npr-done\nhttps://pr/45\n", "utf8");
  const { api } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": "pr" } }]);
  const initiative = loop();
  // A turn end for an unrelated agent only hands the loop its host; the tick then sees pr-done without a turn end.
  await initiative.onTurnEnded(api, ended("other", { kind: "completed" }));

  await initiative.tick();

  const titles = readOutcome(readFileSync(fx.story, "utf8")).entries.map((entry) => entry.title);
  assert.deepEqual(titles, ["Blocked"]);
});

test("a pr step that wrote pr-done records the open PR; at turn end with no PR the story blocks", async (t) => {
  t.after(() => ghPr(null));
  const prStep = () => {
    const fx = fixture("a1");
    writeFrontmatter(fx.story, { status: "reviewing", step: "pr" });
    writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\npr-done\nhttps://pr/45\n", "utf8");
    const { api } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": "pr" } }]);
    return { ...fx, api };
  };

  ghPr("OPEN");
  const open = prStep();
  await loop().onTurnEnded(open.api, completed);
  const meta = storyMeta(open.story);
  assert.deepEqual([meta.status, meta.pr, meta.ci], ["pr-open", "45", "pending"]);

  ghPr(null);
  const none = prStep();
  await loop().onTurnEnded(none.api, completed);
  assert.deepEqual([storyMeta(none.story).status, storyMeta(none.story).block_kind], ["blocked", "pr"]);
  assert.equal(storyMeta(none.story).blocked_reason, "Open PR finished but there is no open PR for feature/s1.");
});

test("a Fix CI agent's fix-done pushes its commit to origin", async () => {
  const fx = fixture("a1");
  writeFrontmatter(fx.story, { status: "pr-open", step: "pr" });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: fx.worktree, encoding: "utf8" }).trim();
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  const origin = join(fx.root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", origin]);
  git("remote", "add", "origin", origin);
  git("commit", "-q", "--allow-empty", "-m", "start");
  git("push", "-q", "-u", "origin", "HEAD");
  const branch = git("rev-parse", "--abbrev-ref", "HEAD");
  const pushed = () => git("ls-remote", "origin", `refs/heads/${branch}`).split("\t")[0];
  const before = pushed();
  writeFileSync(join(fx.worktree, "meter.ts"), "export const meter = 1;\n", "utf8");
  writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nfix-done\nS1: Wait for the meter\n", "utf8");
  const { api } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": "fix" } }]);

  await loop().onTurnEnded(api, completed);

  assert.equal(git("log", "-1", "--format=%s"), "Wait for the meter");
  assert.notEqual(pushed(), before);
  assert.equal(pushed(), git("rev-parse", "HEAD"));
});

// The first prompt the engine creates for each step, from the default pipeline.
async function stepPrompts() {
  const impl = planDone();
  await loop().onTurnEnded(impl.api, impl.turnEnded("a1"));
  const review = implementEnded("# S1 — Demo story\n\n## Status\nimplement-done\n", {}, {});
  await review.end();
  const plan = await startNewStory();
  const diagnose = await startNewStory({ frontmatter: "track: diagnose\n" });
  return {
    plan: plan.created[0].prompt ?? "",
    diagnose: diagnose.created[0].prompt ?? "",
    implement: impl.created[0].prompt ?? "",
    review: review.created[0].prompt ?? "",
    implementMeta: storyMeta(impl.story),
  };
}

test("the engine's Implement and Review prompts carry the testing-guidelines line; Plan and Diagnose do not", async () => {
  const prompts = await stepPrompts();
  const path = ".harness/skills/testing-guidelines/SKILL.md";

  assert.ok(prompts.implement.includes(`Read the testing guidelines in \`${path}\``), prompts.implement);
  assert.ok(prompts.review.includes(`Judge every new or changed test against the testing guidelines in \`${path}\``), prompts.review);
  assert.equal(prompts.plan.includes("testing guidelines"), false);
  assert.equal(prompts.diagnose.includes("testing guidelines"), false);
});

test("the engine's Plan, Implement and Review prompts carry the kit's engineering principles; Diagnose does not", async () => {
  // Arrange: an installed plugin whose rules/engineering.md holds a marker line.
  const plugin = mkdtempSync(join(tmpdir(), "loop-principles-plugin-"));
  const home = mkdtempSync(join(tmpdir(), "loop-principles-home-"));
  const marker = "KIT-PRINCIPLES-MARKER smallest diff";
  mkdirSync(join(plugin, "skills"), { recursive: true });
  mkdirSync(join(plugin, "rules"), { recursive: true });
  writeFileSync(join(plugin, "rules", "engineering.md"), `${marker}\n`);
  writeFileSync(join(home, "config.json"), JSON.stringify({ plugins: { orchestrator: { path: plugin } } }));
  const saved = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  try {
    const prompts = await stepPrompts();

    for (const prompt of [prompts.plan, prompts.implement, prompts.review]) {
      assert.ok(prompt.includes(marker), prompt);
    }
    assert.equal(prompts.diagnose.includes(marker), false);
  } finally {
    if (saved === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = saved;
    rmSync(plugin, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("with the default pipeline the engine's Plan, Implement and Review prompts name no kit skill", async () => {
  const prompts = await stepPrompts();

  for (const prompt of [prompts.plan, prompts.implement, prompts.review]) {
    assert.doesNotMatch(prompt, /story-plan|story-impl|story-review/);
  }
  assert.match(prompts.plan, /Also use these skills: stacked-prs\./);
  // No shape reads as a feature, whose Implement loads tdd; the path needs an installed plugin, so only the name is asserted.
  assert.match(prompts.implement, /Also use these skills: tdd\b/);
  assert.doesNotMatch(prompts.review, /Also use these skills/);
  assert.match(String(prompts.implementMeta.step_skills), /^tdd\b/);
});

// A repo's light Review: the Review after an Implement step, with peer-review as the repo's Review extra.
async function reviewAfterImplement(round: number, reviewMode?: "light") {
  const fx = fixture("a1");
  execFileSync("git", ["config", "user.email", "loop@test"], { cwd: fx.worktree });
  execFileSync("git", ["config", "user.name", "Loop"], { cwd: fx.worktree });
  mkdirSync(join(fx.worktree, ".orchestrator"), { recursive: true });
  writeFileSync(
    join(fx.worktree, ".orchestrator", "pipeline.json"),
    JSON.stringify({ phases: { review: { extras: [{ name: "peer-review", source: "kit" }] } }, ...(reviewMode ? { reviewMode } : {}) }),
  );
  writeFileSync(join(fx.worktree, "meter.ts"), "export const meter = 1;\n", "utf8");
  writeFrontmatter(fx.story, { round });
  const findings = round > 1 ? "\n## Review findings\n- [x] blocking: meter.ts:1 — wrong — fix it\n" : "";
  writeFileSync(join(fx.worktree, ".harness", "state.md"), `# S1 — Demo story\n\n## Status\nimplement-done\nFix the meter\n${findings}`, "utf8");
  const labels = { ...fx.labels, "loop-round": String(round) };
  const { api, created } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  await initiative.onTurnEnded(api, ended("a1", { kind: "completed" }));
  assert.deepEqual(created.map((agent) => agent.labels["loop-step"]), ["review"]);
  const resumed = await initiative.resumePrompt(created[0].labels);
  return { prompt: created[0].prompt ?? "", resumed: resumed ?? "", meta: storyMeta(fx.story), round: created[0].labels["loop-round"] };
}

test("a repo without reviewMode keeps the full Review, with peer-review in every round", async () => {
  for (const round of [1, 2]) {
    const { prompt } = await reviewAfterImplement(round);
    assert.match(prompt, /Also use these skills: peer-review/, `round ${round}`);
    assert.match(prompt, /The full test suite, lint and build pass \(run them/, `round ${round}`);
  }
});

test("a repo's light Review keeps peer-review in round 1 and drops it, and the full checks, after", async () => {
  const first = await reviewAfterImplement(1, "light");
  assert.match(first.prompt, /Also use these skills: peer-review/);
  assert.match(first.prompt, /Run only the story's own test commands/);
  assert.doesNotMatch(first.prompt, /The full test suite, lint and build pass \(run them/);
  assert.match(first.resumed, /Run only the story's own test commands/);
  assert.equal(first.round, "1");

  const later = await reviewAfterImplement(2, "light");
  assert.equal(later.round, "2");
  assert.match(later.prompt, /check the review fixes/);
  assert.doesNotMatch(later.prompt, /Also use these skills/);
  assert.doesNotMatch(later.prompt, /Review the diff with the `peer-review` skill/);
  assert.equal(later.meta.step_skills ?? "", "");
  assert.match(later.resumed, /check the review fixes/);
  assert.doesNotMatch(later.resumed, /Also use these skills/);
});

test("grantRound refuses a story that isn't blocked at the round limit and leaves it alone", async () => {
  // Arrange: a cost-cap block, a review block for another reason, and a story that isn't blocked.
  const { host, created } = fakePaseo([]);
  const cases = [
    capBlocked("cost-cap"),
    roundBlocked({}, "Review agent ended without a verdict."),
    roundBlocked({ status: "implementing", block_kind: null, blocked_reason: null }),
  ];
  for (const fx of cases) {
    const before = readFileSync(fx.story, "utf8");
    // Act and assert: refused with an error, nothing written, no agent started.
    assert.notEqual((await fx.initiative.grantRound(host, fx.ref)).error, null);
    assert.equal(readFileSync(fx.story, "utf8"), before);
  }
  assert.equal(created.length, 0);
});

test("grantRound at the limit writes extra_rounds and starts Implement for the next round", async () => {
  // Arrange: blocked after round 3, nothing granted yet.
  const fx = roundBlocked({ round: 3 });
  const { host, created } = fakePaseo([]);

  // Act
  const result = await fx.initiative.grantRound(host, fx.ref);

  // Assert: one more round is granted, the block is gone, and Implement round 4 started.
  assert.equal(result.error, null);
  const meta = storyMeta(fx.story);
  assert.deepEqual([Number(meta.extra_rounds), meta.block_kind, meta.status === "blocked"], [1, undefined, false]);
  assert.equal(created.length, 1);
  assert.equal(created[0].labels?.["loop-step"], "implement");
  assert.equal(created[0].labels?.["loop-round"], "4");

  // A second grant on the same story adds to what was granted.
  const again = roundBlocked({ round: 4, extra_rounds: 1 });
  await again.initiative.grantRound(fakePaseo([]).host, again.ref);
  assert.equal(Number(storyMeta(again.story).extra_rounds), 2);
});

test("grantRound leaves extra_rounds as it was when the Implement start fails, so a retry counts one round", async () => {
  // Arrange: workspace creation fails, as when Paseo is down.
  const fx = roundBlocked({ round: 3, extra_rounds: 1 });
  const { host } = fakePaseo([]);
  const failing: LoopHost = { ...host, startStepAgent: async () => { throw new Error("paseo is down"); } };

  // Act
  const result = await fx.initiative.grantRound(failing, fx.ref);

  // Assert: the error comes back, the story is still blocked, and the earlier grant is the only one counted.
  assert.equal(result.error, "paseo is down");
  const meta = storyMeta(fx.story);
  assert.deepEqual([Number(meta.extra_rounds), meta.status], [1, "blocked"]);

  // A retry with Paseo back adds exactly one.
  assert.equal((await fx.initiative.grantRound(host, fx.ref)).error, null);
  assert.equal(Number(storyMeta(fx.story).extra_rounds), 2);
});

test("capInfo and roundInfo return the facts the confirm needs, and null for an unknown story", async () => {
  // Arrange
  const capped = capBlocked("cost-cap", { cost_cap_usd: 10 });
  const rounds = roundBlocked({ round: 3, extra_rounds: 1 });

  // Assert: the story's cap and the base cap; the round, its limit with the grant, and open blocking findings.
  assert.deepEqual(await capped.initiative.capInfo(capped.ref), { capUsd: 10, baseUsd: 5 });
  assert.deepEqual(await rounds.initiative.roundInfo(rounds.ref), {
    round: 3,
    limit: DEFAULT_LOOP_CONFIG.reviewRounds + 1,
    findings: ["handle the empty list"],
  });
  assert.equal(await capped.initiative.capInfo({ ...capped.ref, storyId: "S9" }), null);
  assert.equal(await rounds.initiative.roundInfo({ ...rounds.ref, storyId: "S9" }), null);
});
