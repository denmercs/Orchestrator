import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { fakeLoopHost } from "../test-support/fake-loop-host";
import { nodeStub } from "../test-support/platform.mjs";
import type { RepoVerify } from "../shared/repo-pipeline";
import { mergeAllowed, type VerifyGate, type VerifyJob, type VerifyResult, type VerifyRun, type VerifyState } from "../shared/verify";
import { storyDecisions } from "./decision-log";
import { readStoryFiles, writeFrontmatter } from "./harness-layout";
import type { PrStatus } from "./pr-checks";
import { gateOf, ingestVerify, repoVerify, rerunVerify, startStoryVerify, verifyFailureReport, type VerifyDriver } from "./verify-gate";
import { appendVerifyRun, readVerifyRuns } from "./verify-store";
import { createContext } from "./initiative-loop/context";
import { finishFix, prMethods, recordMerged, watchPr } from "./initiative-loop/pr";

// A fake gh: `pr view` answers with whatever ghPr() last wrote; every call's arguments are logged.
const ghHome = mkdtempSync(join(tmpdir(), "verify-gh-"));
const ghReply = join(ghHome, "reply.json");
const ghCalls = join(ghHome, "calls.txt");
const savedGhBin = process.env.GH_BIN;
after(() => {
  if (savedGhBin === undefined) delete process.env.GH_BIN;
  else process.env.GH_BIN = savedGhBin;
  rmSync(ghHome, { recursive: true, force: true });
});
process.env.GH_BIN = nodeStub(
  ghHome,
  "gh.mjs",
  `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(ghCalls)}, process.argv.slice(2).join(" ") + "\\n");
if (process.argv.includes("merge")) process.exit(0);
process.stdout.write(fs.readFileSync(${JSON.stringify(ghReply)}));
`,
);

const head = "abc1234def5678";
const gate = (over: Partial<VerifyGate>): VerifyGate => ({
  configured: true,
  status: null,
  verifySha: null,
  verifiedSha: null,
  secondReview: null,
  ...over,
});

test("a repo with no verify block never blocks a merge", () => {
  // Arrange: nothing configured, nothing recorded
  const result = mergeAllowed(gate({ configured: false }), head);
  assert.deepEqual(result, { ok: true });
});

test("a head that Verify passed may merge", () => {
  const result = mergeAllowed(gate({ status: "passed", verifySha: head, verifiedSha: head }), head);
  assert.deepEqual(result, { ok: true });
});

test("a head that Verify is still running on may not merge, and the reason names the short sha", () => {
  const running = mergeAllowed(gate({ status: "running", verifySha: head }), head);
  const queued = mergeAllowed(gate({ status: "queued", verifySha: head }), head);
  assert.deepEqual(running, { ok: false, why: "Verify is running on abc1234" });
  assert.deepEqual(queued, { ok: false, why: "Verify is running on abc1234" });
});

test("a head that failed Verify may not merge", () => {
  const result = mergeAllowed(gate({ status: "failed", verifySha: head }), head);
  assert.deepEqual(result, { ok: false, why: "abc1234 failed Verify" });
});

test("a different sha being verified does not clear this head", () => {
  // Verify passed an older commit; the head moved since
  const result = mergeAllowed(gate({ status: "passed", verifySha: "9999999aaaa", verifiedSha: "9999999aaaa" }), head);
  assert.deepEqual(result, { ok: false, why: "abc1234 isn't verified yet" });
});

const pipelineIn = (content: string | null) => {
  const cwd = mkdtempSync(join(tmpdir(), "verify-gate-"));
  if (content !== null) {
    mkdirSync(join(cwd, ".orchestrator"));
    writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), content);
  }
  return cwd;
};

test("repoVerify reads the verify block with its defaults filled in", () => {
  const cwd = pipelineIn(JSON.stringify({ verify: { commands: ["npm test"] } }));
  assert.deepEqual(repoVerify(cwd), { commands: ["npm test"], timeoutMinutes: 20, scope: "strict", githubStatus: false, parallel: 1 });
});

test("repoVerify is null with no folder, no file, no verify block or a broken file", () => {
  assert.equal(repoVerify(null), null);
  assert.equal(repoVerify(pipelineIn(null)), null);
  assert.equal(repoVerify(pipelineIn(JSON.stringify({ autoMerge: true }))), null);
  assert.equal(repoVerify(pipelineIn("{broken")), null);
});

const config: RepoVerify = { commands: ["npm test"], timeoutMinutes: 20, scope: "strict", githubStatus: false, parallel: 1 };

test("gateOf reads the verify status and both shas from the story's frontmatter", () => {
  const gate = gateOf({ verify: "passed", verify_sha: head, verified_sha: head }, config);
  assert.deepEqual(gate, { configured: true, status: "passed", verifySha: head, verifiedSha: head, secondReview: null });
});

test("gateOf treats missing or unknown frontmatter as nothing recorded", () => {
  assert.deepEqual(gateOf({}, config), { configured: true, status: null, verifySha: null, verifiedSha: null, secondReview: null });
  assert.deepEqual(gateOf({ verify: "weird", verify_sha: "" }, config), { configured: true, status: null, verifySha: null, verifiedSha: null, secondReview: null });
});

test("gateOf is not configured without a verify block or without commands", () => {
  const meta = { verify: "failed", verify_sha: head };
  assert.equal(gateOf(meta, null).configured, false);
  assert.equal(gateOf(meta, { ...config, commands: [] }).configured, false);
});

// --- second Review: high-risk files changed since the second Review hold the merge ---

const secondBlock = { paths: ["server/**"], profile: "opus" };
const verified = { status: "passed", verifySha: head, verifiedSha: head } as const;

test("a stale high-risk list holds the merge and names the files", () => {
  const result = mergeAllowed(gate({ ...verified, secondReview: { stale: ["a", "b"] } }), head);
  assert.deepEqual(result, { ok: false, why: "High-risk files changed since the second Review: a, b" });
});

test("a head not yet compared with the second Review holds the merge", () => {
  const result = mergeAllowed(gate({ ...verified, secondReview: { stale: null } }), head);
  assert.deepEqual(result, { ok: false, why: "High-risk files not yet compared with the second Review" });
});

test("an empty stale list lets a verified head merge", () => {
  assert.deepEqual(mergeAllowed(gate({ ...verified, secondReview: { stale: [] } }), head), { ok: true });
});

test("the second Review holds a repo with no verify block too", () => {
  const stale = mergeAllowed(gate({ configured: false, secondReview: { stale: ["a"] } }), head);
  const clear = mergeAllowed(gate({ configured: false, secondReview: { stale: [] } }), head);
  assert.deepEqual(stale, { ok: false, why: "High-risk files changed since the second Review: a" });
  assert.deepEqual(clear, { ok: true });
});

test("Verify's reason comes before the second Review's", () => {
  const result = mergeAllowed(gate({ status: "failed", verifySha: head, secondReview: { stale: ["a"] } }), head);
  assert.deepEqual(result, { ok: false, why: "abc1234 failed Verify" });
});

test("gateOf fills secondReview only when the story has second_review_sha and the repo has the block", () => {
  const stale = { second_review_sha: "old", second_review_stale: "a, b", second_review_stale_sha: head };
  assert.deepEqual(gateOf(stale, config, secondBlock, head).secondReview, { stale: ["a", "b"] });
  assert.equal(gateOf({ ...stale, second_review_sha: "" }, config, secondBlock, head).secondReview, null);
  assert.equal(gateOf(stale, config, null, head).secondReview, null);
  assert.equal(gateOf(stale, config).secondReview, null);
});

test("gateOf reads a compared head with nothing stale as an empty list, and any other head as not compared", () => {
  const compared = { second_review_sha: "old", second_review_stale: "", second_review_stale_sha: head };
  assert.deepEqual(gateOf(compared, config, secondBlock, head).secondReview, { stale: [] });
  assert.deepEqual(gateOf({ ...compared, second_review_stale_sha: "older" }, config, secondBlock, head).secondReview, { stale: null });
  assert.deepEqual(gateOf({ second_review_sha: "old" }, config, secondBlock, head).secondReview, { stale: null });
  assert.deepEqual(gateOf(compared, config, secondBlock).secondReview, { stale: null });
});

// --- start and ingest a job, with a temp story file and a fake driver ---

const runConfig: RepoVerify = { commands: ["npm test"], timeoutMinutes: 10, scope: "warn", githubStatus: false } as RepoVerify;
const sha = "aaaa1111bbbb2222";
const okResult: VerifyResult = { sha, tree: "t", ok: true, commands: [], reason: null, scope: "off" };

let root: string;
let init: { root: string; slug: string; dir: string };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "verify-gate-"));
  init = { root, slug: "init", dir: join(root, "init") };
  mkdirSync(join(init.dir, "phase", "epic", "stories"), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const writeStory = (extra: string) => {
  writeFileSync(join(init.dir, "phase", "epic", "stories", "s1.md"), `---\nid: s1\n${/^status:/m.test(extra) ? "" : "status: pr-open\n"}branch: story/s1\nbase: origin/dev\n${extra}---\nBody\n`);
  return readStoryFiles(join(init.dir, "phase", "epic"))[0];
};
const fake = (opts: { start?: { jobId: string } | { queued: true }; state?: VerifyState; snapshot?: string | null | Error } = {}) => {
  const calls = { started: [] as VerifyJob[], finished: [] as string[], snapshots: [] as unknown[], order: [] as string[] };
  const driver: VerifyDriver = {
    start: async (job) => {
      calls.started.push(job);
      return opts.start ?? { jobId: "job-1" };
    },
    read: () => opts.state ?? { state: "running" },
    finish: async (id) => {
      calls.order.push("finish");
      calls.finished.push(id);
    },
    snapshot: async (id, snap) => {
      calls.order.push("snapshot");
      calls.snapshots.push({ id, ...snap });
      if (opts.snapshot instanceof Error) throw opts.snapshot;
      return opts.snapshot === undefined ? `coverage/${snap.storyId}.json` : opts.snapshot;
    },
  };
  return { driver, calls };
};
const storyPath = () => readStoryFiles(join(init.dir, "phase", "epic"))[0].path;
const metaOf = () => readStoryFiles(join(init.dir, "phase", "epic"))[0].meta;

test("starting Verify records running, the sha and the job, and hands the runner the story's branch and base", async () => {
  const story = writeStory("");
  const { driver, calls } = fake();
  await startStoryVerify(driver, init, story, runConfig, sha);
  assert.equal(metaOf().verify, "running");
  assert.equal(metaOf().verify_sha, sha);
  assert.equal(metaOf().verify_job, "job-1");
  assert.equal(calls.started.length, 1);
  assert.deepEqual(
    { repo: calls.started[0].repo, branch: calls.started[0].branch, base: calls.started[0].base, trigger: calls.started[0].trigger, sha: calls.started[0].sha, storyId: calls.started[0].storyId },
    { repo: root, branch: "story/s1", base: "origin/dev", trigger: "new-head", sha, storyId: "s1" },
  );
});

test("the runner locks on the initiative root while it checks out the story worktree", async () => {
  // Arrange: a story with its own worktree, so the job's repo differs from the board's root
  const worktree = join(root, "story-wt");
  mkdirSync(worktree, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: worktree });
  const story = writeStory(`worktree: ${worktree}\n`);
  const { driver, calls } = fake();
  // Act
  await startStoryVerify(driver, init, story, runConfig, sha);
  // Assert: two stories of one repo share the key, so only one runs at a time
  assert.equal(calls.started[0].repo, worktree);
  assert.equal(calls.started[0].repoKey, root);
});

test("when another run holds the repo, the story is queued with no job", async () => {
  const story = writeStory("verify_job: old\n");
  await startStoryVerify(fake({ start: { queued: true } }).driver, init, story, runConfig, sha);
  assert.equal(metaOf().verify, "queued");
  assert.equal(metaOf().verify_sha, sha);
  assert.equal(metaOf().verify_job, undefined);
});

test("a passing run is recorded and the head becomes verified", async () => {
  const story = writeStory(`verify: running\nverify_sha: ${sha}\nverify_job: job-1\nverify_lost: 1\n`);
  const { driver, calls } = fake({ state: { state: "done", result: okResult } });
  await ingestVerify(driver, init, story, runConfig);
  const meta = metaOf();
  assert.equal(meta.verify, "passed");
  assert.equal(meta.verified_sha, sha);
  assert.ok(meta.verified_at);
  assert.equal(meta.verify_lost, undefined);
  assert.deepEqual(calls.finished, ["job-1"]);
  assert.equal(readVerifyRuns(init.dir, "s1")[0].ok, true);
});

const runningMeta = `verify: running\nverify_sha: ${sha}\nverify_job: job-1\n`;

test("the node trigger reaches the job and the stored run, and the default stays new-head", async () => {
  // Arrange
  const started = fake();
  const ingested = fake({ state: { state: "done", result: okResult } });
  const plain = fake({ state: { state: "done", result: okResult } });
  // Act
  await startStoryVerify(started.driver, init, writeStory(""), runConfig, sha, "node");
  await ingestVerify(ingested.driver, init, writeStory(runningMeta), runConfig, "node");
  const nodeRun = readVerifyRuns(init.dir, "s1")[0];
  await ingestVerify(plain.driver, init, writeStory(runningMeta), runConfig);
  // Assert
  assert.equal(started.calls.started[0].trigger, "node");
  assert.equal(nodeRun.trigger, "node");
  assert.equal(readVerifyRuns(init.dir, "s1")[0].trigger, "new-head");
});

test("a passing run takes the snapshot before the checkout is finished", async () => {
  // Arrange
  const pass = fake({ state: { state: "done", result: okResult } });
  // Act
  await ingestVerify(pass.driver, init, writeStory(runningMeta), runConfig);
  // Assert
  assert.deepEqual(pass.calls.snapshots, [{ id: "job-1", initiativeDir: init.dir, storyId: "s1", base: "origin/dev" }]);
  assert.deepEqual(pass.calls.order, ["snapshot", "finish"]);
});

test("a passing run's record names the coverage snapshot file", async () => {
  // Arrange
  const pass = fake({ state: { state: "done", result: okResult } });
  // Act
  await ingestVerify(pass.driver, init, writeStory(runningMeta), runConfig);
  // Assert
  assert.equal(readVerifyRuns(init.dir, "s1")[0].coverage, "coverage/s1.json");
});

test("a failing run takes no snapshot", async () => {
  // Arrange
  const fail = fake({ state: { state: "done", result: { ...okResult, ok: false, reason: "boom" } } });
  // Act
  await ingestVerify(fail.driver, init, writeStory(runningMeta), runConfig);
  // Assert: no snapshot, and the failure was still recorded
  assert.deepEqual(fail.calls.snapshots, []);
  assert.equal(readVerifyRuns(init.dir, "s1")[0].ok, false);
});

test("a snapshot error records coverage null and still finishes the checkout", async () => {
  // Arrange
  const broken = fake({ state: { state: "done", result: okResult }, snapshot: new Error("disk full") });
  // Act
  await ingestVerify(broken.driver, init, writeStory(runningMeta), runConfig);
  // Assert
  assert.equal(readVerifyRuns(init.dir, "s1").at(-1)?.coverage, null);
  assert.deepEqual(broken.calls.finished, ["job-1"]);
});

test("a failing run is recorded as failed and keeps the earlier verified head", async () => {
  const story = writeStory(`verify: running\nverify_sha: ${sha}\nverify_job: job-1\nverified_sha: oldsha\n`);
  const { driver, calls } = fake({ state: { state: "done", result: { ...okResult, ok: false, commands: [{ cmd: "npm test", exit: 1, ms: 5, tail: "boom" }], reason: "npm test exited with 1" } } });
  await ingestVerify(driver, init, story, runConfig);
  assert.equal(metaOf().verify, "failed");
  assert.equal(metaOf().verified_sha, "oldsha");
  assert.deepEqual(calls.finished, ["job-1"]);
  assert.equal(readVerifyRuns(init.dir, "s1")[0].ok, false);
});

test("a run that could not run blocks the story as a step with its reason, not as a Verify failure Fix CI would chase", async () => {
  // Arrange: no command ran and the scope check did not fail (the checkout could not be made)
  const story = writeStory(`verify: running\nverify_sha: ${sha}\nverify_job: job-1\n`);
  const result: VerifyResult = { ...okResult, ok: false, reason: "could not make the checkout: disk full", scope: "not run" };
  const { driver, calls } = fake({ state: { state: "done", result } });

  // Act
  await ingestVerify(driver, init, story, runConfig);

  // Assert: blocked with the reason, Verify not marked failed, the job cleaned up
  const meta = metaOf();
  assert.equal(meta.status, "blocked");
  assert.equal(meta.block_kind, "step");
  assert.equal(meta.blocked_reason, "Verify couldn't run: could not make the checkout: disk full");
  assert.notEqual(meta.verify, "failed");
  assert.equal(meta.verify, undefined, "verify: running is cleared, so the chip stops saying Verifying");
  assert.equal(meta.verify_job, undefined);
  assert.deepEqual(calls.finished, ["job-1"]);

  // Run Verify again, the card's primary button, is accepted and puts the story back
  assert.deepEqual(rerunVerify(readStoryFiles(join(init.dir, "phase", "epic"))[0], runConfig), { error: null });
  assert.equal(metaOf().status, "pr-open");
});

test("a scope failure is still recorded as a failed Verify, not as a block", async () => {
  const scopeFail: VerifyResult = { ...okResult, ok: false, reason: "changed files outside its plan: a.ts", scope: { outOfScope: ["a.ts"], explained: [] } };
  const story = writeStory(`verify: running\nverify_sha: ${sha}\nverify_job: job-1\n`);
  await ingestVerify(fake({ state: { state: "done", result: scopeFail } }).driver, init, story, runConfig);
  assert.equal(metaOf().verify, "failed");
  assert.equal(metaOf().status, "pr-open");
});

test("a run still going changes nothing", async () => {
  const story = writeStory(`verify: running\nverify_sha: ${sha}\nverify_job: job-1\n`);
  const { driver, calls } = fake({ state: { state: "running" } });
  await ingestVerify(driver, init, story, runConfig);
  assert.equal(metaOf().verify, "running");
  assert.deepEqual(calls.finished, []);
});

test("a lost runner is retried once, and a second loss blocks the story", async () => {
  const story = writeStory(`verify: running\nverify_sha: ${sha}\nverify_job: job-1\n`);
  const { driver, calls } = fake({ state: { state: "lost" }, start: { jobId: "job-2" } });
  await ingestVerify(driver, init, story, runConfig);
  assert.equal(metaOf().verify_lost, "1");
  assert.equal(metaOf().verify_job, "job-2");
  assert.equal(metaOf().status, "pr-open");
  assert.equal(calls.started.length, 1);

  await ingestVerify(driver, init, readStoryFiles(join(init.dir, "phase", "epic"))[0], runConfig);
  assert.equal(metaOf().status, "blocked");
  assert.equal(metaOf().blocked_reason, "Verify couldn't run: the runner exited without a result twice");
  assert.equal(metaOf().block_kind, "step");
  assert.equal(metaOf().verify, undefined);
  assert.equal(metaOf().verify_job, undefined);
  assert.equal(calls.started.length, 1);
  assert.match(readFileSync(story.path, "utf8"), /the runner exited without a result twice/);
  assert.deepEqual(rerunVerify(readStoryFiles(join(init.dir, "phase", "epic"))[0], runConfig), { error: null });
});

test("a lost retry that comes back queued keeps its count, so the second loss still blocks", async () => {
  // Arrange: the runner was lost once and the retry found the repo busy
  const story = writeStory(`verify: running\nverify_sha: ${sha}\nverify_job: job-1\n`);
  await ingestVerify(fake({ state: { state: "lost" }, start: { queued: true } }).driver, init, story, runConfig);
  assert.equal(metaOf().verify, "queued");
  assert.equal(metaOf().verify_lost, "1");

  // Act: the next tick restarts the same head, and that runner is lost too
  const { driver } = fake({ state: { state: "lost" }, start: { jobId: "job-3" } });
  await startStoryVerify(driver, init, readStoryFiles(join(init.dir, "phase", "epic"))[0], runConfig, sha);
  assert.equal(metaOf().verify_lost, "1");
  await ingestVerify(driver, init, readStoryFiles(join(init.dir, "phase", "epic"))[0], runConfig);

  // Assert: blocked, not retried forever
  assert.equal(metaOf().status, "blocked");
  assert.equal(metaOf().blocked_reason, "Verify couldn't run: the runner exited without a result twice");
});

test("starting Verify on a new head cleans up the job that was still running on the old one", async () => {
  const story = writeStory(`verify: running\nverify_sha: ${sha}\nverify_job: job-old\nverify_lost: 1\n`);
  const { driver, calls } = fake({ start: { jobId: "job-new" } });
  await startStoryVerify(driver, init, story, runConfig, "cccc3333dddd4444");
  assert.deepEqual(calls.finished, ["job-old"]);
  assert.equal(metaOf().verify_job, "job-new");
  assert.equal(metaOf().verify_sha, "cccc3333dddd4444");
  assert.equal(metaOf().verify_lost, undefined);
});

const failedRun = (over: Partial<VerifyRun>): VerifyRun => ({
  sha,
  tree: "tree1",
  ok: false,
  commands: [],
  reason: null,
  scope: "off",
  storyId: "s1",
  trigger: "new-head",
  base: "origin/main",
  at: "2026-01-01T00:00:00.000Z",
  ...over,
});

test("the Fix CI report names the failing command, its exit code and its tail", () => {
  // Arrange: one passing command, then one that exited 2
  const run = failedRun({
    commands: [
      { cmd: "npm run typecheck", exit: 0, ms: 10, tail: "all fine" },
      { cmd: "npm test", exit: 2, ms: 20, tail: "not ok 3 - widget renders" },
    ],
  });
  const report = verifyFailureReport(run);
  assert.match(report, /npm test/);
  assert.match(report, /exit 2/);
  assert.match(report, /not ok 3 - widget renders/);
  assert.doesNotMatch(report, /all fine/);
});

test("the Fix CI report says a command timed out when it has no exit code", () => {
  const run = failedRun({ commands: [{ cmd: "npm test", exit: null, ms: 600000, tail: "still running" }] });
  const report = verifyFailureReport(run);
  assert.match(report, /npm test/);
  assert.match(report, /timed out/);
  assert.match(report, /still running/);
});

test("the Fix CI report for a scope failure lists the files and says how to fix it", () => {
  const run = failedRun({
    commands: [{ cmd: "npm test", exit: 0, ms: 5, tail: "ok" }],
    reason: "Changed files outside the plan",
    scope: { outOfScope: ["server/extra.ts", "web/other.tsx"], explained: [] },
  });
  const report = verifyFailureReport(run);
  assert.match(report, /server\/extra\.ts/);
  assert.match(report, /web\/other\.tsx/);
  assert.match(report, /revert these, or add them under `## Scope changes` with a reason/);
});

test("the Fix CI report says a note could not be read, apart from files outside the plan", () => {
  const run = failedRun({
    reason: "changed files outside its plan: a.ts; a note for c.ts under Scope changes couldn't be read",
    scope: { outOfScope: ["a.ts", "c.ts"], explained: [], unreadable: ["c.ts"] },
  });
  const report = verifyFailureReport(run);
  assert.match(report, /outside the story's plan:\n- a\.ts\n/);
  assert.doesNotMatch(report, /- c\.ts/);
  assert.match(report, /note for c\.ts under `## Scope changes` couldn't be read/);
});

test("the Fix CI report falls back to the run's reason", () => {
  const run = failedRun({ reason: "Could not check out abc1234" });
  assert.equal(verifyFailureReport(run), "Could not check out abc1234");
});

// The incident: a PR verified at head A gets a new head B with green CI. The loop must verify B before it merges.
const A = "aaaaaaa1111111";
const B = "bbbbbbb2222222";
const ghPr = (headRefOid: string) => {
  const check = { __typename: "CheckRun", name: "test", workflowName: "CI", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://gh/actions/runs/9/job/1", completedAt: "2026-10-08T12:00:00Z" };
  writeFileSync(ghReply, JSON.stringify({ number: 45, url: "https://pr/45", state: "OPEN", headRefOid, statusCheckRollup: [check], mergeable: "MERGEABLE" }));
};
const merges = () => (existsSync(ghCalls) ? readFileSync(ghCalls, "utf8").split("\n").filter((line) => line.startsWith("pr merge")) : []);

const prRepo = (pipeline: object) => {
  const worktree = join(root, "wt");
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: worktree });
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1\n\n## Status\nreview-done\n");
  mkdirSync(join(root, ".orchestrator"), { recursive: true });
  writeFileSync(join(root, ".orchestrator", "pipeline.json"), JSON.stringify(pipeline));
  writeFileSync(join(init.dir, "initiative.md"), "---\nloop: on\n---\n# Initiative: Demo\n");
  writeFileSync(
    join(init.dir, "phase", "epic", "stories", "s1.md"),
    `---\nid: s1\nstatus: pr-open\nbranch: story/s1\nbase: origin/main\nworkspace: ws1\nworktree: ${worktree}\npr: 45\nverify: passed\nverify_sha: ${A}\nverified_sha: ${A}\n---\nBody\n`,
  );
};
const verifyPipeline = { autoMerge: true, verify: { commands: ["npm test"] } };
const ctxOf = (driver?: VerifyDriver) =>
  createContext({
    readConfig: async () => DEFAULT_LOOP_CONFIG,
    readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
    readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    readInitials: async () => null,
    readAdopted: () => new Set<string>(),
    readFactoryRoot: async () => null,
    registryFile: join(root, "registry.json"),
    ...(driver ? { verify: driver } : {}),
  });
const tickOf = (driver: VerifyDriver, host: ReturnType<typeof fakeLoopHost>) => {
  const ctx = ctxOf(driver);
  return () => {
    const phaseDir = join(init.dir, "phase", "epic");
    return watchPr(ctx, host.host, DEFAULT_LOOP_CONFIG, init, phaseDir, readStoryFiles(phaseDir)[0]);
  };
};

test("a new head is verified before it merges: Verify starts at B, waits while running, then merges B once it passes", async () => {
  // Arrange: A was verified, CI is green on the new head B, autoMerge is on
  prRepo(verifyPipeline);
  rmSync(ghCalls, { force: true });
  ghPr(B);
  let state: VerifyState = { state: "running" };
  const { driver, calls } = fake();
  const tick = tickOf({ ...driver, read: () => state }, fakeLoopHost([]));

  // Act and assert: tick 1 starts Verify at B on the story's branch, and nothing merges
  await tick();
  assert.equal(calls.started.length, 1);
  assert.deepEqual([calls.started[0].sha, calls.started[0].branch], [B, "story/s1"]);
  assert.equal(metaOf().verify_sha, B);
  assert.deepEqual(merges(), []);

  // tick 2: still running, so still no merge and no second run
  await tick();
  assert.equal(calls.started.length, 1);
  assert.deepEqual(merges(), []);

  // B passes: the next tick records it and merges exactly B
  state = { state: "done", result: { ...okResult, sha: B } };
  await tick();
  assert.equal(metaOf().verified_sha, B);
  assert.deepEqual(merges(), [`pr merge 45 --merge --match-head-commit ${B}`]);
});

test("a head that fails Verify starts Fix CI with the Verify report and is never merged", async () => {
  prRepo(verifyPipeline);
  rmSync(ghCalls, { force: true });
  ghPr(B);
  let state: VerifyState = { state: "running" };
  const { driver } = fake();
  const host = fakeLoopHost([]);
  const tick = tickOf({ ...driver, read: () => state }, host);

  await tick();
  state = { state: "done", result: { ...okResult, sha: B, ok: false, commands: [{ cmd: "npm test", exit: 1, tail: "1 test failed: boom", ms: 5 }] } };
  await tick();
  await tick();

  assert.equal(metaOf().verify, "failed");
  assert.equal(metaOf().ci, "failing");
  assert.equal(host.created.length, 1);
  assert.equal(host.created[0].labels["loop-step"], "fix");
  assert.match(host.created[0].prompt ?? "", /`npm test` failed \(exit 1\)[\s\S]*1 test failed: boom/);
  assert.deepEqual(merges(), []);
});

test("a head that moves while Verify is still running on the old one gets its own run, and the old job is cleaned up", async () => {
  // Arrange: Verify is running on A (job-old) when B is pushed and CI goes green on it
  prRepo(verifyPipeline);
  rmSync(ghCalls, { force: true });
  writeFrontmatter(storyPath(), { verify: "running", verify_sha: A, verify_job: "job-old", verified_sha: null });
  ghPr(B);
  const { driver, calls } = fake({ start: { jobId: "job-new" } });

  await tickOf({ ...driver, read: () => ({ state: "running" }) }, fakeLoopHost([]))();

  assert.deepEqual(calls.finished, ["job-old"]);
  assert.deepEqual(calls.started.map((job) => job.sha), [B]);
  assert.equal(metaOf().verify_job, "job-new");
  assert.equal(metaOf().verify_sha, B);
  assert.deepEqual(merges(), []);
});

test("a queued Verify is started on the next tick, and nothing merges meanwhile", async () => {
  prRepo(verifyPipeline);
  rmSync(ghCalls, { force: true });
  writeFrontmatter(storyPath(), { verify: "queued", verify_sha: B, verify_job: null, verified_sha: null });
  ghPr(B);
  const { driver, calls } = fake({ start: { jobId: "job-9" } });

  await tickOf(driver, fakeLoopHost([]))();

  assert.deepEqual(calls.started.map((job) => job.sha), [B]);
  assert.equal(metaOf().verify, "running");
  assert.equal(metaOf().verify_job, "job-9");
  assert.deepEqual(merges(), []);
});

test("a queued scope-explained Verify keeps its trigger through the queue: the stored run carries it, and it is cleared after", async () => {
  // Arrange: Fix CI queued a re-run at B because it only explained scope
  prRepo(verifyPipeline);
  writeFrontmatter(storyPath(), { verify: "queued", verify_sha: B, verify_job: null, verified_sha: null, verify_trigger: "scope-explained" });
  ghPr(B);
  let state: VerifyState = { state: "running" };
  const { driver, calls } = fake({ start: { jobId: "job-9" } });
  const tick = tickOf({ ...driver, read: () => state }, fakeLoopHost([]));

  // Act: the queued run starts, then finishes on the next tick
  await tick();
  state = { state: "done", result: { sha: B, tree: "t", ok: true, commands: [], reason: null, scope: "off" } };
  await tick();

  // Assert: the job and the stored run both name the trigger, and the story no longer carries it
  assert.deepEqual(calls.started.map((job) => [job.sha, job.trigger]), [[B, "scope-explained"]]);
  assert.deepEqual(readVerifyRuns(init.dir, "s1").map((run) => [run.sha, run.trigger]), [[B, "scope-explained"]]);
  assert.equal(metaOf().verify_trigger ?? null, null);
});

test("a scope-explained queue for an older head does not label the run at a newer head", async () => {
  // Arrange: a re-run was queued at A, but the PR head moved to B before it started
  prRepo(verifyPipeline);
  writeFrontmatter(storyPath(), { verify: "queued", verify_sha: A, verify_job: null, verified_sha: null, verify_trigger: "scope-explained" });
  ghPr(B);
  let state: VerifyState = { state: "running" };
  const { driver, calls } = fake({ start: { jobId: "job-8" } });
  const tick = tickOf({ ...driver, read: () => state }, fakeLoopHost([]));

  // Act: Verify starts at B and finishes
  await tick();
  const started = metaOf();
  state = { state: "done", result: { sha: B, tree: "t", ok: true, commands: [], reason: null, scope: "off" } };
  await tick();

  // Assert: B's run is a plain new-head run, and the story no longer claims scope-explained
  assert.deepEqual(calls.started.map((job) => [job.sha, job.trigger]), [[B, "new-head"]]);
  assert.equal(started.verify_trigger ?? null, null);
  assert.deepEqual(readVerifyRuns(init.dir, "s1").map((run) => [run.sha, run.trigger]), [[B, "new-head"]]);
});

// Fix CI finished at A with nothing to commit: the story's Verify failed at A, and Fix CI's marker is done.
const fixedAt = (runs: Partial<VerifyRun>[]) => {
  prRepo(verifyPipeline);
  writeFileSync(join(root, "wt", ".harness", "state.md"), "# S1\n\n## Status\nfix-done\nExplained the scope\n");
  writeFrontmatter(storyPath(), { verify: "failed", verify_sha: A, verified_sha: null, fixed_sha: A, ci: "failing" });
  for (const run of runs) appendVerifyRun(init.dir, "s1", failedRun({ sha: A, ...run }));
};
const scopeRun: Partial<VerifyRun> = { commands: [{ cmd: "npm test", exit: 0, ms: 5, tail: "ok" }], reason: "Changed files outside the plan", scope: { outOfScope: ["c.ts"], explained: [] } };
const finish = () => finishFix(ctxOf(), readStoryFiles(join(init.dir, "phase", "epic"))[0], init);

test("a Fix CI that only explained scope queues Verify again at the same head, and the next ticks pass it", async () => {
  // Arrange: the scope failure at A, Fix CI wrote a note and committed nothing
  fixedAt([scopeRun]);
  ghPr(A);
  rmSync(ghCalls, { force: true });

  // Act: Fix CI finishes, then Verify starts and passes on the following ticks
  await finish();
  const queued = metaOf();
  let state: VerifyState = { state: "running" };
  const { driver, calls } = fake({ start: { jobId: "job-7" } });
  const tick = tickOf({ ...driver, read: () => state }, fakeLoopHost([]));
  await tick();
  state = { state: "done", result: { sha: A, tree: "t", ok: true, commands: [], reason: null, scope: "off" } };
  await tick();

  // Assert: it was queued at A as scope-explained, ran as that, and A is now verified
  assert.deepEqual([queued.verify, queued.verify_sha, queued.verify_trigger], ["queued", A, "scope-explained"]);
  assert.deepEqual(calls.started.map((job) => [job.sha, job.trigger]), [[A, "scope-explained"]]);
  assert.equal(metaOf().verify, "passed");
  assert.equal(metaOf().verified_sha, A);
});

test("a Fix CI that explains nothing gets one re-run at the head, and a second Fix CI turn does not queue another", async () => {
  // Arrange: scope failure at A; Fix CI commits nothing
  fixedAt([scopeRun]);
  ghPr(A);
  rmSync(ghCalls, { force: true });
  let state: VerifyState = { state: "running" };
  const { driver } = fake({ start: { jobId: "job-6" } });
  const tick = tickOf({ ...driver, read: () => state }, fakeLoopHost([]));

  // Act: first Fix CI turn queues; the re-run fails on scope again; a second Fix CI turn ends at A
  await finish();
  await tick();
  state = { state: "done", result: { sha: A, tree: "t", ok: false, commands: [{ cmd: "npm test", exit: 0, ms: 5, tail: "ok" }], reason: "Changed files outside the plan", scope: { outOfScope: ["c.ts"], explained: [] } } };
  await tick();
  writeFrontmatter(storyPath(), { fixed_sha: A });
  await finish();

  // Assert: still failed, with exactly one scope-explained run on record
  assert.equal(metaOf().verify, "failed");
  assert.equal(readVerifyRuns(init.dir, "s1").filter((run) => run.trigger === "scope-explained").length, 1);
});

test("a scope-explained run already recorded at the head is not queued again", async () => {
  // Arrange: the explained re-run already happened at A and failed on scope again
  fixedAt([scopeRun, { ...scopeRun, trigger: "scope-explained" }]);

  // Act
  await finish();

  // Assert: Verify stays failed, so Fix CI cannot loop on the same note
  assert.equal(metaOf().verify, "failed");
  assert.equal(readVerifyRuns(init.dir, "s1").length, 2);
});

test("a failing command with no commit is not re-queued: a note cannot fix it", async () => {
  // Arrange: the newest run at A failed on a command
  fixedAt([{ commands: [{ cmd: "npm test", exit: 1, ms: 5, tail: "boom" }], scope: "off" }]);

  // Act
  await finish();

  // Assert
  assert.equal(metaOf().verify, "failed");
  assert.equal(metaOf().verify_trigger ?? null, null);
});

const failingGh = (headRefOid: string) => {
  const check = { __typename: "CheckRun", name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://gh/actions/runs/9/job/1", completedAt: "2026-10-08T12:00:00Z" };
  writeFileSync(ghReply, JSON.stringify({ number: 45, url: "https://pr/45", state: "OPEN", headRefOid, statusCheckRollup: [check], mergeable: "MERGEABLE" }));
};

test("Fix CI gets the Verify report first and GitHub's failing check after it, and both are listed", async () => {
  prRepo(verifyPipeline);
  writeFrontmatter(storyPath(), { verify: "failed", verify_sha: B });
  appendVerifyRun(init.dir, "s1", failedRun({ sha: B, commands: [{ cmd: "npm test", exit: 1, ms: 5, tail: "boom in widget" }] }));
  failingGh(B);
  const host = fakeLoopHost([]);

  await tickOf(fake().driver, host)();

  const prompt = host.created[0].prompt ?? "";
  assert.match(prompt, /### Verify \(bbbbbbb\)\n`npm test` failed \(exit 1\)[\s\S]*boom in widget[\s\S]*- CI [/] lint/);
  assert.match(readFileSync(storyPath(), "utf8"), /- failing: Verify, CI [/] lint/);
});

test("Fix CI still says Verify failed when the run is missing from the record", async () => {
  prRepo(verifyPipeline);
  writeFrontmatter(storyPath(), { verify: "failed", verify_sha: B });
  ghPr(B);
  const host = fakeLoopHost([]);

  await tickOf(fake().driver, host)();

  assert.match(host.created[0].prompt ?? "", /Verify failed on bbbbbbb/);
  assert.match(readFileSync(storyPath(), "utf8"), /- failing: Verify$/m);
});

test("a repo with no verify block merges a green head as before", async () => {
  prRepo({ autoMerge: true });
  rmSync(ghCalls, { force: true });
  ghPr(B);
  const { driver, calls } = fake();

  await tickOf(driver, fakeLoopHost([]))();

  assert.equal(calls.started.length, 0);
  assert.deepEqual(merges(), [`pr merge 45 --merge --match-head-commit ${B}`]);
});

// The Merge button: the board's repo layout, so the story can be found by its ref.
const buttonOf = (pipeline: object, host = fakeLoopHost([])) => {
  init = { root, slug: "init", dir: join(root, ".harness", "initiatives", "init") };
  mkdirSync(join(init.dir, "phase", "epic", "stories"), { recursive: true });
  prRepo(pipeline);
  renameSync(join(init.dir, "phase"), join(init.dir, "phases"));
  rmSync(ghCalls, { force: true });
  const ctx = ctxOf(fake().driver);
  ctx.host = host.host;
  return { methods: prMethods(ctx), ref: { repo: root, initiative: "init", storyId: "s1" } };
};

test("the Merge button refuses a head that isn't verified, and makes no merge call", async () => {
  // Arrange: A was verified, the PR is green at B, and the repo has a verify block
  const { methods, ref } = buttonOf(verifyPipeline);
  ghPr(B);

  // Act
  const result = await methods.mergeStory(ref, B);

  // Assert: the reason names the PR and the short sha, and gh was never asked to merge
  assert.deepEqual(result, { ok: false, error: "PR #45: bbbbbbb isn't verified yet" });
  assert.deepEqual(merges(), []);
});

test("the Merge button merges a verified head, pinned to that head", async () => {
  const { methods, ref } = buttonOf(verifyPipeline);
  ghPr(A);

  const result = await methods.mergeStory(ref, A);

  assert.deepEqual(result, { ok: true, error: null });
  assert.deepEqual(merges(), [`pr merge 45 --merge --match-head-commit ${A}`]);
});

test("the Merge button in a repo with no verify block merges a green head as before", async () => {
  const { methods, ref } = buttonOf({});
  ghPr(B);

  const result = await methods.mergeStory(ref, B);

  assert.deepEqual(result, { ok: true, error: null });
  assert.deepEqual(merges(), [`pr merge 45 --merge --match-head-commit ${B}`]);
});

test("the merge confirm says whether the head is verified and which head was", async () => {
  const { methods, ref } = buttonOf(verifyPipeline);

  ghPr(A);
  const atVerified = await methods.mergeInfo(ref);
  ghPr(B);
  const atNew = await methods.mergeInfo(ref);

  assert.equal(atVerified?.verify, `Verified ${A.slice(0, 7)}`);
  assert.equal(atNew?.verify, `${B.slice(0, 7)} isn't verified yet`);
});

test("the record after a merge says whether the merged head was the verified one", async () => {
  buttonOf(verifyPipeline);
  const host = fakeLoopHost([]);
  const ctx = ctxOf();
  const story = () => readStoryFiles(join(init.dir, "phases", "epic"))[0];
  const mergedAt = (headSha: string): PrStatus => ({ state: "merged", number: 45, url: "https://pr/45", headSha, failing: [], mergedAt: "2026-10-08T12:00:00Z", mergeCommit: "m1" });

  // Act and assert: the verified head is recorded yes
  await recordMerged(ctx, host.host, init, story(), mergedAt(A));
  assert.equal(story().meta.merged_verified, "yes");

  // a different head is recorded no
  writeFileSync(story().path, readFileSync(story().path, "utf8").replace("status: merged", "status: pr-open"));
  await recordMerged(ctx, host.host, init, story(), mergedAt(B));
  assert.equal(story().meta.merged_verified, "no");
});

test("a repo that never asked for Verify gets no merged_verified record", async () => {
  buttonOf({ autoMerge: true });
  await recordMerged(ctxOf(), fakeLoopHost([]).host, init, readStoryFiles(join(init.dir, "phases", "epic"))[0], {
    state: "merged", number: 45, url: "https://pr/45", headSha: B, failing: [], mergedAt: "2026-10-08T12:00:00Z",
  });
  const meta = readStoryFiles(join(init.dir, "phases", "epic"))[0].meta;
  assert.equal(meta.status, "merged");
  assert.equal(meta.merged_verified, undefined);
});

// Run Verify again: clears a recorded verdict so the next tick starts a fresh run at the current head.
test("Run Verify again clears the verdict and the job, and keeps fix_attempts", () => {
  // Arrange: a failed run with a finished job id still on the story
  const story = writeStory("verify: failed\nverify_sha: bbbb2222\nverify_job: job-9\nverified_sha: aaaa1111\nfix_attempts: 2\n");

  // Act
  const result = rerunVerify(story, config);

  // Assert: no refusal, verify and verify_job cleared, fix_attempts untouched
  assert.deepEqual(result, { error: null });
  const meta = metaOf();
  assert.equal(meta.verify || "", "");
  assert.equal(meta.verify_job || "", "");
  assert.equal(meta.fix_attempts, "2");
  assert.equal(meta.status, "pr-open");
});

test("Run Verify again puts a story Verify blocked back to pr-open, clears the block and keeps fix_attempts", () => {
  const story = writeStory(
    "status: blocked\nblocked_from: pr-open\nblock_kind: ci\nblocked_reason: CI is still failing\nblocked_at: 2026-01-01T00:00:00Z\nverify: failed\nverify_sha: bbbb2222\nfix_attempts: 3\n",
  );

  const result = rerunVerify(story, config);

  assert.deepEqual(result, { error: null });
  const meta = metaOf();
  assert.equal(meta.status, "pr-open");
  assert.deepEqual([meta.blocked_reason || "", meta.blocked_from || "", meta.block_kind || "", meta.blocked_at || ""], ["", "", "", ""]);
  assert.equal(meta.verify || "", "");
  assert.equal(meta.fix_attempts, "3");
});

test("Run Verify again unblocks a Verify that couldn't run", () => {
  const story = writeStory("status: blocked\nblocked_from: pr-open\nblock_kind: step\nblocked_reason: Verify couldn't run: no checkout\nverify_sha: bbbb2222\n");

  assert.deepEqual(rerunVerify(story, config), { error: null });
  assert.equal(metaOf().status, "pr-open");
});

test("Run Verify again refuses a story blocked for another reason, and one with no open PR, and changes nothing", () => {
  const story = writeStory("status: blocked\nblocked_from: pr-open\nblock_kind: pr\nblocked_reason: PR #4 has conflicts\n");

  const result = rerunVerify(story, config);

  assert.deepEqual(result, { error: "s1 is blocked for another reason; retry or fix that first." });
  assert.equal(metaOf().status, "blocked");
  assert.equal(metaOf().blocked_reason, "PR #4 has conflicts");

  const early = writeStory("status: implementing\nverify: failed\n");
  assert.deepEqual(rerunVerify(early, config), { error: "s1 has no open PR." });
  assert.equal(metaOf().verify, "failed");
});

test("Run Verify again refuses while Verify is queued or running, naming the short sha, and changes nothing", () => {
  for (const state of ["queued", "running"]) {
    const story = writeStory(`verify: ${state}\nverify_sha: abc1234def5678\nverify_job: job-1\n`);

    const result = rerunVerify(story, config);

    assert.deepEqual(result, { error: "Verify is already running on abc1234" });
    assert.equal(metaOf().verify, state);
    assert.equal(metaOf().verify_job, "job-1");
  }
});

test("Run Verify again refuses a repo with no verify block", () => {
  const story = writeStory("verify: failed\nverify_sha: bbbb2222\n");

  const result = rerunVerify(story, null);

  assert.deepEqual(result, { error: "This repo has no Verify commands." });
  assert.equal(metaOf().verify, "failed");
});

test("Run Verify again through the loop clears the story on the board", async () => {
  // Arrange: a verified story in the board layout the buttons use
  const { methods, ref } = buttonOf(verifyPipeline);
  ghPr(A);

  // Act
  const result = await methods.rerunVerify(ref);

  // Assert: the record is cleared, so the head is no longer verified
  assert.deepEqual(result, { error: null });
  assert.equal(readStoryFiles(join(init.dir, "phases", "epic"))[0].meta.verify || "", "");
});

const statusPosts = () => (existsSync(ghCalls) ? readFileSync(ghCalls, "utf8").split("\n").filter((line) => line.startsWith("api -X POST")) : []);

test("starting Verify with githubStatus and an open PR posts a pending orchestrator/verify status", async () => {
  rmSync(ghCalls, { force: true });
  await startStoryVerify(fake().driver, init, writeStory("pr: 45\n"), { ...runConfig, githubStatus: true }, sha);
  assert.deepEqual(statusPosts(), [
    `api -X POST repos/{owner}/{repo}/statuses/${sha} -f state=pending -f context=orchestrator/verify -f description=Verify running on ${sha.slice(0, 7)}`,
  ]);
  assert.equal(metaOf().verify_status, `pending ${sha}`);
});

test("starting Verify posts no status without a PR or with githubStatus off", async () => {
  // Arrange: a positive control first, so a stub that never records can't pass
  rmSync(ghCalls, { force: true });
  await startStoryVerify(fake().driver, init, writeStory("pr: 45\n"), { ...runConfig, githubStatus: true }, sha);
  assert.equal(statusPosts().length, 1);
  rmSync(ghCalls, { force: true });
  // Act: no PR, then githubStatus off
  await startStoryVerify(fake().driver, init, writeStory(""), { ...runConfig, githubStatus: true }, sha);
  await startStoryVerify(fake().driver, init, writeStory("pr: 45\n"), runConfig, sha);
  // Assert
  assert.deepEqual(statusPosts(), []);
});

test("watchPr posts the stored verdict for the PR head when githubStatus is on, and nothing when it is off", async () => {
  prRepo({ autoMerge: false, verify: { commands: ["npm test"], githubStatus: true } });
  appendVerifyRun(init.dir, "s1", { sha: A, tree: "t", ok: true, commands: [{ cmd: "npm test", exit: 0, ms: 5000, tail: "" }], reason: null, scope: "off", storyId: "s1", trigger: "new-head", base: "origin/main", at: "2026-01-01T00:00:00.000Z" });
  ghPr(A);
  rmSync(ghCalls, { force: true });
  await tickOf(fake().driver, fakeLoopHost([]))();
  assert.deepEqual(statusPosts(), [`api -X POST repos/{owner}/{repo}/statuses/${A} -f state=success -f context=orchestrator/verify -f description=passed in 5s`]);

  prRepo({ autoMerge: false, verify: { commands: ["npm test"] } });
  rmSync(ghCalls, { force: true });
  await tickOf(fake().driver, fakeLoopHost([]))();
  assert.deepEqual(statusPosts(), []);
});

// --- decision lines: Verify verdict and scope ---
const decisionsOf = (kind: string) => storyDecisions(init.dir, "s1").filter((line) => line.kind === kind);
const ingest = (result: VerifyResult) => ingestVerify(fake({ state: { state: "done", result } }).driver, init, writeStory(runningMeta), runConfig);

test("a Verify verdict writes a verify line whose why names the sha, and a failure names its first failing command", async () => {
  await ingest(okResult);
  const failed: VerifyResult = { ...okResult, ok: false, commands: [{ cmd: "npm test", exit: 1, ms: 10, tail: "boom" }], reason: "npm test failed" };
  await ingest(failed);
  const [pass] = decisionsOf("verify").filter((l) => /^Verify passed/.test(l.text));
  const [fail] = decisionsOf("verify").filter((l) => /^Verify failed/.test(l.text));
  assert.ok(pass!.why!.includes("aaaa111") && fail!.why!.includes("aaaa111"), `${pass!.why} | ${fail!.why}`);
  assert.match(fail!.why!, /npm test/);
});

test("files outside the plan write one scope line that says whether they are explained; no scope check writes none", async () => {
  await ingest({ ...okResult, ok: false, reason: "outside", scope: { outOfScope: ["a.ts", "b.ts"], explained: [] } });
  const [line, ...rest] = decisionsOf("scope");
  assert.equal(rest.length, 0);
  assert.match(line!.text, /2 files outside the plan/);
  assert.match(line!.why!, /a\.ts, b\.ts.*not explained/);
  await ingest({ ...okResult, scope: { outOfScope: [], explained: ["docs/extra.md"] } });
  assert.match(decisionsOf("scope")[1]!.why!, /docs\/extra\.md.*explained/);
  await ingest(okResult);
  assert.equal(decisionsOf("scope").length, 2);
});
