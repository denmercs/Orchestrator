import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../../shared/agent-runner";
import { DEFAULT_LOOP_CONFIG } from "../../shared/initiative-loop";
import { defaultTree } from "../../shared/loop-tree";
import { DEFAULT_PHASES } from "../../shared/pipeline";
import type { LoopHost } from "../../shared/loop-host";
import type { VerifyJob, VerifyScope, VerifyState } from "../../shared/verify";
import { fakeLoopHost } from "../../test-support/fake-loop-host";
import { nodeStub } from "../../test-support/platform.mjs";
import { frontmatter, writeFrontmatter } from "../harness-layout";
import type { VerifyDriver } from "../verify-gate";
import { writeStoryTree } from "../story-tree";
import { readVerifyRuns } from "../verify-store";

// A home of this run's own: the loop's registry and a fake gh live here. gh answers `pr view` with an open PR.
const home = mkdtempSync(join(tmpdir(), "verify-node-"));
process.env.HOME = home;
const ghReply = join(home, "gh-reply.json");
const ghCreated = join(home, "gh-created.json");
const prJson = (headRefOid: string) => JSON.stringify({ number: 45, url: "https://pr/45", state: "OPEN", headRefOid, statusCheckRollup: [], mergeable: "MERGEABLE" });
// gh answers `pr view` from the reply file (none: no PR yet); `pr create` records its arguments and makes the reply appear.
process.env.GH_BIN = nodeStub(
  home,
  "gh.mjs",
  `import fs from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "pr" && args[1] === "create") {
  fs.writeFileSync(${JSON.stringify(ghCreated)}, JSON.stringify(args));
  fs.writeFileSync(${JSON.stringify(ghReply)}, fs.readFileSync(${JSON.stringify(`${ghReply}.next`)}));
  process.exit(0);
}
if (!fs.existsSync(${JSON.stringify(ghReply)})) process.exit(1);
process.stdout.write(fs.readFileSync(${JSON.stringify(ghReply)}));
`,
);
writeFileSync(ghReply, prJson("abc"), "utf8");
after(() => rmSync(home, { recursive: true, force: true }));

const { createInitiativeLoop, initiativeLoopsFile } = await import("../initiative-loop");
const registry = initiativeLoopsFile(home);

// A fake runner: the jobs it was given, and what reading a job says (set per test).
const fakeDriver = () => {
  const started: VerifyJob[] = [];
  const driver = { state: { state: "running" } as VerifyState } as VerifyDriver & { state: VerifyState };
  driver.start = async (job) => {
    started.push(job);
    return { jobId: `job-${started.length}` };
  };
  driver.read = () => driver.state;
  driver.finish = async () => {};
  driver.snapshot = async () => null;
  return { driver, started };
};

// A story whose Review just passed, in a real worktree with an unpushed change, a bare origin and no verify block.
function reviewPassed(verifyBlock: boolean) {
  const root = mkdtempSync(join(tmpdir(), "verify-node-repo-"));
  const worktree = join(root, "wt");
  const phase = join(root, ".harness", "initiatives", "demo", "phases", "1-meter");
  mkdirSync(join(phase, "stories"), { recursive: true });
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: worktree });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "demo" }));
  writeFileSync(join(root, ".harness", "initiatives", "demo", "initiative.md"), "---\nloop: on\n---\n# Initiative: Demo\n", "utf8");
  writeFileSync(join(phase, "phase.md"), "---\nphase: 1\ntitle: Meter\n---\n", "utf8");
  const story = join(phase, "stories", "01-story.md");
  writeFileSync(story, `---\nid: S1\ntitle: Demo story\nstatus: reviewing\nstep: review\nround: 1\nbranch: feature/s1\nbase: origin/main\nworkspace: ws1\nworktree: ${worktree}\nagent: a1\n---\n\n## Goal\n\nShip it.\n`, "utf8");
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nreview-done\n", "utf8");
  if (verifyBlock) {
    mkdirSync(join(worktree, ".orchestrator"), { recursive: true });
    writeFileSync(join(worktree, ".orchestrator", "pipeline.json"), JSON.stringify({ verify: { commands: ["npm test"] } }), "utf8");
  }
  mkdirSync(dirname(registry), { recursive: true });
  writeFileSync(registry, JSON.stringify([root]), "utf8");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: worktree, encoding: "utf8" }).trim();
  const origin = join(root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", origin]);
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("remote", "add", "origin", origin);
  git("checkout", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "start");
  git("push", "-q", "-u", "origin", "main");
  git("checkout", "-q", "-b", "feature/s1");
  writeFileSync(join(worktree, "meter.ts"), "export const meter = 1;\n", "utf8");
  const labels = { kind: "initiative-loop", "loop-repo": root, "loop-initiative": "demo", "loop-phase": "1-meter", "loop-story": "S1", "loop-step": "review", "loop-round": "1" };
  const bag = fakeLoopHost([{ id: "a1", labels }]);
  return { root, worktree, story, git, origin, api: bag.host, created: bag.created };
}

const completed = { agentId: "a1", outcome: { kind: "completed" } } as never;
const metaOf = (file: string) => frontmatter(readFileSync(file, "utf8"));
const loopWith = (driver: VerifyDriver) =>
  createInitiativeLoop(async () => DEFAULT_LOOP_CONFIG, async () => FALLBACK_AGENT_CONFIG, async () => ({ phases: DEFAULT_PHASES, sources: [] }), undefined, undefined, undefined, undefined, undefined, undefined, registry, undefined, undefined, driver);

test("a repo with no verify block passes Verify as skipped and opens the PR at once", async () => {
  // Arrange: Review passed, nothing configured to verify
  const fx = reviewPassed(false);
  const { driver, started } = fakeDriver();
  // Act
  await loopWith(driver).onTurnEnded(fx.api, completed);
  // Assert: skipped, no job, and the PR step ran in the same turn end
  const meta = metaOf(fx.story);
  assert.deepEqual([meta.verify, meta.status, meta.step, meta.pr], ["skipped", "pr-open", "pr", "45"]);
  assert.equal(started.length, 0);
});

test("a verify block starts a node job at the committed head, and a passing tick opens the PR at that verified head", async () => {
  // Arrange
  const fx = reviewPassed(true);
  const { driver, started } = fakeDriver();
  const initiative = loopWith(driver);
  // Act 1: the Review turn ends
  await initiative.onTurnEnded(fx.api, completed);
  // Assert 1: leftovers committed, a node job at that HEAD, the story waiting at the Verify step
  const head = fx.git("rev-parse", "HEAD");
  assert.equal(fx.git("status", "--porcelain", "--", "meter.ts"), "");
  assert.deepEqual(started.map((job) => [job.trigger, job.sha]), [["node", head]]);
  let meta = metaOf(fx.story);
  assert.deepEqual([meta.step, meta.status, meta.verify, meta.verify_sha, meta.pr], ["verify", "reviewing", "running", head, undefined]);
  // Act 2: a tick while it still runs changes nothing, then the job finishes ok
  await initiative.tick();
  assert.equal(metaOf(fx.story).step, "verify");
  driver.state = { state: "done", result: { sha: head, tree: "t", ok: true, commands: [], reason: null, scope: "off" } };
  await initiative.tick();
  // Assert 2: verified at HEAD, and the pushed head is that verified head
  meta = metaOf(fx.story);
  assert.deepEqual([meta.verify, meta.verified_sha, meta.status, meta.step, meta.pr], ["passed", head, "pr-open", "pr", "45"]);
  assert.equal(execFileSync("git", ["rev-parse", "refs/heads/feature/s1"], { cwd: fx.origin, encoding: "utf8" }).trim(), meta.verified_sha);
  assert.equal(readVerifyRuns(join(fx.root, ".harness", "initiatives", "demo"), "S1")[0].trigger, "node");
  assert.equal(started.length, 1);
});

// Leaves the worktree mid-merge: feature/s1 and a side branch both added a.txt, and `git merge` stopped on the conflict.
function leaveMidMerge(fx: ReturnType<typeof reviewPassed>) {
  fx.git("add", "meter.ts");
  fx.git("commit", "-q", "-m", "meter");
  writeFileSync(join(fx.worktree, "a.txt"), "feature\n");
  fx.git("add", "a.txt");
  fx.git("commit", "-q", "-m", "feature adds a");
  fx.git("checkout", "-q", "-b", "side", "main");
  writeFileSync(join(fx.worktree, "a.txt"), "side\n");
  fx.git("add", "a.txt");
  fx.git("commit", "-q", "-m", "side adds a");
  fx.git("checkout", "-q", "feature/s1");
  assert.throws(() => fx.git("merge", "side"));
  writeFileSync(join(fx.worktree, "later.ts"), "export const later = 1;\n", "utf8");
}

test("a worktree left mid-merge blocks Verify: nothing is committed and no job starts", async () => {
  // Arrange: Review passed, but the seat left a merge half-resolved in the worktree
  const fx = reviewPassed(true);
  leaveMidMerge(fx);
  const head = fx.git("rev-parse", "HEAD");
  const { driver, started } = fakeDriver();
  // Act
  await loopWith(driver).onTurnEnded(fx.api, completed);
  // Assert: blocked at Verify naming the file, HEAD unchanged, the leftover file not committed, no job
  const meta = metaOf(fx.story);
  assert.deepEqual([meta.status, meta.block_kind], ["blocked", "step"]);
  assert.match(meta.blocked_reason ?? "", /^Unresolved merge: .*a\.txt/);
  assert.equal(fx.git("rev-parse", "HEAD"), head);
  assert.match(fx.git("status", "--porcelain", "--", "later.ts"), /\?\? later\.ts/);
  assert.equal(started.length, 0);
});

test("a worktree left mid-merge blocks the PR step of a repo with no verify block, and pushes nothing", async () => {
  // Arrange: no verify block, so Review passing goes straight to opening the PR
  const fx = reviewPassed(false);
  leaveMidMerge(fx);
  const { driver } = fakeDriver();
  // Act
  await loopWith(driver).onTurnEnded(fx.api, completed);
  // Assert: blocked at the PR step with the reason, nothing on origin
  const meta = metaOf(fx.story);
  assert.deepEqual([meta.status, meta.block_kind], ["blocked", "pr"]);
  assert.match(meta.blocked_reason ?? "", /^Could not open the PR: Unresolved merge: .*a\.txt/);
  assert.equal(fx.git("ls-remote", "--heads", "origin", "feature/s1"), "");
});

const failing = (sha: string, tail: string, scope: VerifyScope = "off"): VerifyState => ({
  state: "done",
  result: { sha, tree: "t", ok: false, commands: [{ cmd: "npm test", exit: 1, ms: 5, tail }], reason: null, scope },
});
const mark = (fx: { worktree: string }, text: string) =>
  writeFileSync(join(fx.worktree, ".harness", "state.md"), `# S1 — Demo story\n\n## Status\n${text}\n\n## Evidence\n\n`, "utf8");
const ended = (agentId: string) => ({ agentId, outcome: { kind: "completed" } }) as never;

test("a failing Verify writes ## Verify failures, restarts Implement at round + 1, and a later pass opens the PR", async () => {
  // Arrange: Review passed, a verify block, and a runner that fails first
  const fx = reviewPassed(true);
  const { driver, started } = fakeDriver();
  const initiative = loopWith(driver);
  await initiative.onTurnEnded(fx.api, completed);
  const first = fx.git("rev-parse", "HEAD");
  // Act 1: the job finishes failed, on a command and with files outside the plan
  driver.state = failing(first, "expected 1 got 2", { outOfScope: ["extra.ts"], explained: [] });
  await initiative.tick();
  // Assert 1: the failure is on record, attempts counted, and Implement round 2 was told where to look
  let meta = metaOf(fx.story);
  const state = readFileSync(join(fx.worktree, ".harness", "state.md"), "utf8");
  assert.deepEqual([meta.verify, meta.verify_attempts, meta.round, meta.step], ["failed", "1", "2", "implement"]);
  assert.match(state, /## Verify failures\n[\s\S]*`npm test` failed \(exit 1\):\nexpected 1 got 2/);
  const implement = fx.created.find((agent) => agent.labels["loop-step"] === "implement");
  assert.equal(implement?.labels["loop-round"], "2");
  assert.match(implement?.prompt ?? "", /## Verify failures/);
  assert.doesNotMatch(implement?.prompt ?? "", /Fix every unticked line under `## Review findings`/);
  // Act 2: implement and review finish, then the second run passes
  mark(fx, "implement-done");
  await initiative.onTurnEnded(fx.api, ended("n1"));
  writeFileSync(join(fx.worktree, "fix.ts"), "export const fix = 1;\n", "utf8");
  mark(fx, "review-done");
  await initiative.onTurnEnded(fx.api, ended("n2"));
  const second = fx.git("rev-parse", "HEAD");
  assert.equal(started.length, 2);
  driver.state = { state: "done", result: { sha: second, tree: "t", ok: true, commands: [], reason: null, scope: "off" } };
  await initiative.tick();
  // Assert 2: verified at the new head, attempts cleared, PR opened
  meta = metaOf(fx.story);
  assert.deepEqual([meta.verify, meta.verified_sha, meta.verify_attempts, meta.status, meta.pr], ["passed", second, undefined, "pr-open", "45"]);
  assert.notEqual(first, second);
});

test("the Verify job carries the run-it proof from the worktree's ## Proof, and a passing run opens the PR", async () => {
  // Arrange: Review passed on a plan that wrote a proof
  const fx = reviewPassed(true);
  const { driver, started } = fakeDriver();
  const initiative = loopWith(driver);
  writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nreview-done\n\n## Proof\n**Run:** `node bin/x.mjs --help`\n**Expect:** Usage: x\n", "utf8");
  await initiative.onTurnEnded(fx.api, completed);
  const head = fx.git("rev-parse", "HEAD");
  // Assert 1: the node job was started with that proof
  assert.deepEqual(started[0].proof, { cmd: "node bin/x.mjs --help", expect: "Usage: x" });
  const rows = [
    { cmd: "npm test", exit: 0, ms: 5, tail: "" },
    { cmd: "node bin/x.mjs --help", exit: 0, ms: 5, tail: "Usage: x", kind: "proof" as const },
  ];
  driver.state = { state: "done", result: { sha: head, tree: "t", ok: true, commands: rows, reason: null, scope: "off" } };

  // Act
  await initiative.tick();

  // Assert 2: verified at the head and on to the PR
  const meta = metaOf(fx.story);
  assert.deepEqual([meta.verify, meta.verified_sha, meta.status, meta.pr], ["passed", head, "pr-open", "45"]);
});

test("a run that failed on a missing proof sends Implement back with ## Verify failures naming the proof", async () => {
  // Arrange: the plan had no proof, so the runner's proof row failed while the commands passed
  const fx = reviewPassed(true);
  const { driver } = fakeDriver();
  const initiative = loopWith(driver);
  await initiative.onTurnEnded(fx.api, completed);
  const rows = [
    { cmd: "npm test", exit: 0, ms: 5, tail: "" },
    { cmd: "proof", exit: 1, ms: 0, tail: "no ## Proof in the plan", kind: "proof" as const },
  ];
  driver.state = { state: "done", result: { sha: fx.git("rev-parse", "HEAD"), tree: "t", ok: false, commands: rows, reason: null, scope: "off" } };

  // Act
  await initiative.tick();

  // Assert: back to Implement at round 2, and the failure section says how to add the proof
  const meta = metaOf(fx.story);
  assert.deepEqual([meta.verify, meta.round, meta.step], ["failed", "2", "implement"]);
  const state = readFileSync(join(fx.worktree, ".harness", "state.md"), "utf8");
  assert.match(state, /## Verify failures\n[\s\S]*no ## Proof in the plan[\s\S]*\*\*Run:\*\*/);
  assert.doesNotMatch(state, /`npm test` failed/);
  assert.equal(fx.created.find((agent) => agent.labels["loop-step"] === "implement")?.labels["loop-round"], "2");
});

test("the out-of-scope list is what Implement is told when no command failed", async () => {
  // Arrange
  const fx = reviewPassed(true);
  const { driver } = fakeDriver();
  const initiative = loopWith(driver);
  await initiative.onTurnEnded(fx.api, completed);
  // Act: a run with every command green but a file outside the plan
  driver.state = { state: "done", result: { sha: fx.git("rev-parse", "HEAD"), tree: "t", ok: false, commands: [], reason: null, scope: { outOfScope: ["extra.ts"], explained: [] } } };
  await initiative.tick();
  // Assert
  assert.match(readFileSync(join(fx.worktree, ".harness", "state.md"), "utf8"), /## Verify failures\n[\s\S]*outside the story's plan:\n- extra\.ts/);
});

test("Verify blocks the story on its second failure", async () => {
  // Arrange: one failure already used
  const fx = reviewPassed(true);
  const { driver } = fakeDriver();
  const initiative = loopWith(driver);
  await initiative.onTurnEnded(fx.api, completed);
  driver.state = failing(fx.git("rev-parse", "HEAD"), "boom");
  await initiative.tick();
  mark(fx, "implement-done");
  await initiative.onTurnEnded(fx.api, ended("n1"));
  mark(fx, "review-done");
  await initiative.onTurnEnded(fx.api, ended("n2"));
  // Act: the second run fails too
  driver.state = failing(fx.git("rev-parse", "HEAD"), "boom again");
  await initiative.tick();
  // Assert: blocked at the step with the message, and the newest failure is the one on record
  const meta = metaOf(fx.story);
  assert.deepEqual([meta.status, meta.block_kind, meta.verify_attempts, meta.blocked_reason], ["blocked", "step", "2", "Verify failed 2 times; see ## Verify failures"]);
  const state = readFileSync(join(fx.worktree, ".harness", "state.md"), "utf8");
  assert.match(state, /boom again/);
  assert.doesNotMatch(state, /boom\n/);
});

// A loop as the plugin builds it after a reload: it learns its host from the first event the host sends (here a canceled turn, which it ignores).
const reloadedLoop = async (fx: { api: LoopHost }, driver: VerifyDriver) => {
  const initiative = loopWith(driver);
  await initiative.onTurnEnded(fx.api, { agentId: "a1", outcome: { kind: "canceled" } } as never);
  return initiative;
};
const done = (sha: string): VerifyState => ({ state: "done", result: { sha, tree: "t", ok: true, commands: [], reason: null, scope: "off" } });

test("after a reload, a story at Verify with a running job ingests that job instead of starting another", async () => {
  // Arrange: Verify started a job, then the plugin reloads: a new loop and a new runner that knows nothing of the first
  const fx = reviewPassed(true);
  await loopWith(fakeDriver().driver).onTurnEnded(fx.api, completed);
  const head = fx.git("rev-parse", "HEAD");
  assert.deepEqual([metaOf(fx.story).verify, metaOf(fx.story).verify_job], ["running", "job-1"]);
  const reloaded = fakeDriver();
  reloaded.driver.state = done(head);
  // Act
  await (await reloadedLoop(fx, reloaded.driver)).tick();
  // Assert: the old job's result was taken, the story moved on, and no second job started
  const meta = metaOf(fx.story);
  assert.deepEqual([meta.verify, meta.verified_sha, meta.status, meta.pr], ["passed", head, "pr-open", "45"]);
  assert.equal(reloaded.started.length, 0);
});

test("a queued Verify starts its job on the next tick, at the recorded commit", async () => {
  // Arrange: the story waits at Verify with its run queued behind the runner's limit
  const fx = reviewPassed(true);
  const { driver, started } = fakeDriver();
  const initiative = loopWith(driver);
  await initiative.onTurnEnded(fx.api, completed);
  const queuedAt = fx.git("rev-parse", "HEAD~1"); // not HEAD, so a restart-from-scratch could not pass by accident
  writeFrontmatter(fx.story, { verify: "queued", verify_job: null, verify_sha: queuedAt });
  started.length = 0;
  // Act
  await initiative.tick();
  // Assert: one job at that commit, and the story is running again
  assert.deepEqual(started.map((job) => [job.trigger, job.sha]), [["node", queuedAt]]);
  assert.equal(metaOf(fx.story).verify, "running");
});

for (const [status, step] of [["reviewing", "pr"], ["pr-open", "pr"]]) {
  test(`a tick leaves a story at step pr (${status}) alone: it never goes back to Verify`, async () => {
    // Arrange: the PR is being opened, or open, in a repo that has a verify block
    const fx = reviewPassed(true);
    writeFrontmatter(fx.story, { status, step, pr: status === "pr-open" ? "45" : null });
    const { driver, started } = fakeDriver();
    // Act
    await (await reloadedLoop(fx, driver)).tick();
    // Assert: no Verify job, and the step is where it was
    assert.equal(started.length, 0);
    assert.deepEqual([metaOf(fx.story).step, metaOf(fx.story).verify], [step, undefined]);
  });
}

test("Review's open non-blocking findings reach the PR body when Verify passes on a later tick", async () => {
  // Arrange: Review passes at its last round with one non-blocking line open, in a repo with a verify block; no PR yet
  const fx = reviewPassed(true);
  writeFrontmatter(fx.story, { round: DEFAULT_LOOP_CONFIG.reviewRounds });
  writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nreview-done\n\n## Review findings\n- [ ] non-blocking: meter.ts:1 — rename it\n", "utf8");
  const { driver } = fakeDriver();
  const initiative = loopWith(driver);
  rmSync(ghReply);
  writeFileSync(`${ghReply}.next`, prJson("abc"), "utf8");
  await initiative.onTurnEnded(fx.api, completed);
  assert.equal(metaOf(fx.story).step, "verify");
  // Act: the job passes on a later tick, and the PR opens
  driver.state = done(fx.git("rev-parse", "HEAD"));
  await initiative.tick();
  // Assert: the PR was created with the open line under "Not fixed in review"
  assert.equal(metaOf(fx.story).status, "pr-open");
  const args: string[] = JSON.parse(readFileSync(ghCreated, "utf8"));
  assert.match(args[args.indexOf("--body") + 1], /## Not fixed in review \(non-blocking\)\n- meter\.ts:1 — rename it/);
});

test("after the PR opens at the verified head, a tick does not verify it again", async () => {
  // Arrange: Verify passes and the PR opens; gh now reports the pushed head
  const fx = reviewPassed(true);
  const { driver, started } = fakeDriver();
  const initiative = loopWith(driver);
  await initiative.onTurnEnded(fx.api, completed);
  const head = fx.git("rev-parse", "HEAD");
  writeFileSync(ghReply, prJson(head), "utf8");
  driver.state = done(head);
  await initiative.tick();
  assert.equal(metaOf(fx.story).status, "pr-open");
  // Act: the watcher looks at the open PR
  await initiative.tick();
  // Assert: the gate saw verified_sha equal to the PR head, and no second job started
  assert.deepEqual([started.length, metaOf(fx.story).verified_sha], [1, head]);
});

test("a verify phase's own retries replaces the default: one failure blocks", async () => {
  // Arrange: a saved tree whose verify phase allows a single failure
  const fx = reviewPassed(true);
  const tree = defaultTree({ phases: DEFAULT_PHASES } as Parameters<typeof defaultTree>[0]);
  writeStoryTree(fx.worktree, { ...tree, phases: tree.phases.map((phase) => (phase.kind === "verify" ? { ...phase, retries: 1 } : phase)) });
  const { driver } = fakeDriver();
  const initiative = loopWith(driver);
  await initiative.onTurnEnded(fx.api, completed);
  // Act
  driver.state = failing(fx.git("rev-parse", "HEAD"), "boom");
  await initiative.tick();
  // Assert: blocked on the first failure, not sent back to Implement
  const meta = metaOf(fx.story);
  assert.deepEqual([meta.status, meta.verify_attempts, meta.blocked_reason], ["blocked", "1", "Verify failed 1 times; see ## Verify failures"]);
});

test("a repo with no verify block passes Verify as skipped even when the worktree is not a checkout", async () => {
  // Arrange: no verify block, and a worktree without a git checkout
  const fx = reviewPassed(false);
  rmSync(join(fx.worktree, ".git"), { recursive: true, force: true });
  const { driver } = fakeDriver();
  // Act
  await loopWith(driver).onTurnEnded(fx.api, completed);
  // Assert: Verify is skipped, not stalled; the PR step then runs (and blocks on its own terms)
  assert.equal(metaOf(fx.story).verify, "skipped");
});
