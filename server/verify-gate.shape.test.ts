import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import type { RepoVerify } from "../shared/repo-pipeline";
import type { VerifyJob } from "../shared/verify";
import { readStoryFiles } from "./harness-layout";
import { startStoryVerify, type VerifyDriver } from "./verify-gate";

const runConfig: RepoVerify = { commands: ["npm test"], timeoutMinutes: 10, scope: "warn", githubStatus: false } as RepoVerify;
const sha = "aaaa1111bbbb2222";

let root: string;
let init: { root: string; slug: string; dir: string };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "verify-gate-shape-"));
  init = { root, slug: "init", dir: join(root, "init") };
  mkdirSync(join(init.dir, "phase", "epic", "stories"), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

// Writes one pr-open story, with a `shape:` line only when asked, and returns the job Verify starts for it.
const startedJob = async (shapeLine: string): Promise<VerifyJob> => {
  writeFileSync(join(init.dir, "phase", "epic", "stories", "s1.md"), `---\nid: s1\nstatus: pr-open\nbranch: story/s1\nbase: origin/dev\n${shapeLine}---\nBody\n`);
  const started: VerifyJob[] = [];
  const driver: VerifyDriver = {
    start: async (job) => {
      started.push(job);
      return { jobId: "job-1" };
    },
    read: () => ({ state: "running" }),
    finish: async () => {},
    snapshot: async () => null,
  };
  await startStoryVerify(driver, init, readStoryFiles(join(init.dir, "phase", "epic"))[0], runConfig, sha);
  assert.equal(started.length, 1);
  return started[0];
};

test("a refactor story's Verify job carries the refactor checks", async () => {
  const job = await startedJob("shape: refactor\n");
  assert.deepEqual(job.checks, ["tests-pinned", "no-growth"]);
});

test("a feature story's Verify job carries no checks key at all", async () => {
  const job = await startedJob("");
  assert.equal("checks" in job, false);
  assert.equal(job.storyId, "s1");
});
