import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import type { RepoVerify } from "../shared/repo-pipeline";
import type { VerifyJob, VerifyRun } from "../shared/verify";
import { readStoryFiles } from "./harness-layout";
import { startStoryVerify, verifyFailureReport, type VerifyDriver } from "./verify-gate";

// Run-it proof: the job carries the story's proof from state.md, and the fix report says what a missing or failing proof needs.

const runConfig: RepoVerify = { commands: ["npm test"], timeoutMinutes: 10, scope: "warn", githubStatus: false } as RepoVerify;
const sha = "aaaa1111bbbb2222";

let root: string;
let init: { root: string; slug: string; dir: string };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "verify-gate-proof-"));
  init = { root, slug: "init", dir: join(root, "init") };
  mkdirSync(join(init.dir, "phase", "epic", "stories"), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const writeStory = (extra: string) => {
  writeFileSync(join(init.dir, "phase", "epic", "stories", "s1.md"), `---\nid: s1\nstatus: pr-open\nbranch: story/s1\nbase: origin/dev\n${extra}---\nBody\n`);
  return readStoryFiles(join(init.dir, "phase", "epic"))[0];
};
const fake = () => {
  const calls = { started: [] as VerifyJob[] };
  const driver: VerifyDriver = {
    start: async (job) => {
      calls.started.push(job);
      return { jobId: "job-1" };
    },
    read: () => ({ state: "running" }),
    finish: async () => {},
    snapshot: async () => null,
  };
  return { driver, calls };
};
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

// A story worktree whose state.md plans `files` and carries `proof` (a whole `## Proof` section, or "" for none).
const proofWorktree = (files: string[], proof: string) => {
  const worktree = join(root, "proof-wt");
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: worktree });
  writeFileSync(join(worktree, ".harness", "state.md"), `## Plan\n**Files:**\n${files.map((file) => `- \`${file}\`: change`).join("\n")}\n\n${proof}`);
  return worktree;
};
const proofSentTo = async (worktree: string) => {
  const { driver, calls } = fake();
  await startStoryVerify(driver, init, writeStory(`worktree: ${worktree}\n`), runConfig, sha);
  return calls.started[0].proof;
};

test("the job carries the story's run-it proof from state.md", async () => {
  const proof = await proofSentTo(proofWorktree(["server/x.ts"], "## Proof\n**Run:** `node bin/x.mjs --help`\n**Expect:** Usage: x\n"));
  assert.deepEqual(proof, { cmd: "node bin/x.mjs --help", expect: "Usage: x" });
});

test("a story that changes UI paths is exempt from the proof", async () => {
  const proof = await proofSentTo(proofWorktree(["web/App.tsx"], ""));
  assert.equal(proof, "exempt");
});

test("a story whose paths are all Markdown is exempt from the proof", async () => {
  const proof = await proofSentTo(proofWorktree(["docs/guide.md"], "## Proof\n**Exempt:** docs\n"));
  assert.equal(proof, "exempt");
});

test("a story with no Proof section has a missing proof (null)", async () => {
  const proof = await proofSentTo(proofWorktree(["server/x.ts"], ""));
  assert.equal(proof, null);
});

test("a self-declared exemption on a story that is neither UI nor docs-only is a missing proof", async () => {
  assert.equal(await proofSentTo(proofWorktree(["server/x.ts"], "## Proof\n**Exempt:** ui\n")), null);
  assert.equal(await proofSentTo(proofWorktree(["server/x.ts", "docs/guide.md"], "## Proof\n**Exempt:** docs\n")), null);
});

test("the Fix CI report for a missing proof says how to add a Proof section", () => {
  const run = failedRun({ commands: [{ cmd: "proof", exit: 1, ms: 0, tail: "no ## Proof in the plan", kind: "proof" }] });
  const report = verifyFailureReport(run);
  assert.match(report, /no ## Proof in the plan/);
  assert.match(report, /## Proof/);
  assert.match(report, /\*\*Run:\*\*/);
  assert.match(report, /\*\*Expect:\*\*/);
  assert.match(report, /\*\*Exempt:\*\*/);
  assert.match(report, /\.harness\/state\.md/);
});

test("the Fix CI report for a failing proof names the proof and its output", () => {
  const run = failedRun({ commands: [{ cmd: "node bin/x.mjs --help", exit: 2, ms: 5, tail: "Usage: y", kind: "proof" }] });
  const report = verifyFailureReport(run);
  assert.match(report, /proof/i);
  assert.match(report, /node bin\/x\.mjs --help/);
  assert.match(report, /Usage: y/);
});
