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
// `proofLines` is the story's `## Proof` section, written to a checkout's state.md when given.
const startedJob = async (shapeLine: string, proofLines?: string): Promise<VerifyJob> => {
  let worktreeLine = "";
  if (proofLines !== undefined) {
    const worktree = join(root, "checkout");
    mkdirSync(join(worktree, ".git"), { recursive: true });
    mkdirSync(join(worktree, ".harness"), { recursive: true });
    writeFileSync(join(worktree, ".harness", "state.md"), `## Plan\n**Files:**\n- \`server/x.ts\`\n\n## Proof\n${proofLines}\n`);
    worktreeLine = `worktree: ${worktree}\n`;
  }
  writeFileSync(join(init.dir, "phase", "epic", "stories", "s1.md"), `---\nid: s1\nstatus: pr-open\nbranch: story/s1\nbase: origin/dev\n${worktreeLine}${shapeLine}---\nBody\n`);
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

// Points the kit at a temp PASEO_HOME for one call, then puts the env back.
const withKit = async <T>(run: (skills: string) => Promise<T>): Promise<T> => {
  const home = join(root, "paseo-home");
  const skills = join(home, "plugins", "orchestrator", "id1", "checkout", "skills");
  mkdirSync(skills, { recursive: true });
  const before = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  try {
    return await run(skills);
  } finally {
    if (before === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = before;
  }
};

const benchProof = (expect: string) => `**Run:** \`node {kit}/implement/perf/scripts/bench.mjs --compare base.json\`\n**Expect:** ${expect}`;

test("a perf story's proof runs the kit's bench by its real path and must print verdict=faster", async () => {
  await withKit(async (skills) => {
    const job = await startedJob("shape: perf\n", benchProof("anything"));
    assert.deepEqual(job.proof, { cmd: `node ${JSON.stringify(skills)}/implement/perf/scripts/bench.mjs --compare base.json`, expect: "verdict=faster" });
  });
});

test("a feature story keeps its own Expect and gets {kit} expanded", async () => {
  await withKit(async (skills) => {
    const job = await startedJob("", benchProof("anything"));
    assert.deepEqual(job.proof, { cmd: `node ${JSON.stringify(skills)}/implement/perf/scripts/bench.mjs --compare base.json`, expect: "anything" });
  });
});

test("a perf story whose proof section does not parse has no proof", async () => {
  const job = await startedJob("shape: perf\n", "none written");
  assert.equal(job.proof, null);
});
