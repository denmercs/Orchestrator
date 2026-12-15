import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { fakeLoopHost } from "../test-support/fake-loop-host";
import { nodeStub } from "../test-support/platform.mjs";
import { readStoryFiles, writeFrontmatter } from "./harness-layout";
import { createContext } from "./initiative-loop/context";
import { prMethods, watchPr } from "./initiative-loop/pr";
import { highRiskChanged } from "./verify-gate";

const home = mkdtempSync(join(tmpdir(), "second-review-gate-"));
const origin = join(home, "origin.git");
const repo = join(home, "work");
after(() => rmSync(home, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
const lines = (overrides: Record<number, string> = {}) =>
  Array.from({ length: 12 }, (_, i) => overrides[i + 1] ?? `line ${i + 1}`).join("\n") + "\n";
const put = (file: string, text: string) => {
  mkdirSync(join(repo, file, ".."), { recursive: true });
  writeFileSync(join(repo, file), text);
};
const commit = (message: string) => {
  git(repo, "add", "-A");
  git(repo, "commit", "-m", message);
  return git(repo, "rev-parse", "HEAD");
};

const paths = ["src/auth/**"];
let reviewed = "";

before(() => {
  git(home, "init", "--bare", "-b", "main", origin);
  git(home, "clone", origin, repo);
  git(repo, "checkout", "-b", "main");
  put("src/auth/login.ts", lines());
  put("docs/notes.md", lines());
  commit("base");
  git(repo, "push", "origin", "main");
  git(repo, "checkout", "-b", "story");
  put("src/auth/login.ts", lines({ 2: "story change" }));
  reviewed = commit("story work");
});

// The first test commits a fix on `story`; put the branch back even when its assertion fails.
afterEach(() => {
  if (git(repo, "rev-parse", "--abbrev-ref", "HEAD") === "story" && git(repo, "log", "-1", "--format=%s") === "fix") git(repo, "reset", "--hard", reviewed);
});

test("a fix commit that changes the story's lines in a high-risk file lists that file", () => {
  // Arrange: a fix after the second Review edits the same story line again.
  put("src/auth/login.ts", lines({ 2: "story change, fixed" }));
  const head = commit("fix");
  // Act
  const changed = highRiskChanged({ repo, base: "main", reviewedSha: reviewed, headSha: head, paths });
  // Assert
  assert.deepEqual(changed, ["src/auth/login.ts"]);
});

test("a merge from main that changes other lines of the same file lists nothing", () => {
  // Arrange: main moves another line of the file, and the story merges it.
  git(repo, "checkout", "main");
  put("src/auth/login.ts", lines({ 11: "main change" }));
  commit("main moves");
  git(repo, "push", "origin", "main");
  git(repo, "checkout", "story");
  git(repo, "merge", "--no-edit", "main");
  const head = git(repo, "rev-parse", "HEAD");
  git(repo, "fetch", "origin", "main");
  // Act
  const changed = highRiskChanged({ repo, base: "main", reviewedSha: reviewed, headSha: head, paths });
  // Assert: the head really differs from the reviewed one, yet the story's own patch is the same.
  assert.notEqual(head, reviewed);
  assert.deepEqual(changed, []);
});

test("a change outside the high-risk globs lists nothing", () => {
  // Arrange: the fix only touches a file the globs don't cover.
  const before = git(repo, "rev-parse", "HEAD");
  put("docs/notes.md", lines({ 3: "doc edit" }));
  const head = commit("docs fix");
  // Act
  const changed = highRiskChanged({ repo, base: "main", reviewedSha: before, headSha: head, paths });
  // Assert
  assert.deepEqual(changed, []);
});

test("a high-risk file the story stopped changing is listed", () => {
  // Arrange: the story's edit of login.ts is undone, so the file differs in the reviewed patch only.
  const reviewedHere = git(repo, "rev-parse", "HEAD");
  put("src/auth/login.ts", lines({ 11: "main change" }));
  const head = commit("revert story change");
  // Act
  const changed = highRiskChanged({ repo, base: "main", reviewedSha: reviewedHere, headSha: head, paths });
  // Assert
  assert.deepEqual(changed, ["src/auth/login.ts"]);
});

// --- watchPr and mergeStory with a fake gh and a real repo ---

const gh = join(home, "gh");
mkdirSync(gh, { recursive: true });
const ghReply = join(gh, "reply.json");
const ghCalls = join(gh, "calls.txt");
const savedGhBin = process.env.GH_BIN;
after(() => {
  if (savedGhBin === undefined) delete process.env.GH_BIN;
  else process.env.GH_BIN = savedGhBin;
});
process.env.GH_BIN = nodeStub(
  gh,
  "gh.mjs",
  `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(ghCalls)}, process.argv.slice(2).join(" ") + "\\n");
if (process.argv.includes("merge")) process.exit(0);
process.stdout.write(fs.readFileSync(${JSON.stringify(ghReply)}));
`,
);
const ghPr = (headRefOid: string) => {
  const check = { __typename: "CheckRun", name: "test", workflowName: "CI", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://gh/actions/runs/9/job/1", completedAt: "2026-10-08T12:00:00Z" };
  writeFileSync(ghReply, JSON.stringify({ number: 45, url: "https://pr/45", state: "OPEN", headRefOid, statusCheckRollup: [check], mergeable: "MERGEABLE" }));
};
const merges = () => (existsSync(ghCalls) ? readFileSync(ghCalls, "utf8").split("\n").filter((line) => line.startsWith("pr merge")) : []);

// A story whose worktree is the real repo, with a second Review at `reviewed` and the PR open at the head.
let seq = 0;
let initDir = "";
const setup = (extra = "") => {
  seq += 1;
  const root = join(home, `init-${seq}`);
  initDir = join(root, ".harness", "initiatives", "init");
  mkdirSync(join(initDir, "phases", "epic", "stories"), { recursive: true });
  mkdirSync(join(root, ".orchestrator"), { recursive: true });
  writeFileSync(join(root, ".orchestrator", "pipeline.json"), JSON.stringify({ autoMerge: true, secondReview: { paths, profile: "opus" } }));
  writeFileSync(join(initDir, "initiative.md"), "---\nloop: on\n---\n# Initiative: Demo\n");
  writeFileSync(
    join(initDir, "phases", "epic", "stories", "s1.md"),
    `---\nid: s1\nstatus: pr-open\nbranch: story/t${seq}\nbase: origin/main\nworkspace: ws1\nworktree: ${repo}\npr: 45\nsecond_review_sha: ${reviewed}\n${extra}---\nBody\n`,
  );
  rmSync(ghCalls, { force: true });
  return { root, ref: { repo: root, initiative: "init", storyId: "s1" }, branch: `story/t${seq}` };
};
// A head on top of the reviewed sha that edits the story's line again, pushed to origin under the story's branch.
const fixedHead = (branch: string) => {
  git(repo, "checkout", "-q", "-B", `scratch-${seq}`, reviewed);
  put("src/auth/login.ts", lines({ 2: `story change, fixed ${seq}` }));
  const head = commit(`fix ${seq}`);
  git(repo, "push", "origin", `${head}:refs/heads/${branch}`);
  return head;
};
const metaOf = () => readStoryFiles(join(initDir, "phases", "epic"))[0].meta;
const activity = () => (existsSync(join(initDir, "activity.jsonl")) ? readFileSync(join(initDir, "activity.jsonl"), "utf8").split("\n").filter(Boolean) : []);
// The "Loop is holding PR #45" lines, parsed.
const holdLines = () => activity().map((line) => JSON.parse(line) as { kind: string; by: string; text: string; why: string }).filter((entry) => entry.text === "Loop is holding PR #45 for s1");
const ctxOf = () =>
  createContext({
    readConfig: async () => DEFAULT_LOOP_CONFIG,
    readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
    readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    readInitials: async () => null,
    readAdopted: () => new Set<string>(),
    readFactoryRoot: async () => null,
    registryFile: join(home, "registry.json"),
  });
const tick = (ctx: ReturnType<typeof ctxOf>, root: string) => {
  const phaseDir = join(initDir, "phases", "epic");
  return watchPr(ctx, fakeLoopHost([]).host, DEFAULT_LOOP_CONFIG, { root, slug: "init", dir: initDir }, phaseDir, readStoryFiles(phaseDir)[0]);
};

test("watchPr compares the head once, records the changed files, and does not auto-merge a green head", async () => {
  // Arrange: green PR at a head that changes the story's high-risk lines after the second Review, autoMerge on
  const { root, branch } = setup();
  const head = fixedHead(branch);
  ghPr(head);
  const ctx = ctxOf();

  // Act
  await tick(ctx, root);

  // Assert: the stale file and the compared head are recorded, nothing merged, and one hold line says why
  assert.equal(metaOf().second_review_stale, "src/auth/login.ts");
  assert.equal(metaOf().second_review_stale_sha, head);
  assert.deepEqual(merges(), []);
  assert.equal(holdLines().length, 1);
  assert.equal(holdLines()[0].kind, "merge");
  assert.equal(holdLines()[0].by, "policy");
  assert.match(holdLines()[0].why, /src\/auth\/login\.ts/);

  // Act: the second tick, with git unable to run (no origin) - a recompare would fail and log
  git(repo, "remote", "rename", "origin", "gone");
  try {
    await tick(ctx, root);
  } finally {
    git(repo, "remote", "rename", "gone", "origin");
  }

  // Assert: the head wasn't compared again (no error logged), the record stands, the merge is still held and no second hold line is added
  assert.equal(holdLines().length, 1);
  assert.equal(activity().length, 1);
  assert.equal(metaOf().second_review_stale_sha, head);
  assert.deepEqual(merges(), []);
});

test("watchPr merges a green head whose high-risk files did not change since the second Review", async () => {
  // Arrange: the head is the reviewed commit itself, so nothing is stale
  const { root, branch } = setup();
  git(repo, "push", "origin", `${reviewed}:refs/heads/${branch}`);
  ghPr(reviewed);

  // Act
  await tick(ctxOf(), root);

  // Assert: compared, empty list, merged pinned to that head
  assert.equal(metaOf().second_review_stale_sha, reviewed);
  assert.equal(metaOf().second_review_stale ?? "", "");
  assert.deepEqual(merges(), [`pr merge 45 --merge --match-head-commit ${reviewed}`]);
});

test("a git failure leaves the head uncompared, logs the error once and holds the merge", async () => {
  // Arrange: the head was never pushed, so fetching the story's branch from origin fails
  const { root } = setup();
  git(repo, "checkout", "-q", "-B", `scratch-${seq}`, reviewed);
  put("src/auth/login.ts", lines({ 2: "never pushed" }));
  const head = commit("unpushed");
  ghPr(head);

  // Act: two ticks at the same failing head
  const ctx = ctxOf();
  await tick(ctx, root);
  await tick(ctx, root);

  // Assert
  assert.equal(metaOf().second_review_stale_sha, undefined);
  assert.equal(activity().length, 2);
  assert.match(activity()[0], /Second Review check couldn't compare/);
  assert.equal(holdLines().length, 1);
  assert.match(holdLines()[0].why, /not yet compared/);
  assert.deepEqual(merges(), []);
});

test("a new reason for the same held PR writes a second hold line, once each", async () => {
  // Arrange: the head isn't pushed yet, so the first tick can't compare it
  const { root, branch } = setup();
  git(repo, "checkout", "-q", "-B", `scratch-${seq}`, reviewed);
  put("src/auth/login.ts", lines({ 2: `late push ${seq}` }));
  const head = commit("late push");
  ghPr(head);
  const ctx = ctxOf();
  await tick(ctx, root);
  assert.equal(holdLines().length, 1);
  assert.match(holdLines()[0].why, /not yet compared/);

  // Act: the branch is pushed, so the next tick compares the head and finds the stale file; a third tick repeats nothing
  git(repo, "push", "origin", `${head}:refs/heads/${branch}`);
  await tick(ctx, root);
  await tick(ctx, root);

  // Assert: one line per reason, the second naming the changed file
  assert.equal(holdLines().length, 2);
  assert.match(holdLines()[1].why, /src\/auth\/login\.ts/);
  assert.notEqual(holdLines()[0].why, holdLines()[1].why);
});

test("mergeStory refuses a head with changed high-risk files, naming them, and an uncompared head", async () => {
  // Arrange: one story whose head was compared and is stale
  const { ref } = setup();
  const head = fixedHead(`story/t${seq}`);
  ghPr(head);
  const host = fakeLoopHost([]);
  const ctx = ctxOf();
  ctx.host = host.host;
  const methods = prMethods(ctx);
  writeFrontmatter(join(initDir, "phases", "epic", "stories", "s1.md"), { second_review_stale: "src/auth/login.ts", second_review_stale_sha: head });

  // Act and assert: refused with the reason, no merge call
  assert.deepEqual(await methods.mergeStory(ref, head), { ok: false, error: "PR #45: High-risk files changed since the second Review: src/auth/login.ts" });
  assert.deepEqual(merges(), []);

  // The same head with no comparison on record is held too
  writeFrontmatter(join(initDir, "phases", "epic", "stories", "s1.md"), { second_review_stale_sha: null });
  const uncompared = await methods.mergeStory(ref, head);
  assert.equal(uncompared.ok, false);
  assert.match(uncompared.error ?? "", /not yet compared/);
  assert.deepEqual(merges(), []);
});

test("a recheck's findings are dropped when a newer head is compared", async () => {
  // Arrange: findings recorded for an older head, then a new head lands
  const { root, branch } = setup("second_review_findings: 2\nsecond_review_recheck_sha: abc1234\n");
  const head = fixedHead(branch);
  ghPr(head);

  // Act
  await tick(ctxOf(), root);

  // Assert
  assert.equal(metaOf().second_review_stale_sha, head);
  assert.equal(metaOf().second_review_findings, undefined);
});

test("the merge confirm names a second Review hold even when the repo has no verify block", async () => {
  // Arrange
  const { ref } = setup();
  const head = fixedHead(`story/t${seq}`);
  ghPr(head);
  const ctx = ctxOf();
  ctx.host = fakeLoopHost([]).host;
  writeFrontmatter(join(initDir, "phases", "epic", "stories", "s1.md"), { second_review_stale: "src/auth/login.ts", second_review_stale_sha: head });

  // Act
  const info = await prMethods(ctx).mergeInfo(ref);

  // Assert
  assert.equal(info?.verify, "High-risk files changed since the second Review: src/auth/login.ts");
});
