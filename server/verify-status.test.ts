import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import type { RepoVerify } from "../shared/repo-pipeline";
import type { VerifyRun } from "../shared/verify";
import { nodeStub } from "../test-support/platform.mjs";
import { readActivity } from "./activity-log";
import { readStoryFiles } from "./harness-layout";
import { appendVerifyRun } from "./verify-store";
import { postVerifyStatus, syncVerifyStatus } from "./verify-status";

const ghHome = mkdtempSync(join(tmpdir(), "verify-status-gh-"));
const ghCalls = join(ghHome, "calls.txt");
const ghFail = join(ghHome, "fail");
const savedGhBin = process.env.GH_BIN;
process.env.GH_BIN = nodeStub(
  ghHome,
  "gh.mjs",
  `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(ghCalls)}, JSON.stringify(process.argv.slice(2)) + "\\n");
if (fs.existsSync(${JSON.stringify(ghFail)})) { process.stderr.write("403"); process.exit(1); }
`,
);
after(() => {
  if (savedGhBin === undefined) delete process.env.GH_BIN;
  else process.env.GH_BIN = savedGhBin;
  rmSync(ghHome, { recursive: true, force: true });
});

const sha = "aaaa1111bbbb2222";
const on: RepoVerify = { commands: ["npm test"], timeoutMinutes: 10, scope: "warn", githubStatus: true, parallel: 1 };
const off: RepoVerify = { ...on, githubStatus: false };

let root: string;
let init: { root: string; slug: string; dir: string };
beforeEach(() => {
  rmSync(ghCalls, { force: true });
  rmSync(ghFail, { force: true });
  root = mkdtempSync(join(tmpdir(), "verify-status-"));
  init = { root, slug: "init", dir: join(root, "init") };
  mkdirSync(join(init.dir, "phase", "epic", "stories"), { recursive: true });
  writeFileSync(join(init.dir, "phase", "epic", "stories", "s1.md"), "---\nid: s1\nstatus: pr-open\nbranch: story/s1\n---\nBody\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const story = () => readStoryFiles(join(init.dir, "phase", "epic"))[0];
const posts = () => {
  try {
    return readFileSync(ghCalls, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
  } catch {
    return [];
  }
};
const run = (over: Partial<VerifyRun> = {}): VerifyRun => ({
  sha, tree: "t", ok: true, commands: [{ cmd: "npm test", exit: 0, ms: 5000, tail: "" }], reason: null, scope: "off",
  storyId: "s1", trigger: "new-head", base: "origin/main", at: "2026-01-01T00:00:00.000Z", ...over,
});

test("postVerifyStatus posts once, records verify_status, and skips the same state and sha", async () => {
  // Arrange/Act: the same state and sha twice; the second is skipped because verify_status already records it
  await postVerifyStatus(story(), root, sha, { state: "pending", description: "Verify running on aaaa111" });
  await postVerifyStatus(story(), root, sha, { state: "pending", description: "Verify running on aaaa111" });
  assert.equal(posts().length, 1);
  assert.deepEqual(posts()[0].slice(4), ["-f", "state=pending", "-f", "context=orchestrator/verify", "-f", "description=Verify running on aaaa111"]);
  assert.equal(story().meta.verify_status, `pending ${sha}`);
  // A new state on the same sha is a real change, so it posts
  await postVerifyStatus(story(), root, sha, { state: "success", description: "passed in 5s" });
  assert.equal(posts().length, 2);
});

test("a failing gh gives one activity warning, is recorded and is not retried", async () => {
  // Arrange: gh refuses (no permission)
  writeFileSync(ghFail, "x");
  const before = readFileSync(story().path, "utf8");
  // Act
  await postVerifyStatus(story(), root, sha, { state: "pending", description: "d" });
  await postVerifyStatus(story(), root, sha, { state: "pending", description: "d" });
  // Assert: one attempt, one warning, only verify_status changed
  assert.equal(posts().length, 1);
  const warnings = readActivity([join(init.dir, "activity.jsonl")]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].text, /orchestrator\/verify/);
  assert.equal(readFileSync(story().path, "utf8"), before.replace("---\nBody", `verify_status: pending ${sha}\n---\nBody`));
});

test("syncVerifyStatus posts the stored verdict for the head: passed, failed, couldn't run", async () => {
  const cases: [Partial<VerifyRun>, string, string][] = [
    [{}, "success", "passed in 5s"],
    [{ ok: false, commands: [{ cmd: "npm test", exit: 1, ms: 1, tail: "" }] }, "failure", "npm test exited 1"],
    [{ ok: false, commands: [], reason: "no checkout" }, "error", "Verify couldn't run: no checkout"],
  ];
  for (const [over, state, text] of cases) {
    rmSync(ghCalls, { force: true });
    writeFileSync(story().path, "---\nid: s1\nstatus: pr-open\nbranch: story/s1\n---\nBody\n");
    appendVerifyRun(init.dir, "s1", run(over));
    await syncVerifyStatus(init, story(), on, root, sha);
    assert.deepEqual(posts().map((p) => p.slice(5).join(" ")), [`state=${state} -f context=orchestrator/verify -f description=${text}`]);
  }
});

test("syncVerifyStatus posts nothing when githubStatus is false or the head has no run", async () => {
  // Arrange: a stored run for `sha`; a positive control proves the stub records
  appendVerifyRun(init.dir, "s1", run());
  await syncVerifyStatus(init, story(), on, root, sha);
  assert.equal(posts().length, 1);
  rmSync(ghCalls, { force: true });
  writeFileSync(story().path, "---\nid: s1\nstatus: pr-open\nbranch: story/s1\n---\nBody\n");
  // Act
  await syncVerifyStatus(init, story(), off, root, sha);
  await syncVerifyStatus(init, story(), on, root, "other");
  // Assert
  assert.equal(posts().length, 0);
});

test("syncVerifyStatus does not overwrite a pending status while Verify reruns on the same head", async () => {
  // Arrange: an earlier failed run at sha, a rerun now running on sha, its pending already posted
  const head = (verify: string) => `---\nid: s1\nstatus: pr-open\nbranch: story/s1\nverify: ${verify}\nverify_sha: ${sha}\nverify_status: pending ${sha}\n---\nBody\n`;
  appendVerifyRun(init.dir, "s1", run({ ok: false, commands: [{ cmd: "npm test", exit: 1, ms: 1, tail: "" }] }));
  writeFileSync(story().path, head("running"));
  // Act
  await syncVerifyStatus(init, story(), on, root, sha);
  // Assert: nothing posts while running; once finished, the verdict posts
  assert.equal(posts().length, 0);
  writeFileSync(story().path, head("failed"));
  await syncVerifyStatus(init, story(), on, root, sha);
  assert.equal(posts().length, 1);
});
