import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import type { RepoVerify } from "../shared/repo-pipeline";
import type { VerifyResult, VerifyRun } from "../shared/verify";
import type { TelemetryRow } from "./context-telemetry";
import { readStoryFiles } from "./harness-layout";
import { ingestVerify, verifyFailureReport, type VerifyDriver } from "./verify-gate";

// Lint rows: the fix report shows them, and ingest writes one `verify.lint` telemetry row for a failed one, nothing else does.

const runConfig: RepoVerify = { commands: ["npm test"], timeoutMinutes: 10, scope: "warn", githubStatus: false } as RepoVerify;
const sha = "aaaa1111bbbb2222";
const okResult: VerifyResult = { sha, tree: "t", ok: true, commands: [], reason: null, scope: "off" };

let root: string;
let init: { root: string; slug: string; dir: string };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "verify-gate-lint-"));
  init = { root, slug: "init", dir: join(root, "init") };
  mkdirSync(join(init.dir, "phase", "epic", "stories"), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const writeStory = () => {
  writeFileSync(join(init.dir, "phase", "epic", "stories", "s1.md"), `---\nid: s1\nstatus: pr-open\nbranch: story/s1\nbase: origin/dev\nverify: running\nverify_sha: ${sha}\nverify_job: job-1\n---\nBody\n`);
  return readStoryFiles(join(init.dir, "phase", "epic"))[0];
};
const metaOf = () => readStoryFiles(join(init.dir, "phase", "epic"))[0].meta;
const fake = (result: VerifyResult, record: VerifyDriver["record"]): VerifyDriver => ({
  record,
  start: async () => ({ jobId: "job-1" }),
  read: () => ({ state: "done", result }),
  finish: async () => {},
  snapshot: async () => null,
});

test("a run whose lint failed writes one verify.lint row, and a pass or a test-only failure writes none", async () => {
  // Arrange: lint failed beside a failing test; then a pass; then a test-only failure
  const lintFailed: VerifyResult = {
    ...okResult,
    ok: false,
    commands: [
      { cmd: "npx biome check", exit: 1, ms: 5, tail: "bad", kind: "lint", lintFiles: 3 },
      { cmd: "npm test", exit: 1, ms: 5, tail: "boom" },
    ],
    reason: "npx biome check exited with 1",
  };
  const testOnly: VerifyResult = { ...okResult, ok: false, commands: [{ cmd: "npx biome check", exit: 0, ms: 5, tail: "", kind: "lint", lintFiles: 3 }, { cmd: "npm test", exit: 1, ms: 5, tail: "boom" }], reason: "npm test exited with 1" };
  const rowsOf = async (result: VerifyResult) => {
    const rows: TelemetryRow[] = [];
    await ingestVerify(fake(result, async (row) => void rows.push(row)), init, writeStory(), runConfig);
    return rows;
  };
  // Act
  const failed = await rowsOf(lintFailed);
  const passed = await rowsOf(okResult);
  const tests = await rowsOf(testOnly);
  // Assert
  assert.equal(failed.length, 1);
  assert.deepEqual({ event: failed[0].event, story: failed[0].story, initiative: failed[0].initiative, lintFiles: failed[0].lintFiles }, { event: "verify.lint", story: "s1", initiative: init.slug, lintFiles: 3 });
  assert.deepEqual([passed, tests], [[], []]);
});

test("a telemetry write that fails does not fail the ingest", async () => {
  // Arrange: a failed lint run, and a driver whose record port throws
  const lintFailed: VerifyResult = { ...okResult, ok: false, commands: [{ cmd: "npx biome check", exit: 1, ms: 5, tail: "bad", kind: "lint", lintFiles: 2 }], reason: "x" };
  const driver = fake(lintFailed, async () => {
    throw new Error("disk full");
  });
  // Act
  await ingestVerify(driver, init, writeStory(), runConfig);
  // Assert: the story is still marked failed
  assert.equal(metaOf().verify, "failed");
});

test("the Fix CI report shows a failed lint row and a failed test row together", () => {
  // Arrange: lint and tests both failed in the same run
  const run: VerifyRun = {
    ...okResult,
    ok: false,
    storyId: "s1",
    trigger: "new-head",
    base: "origin/main",
    at: "2026-01-01T00:00:00.000Z",
    commands: [
      { cmd: "npx biome check", exit: 1, ms: 10, tail: "server/a.ts:3 noUnusedVariables", kind: "lint" },
      { cmd: "npm test", exit: 2, ms: 20, tail: "not ok 3 - widget renders" },
    ],
  };
  const report = verifyFailureReport(run);
  assert.match(report, /`npx biome check` failed on the changed files \(exit 1\):\nserver\/a\.ts:3 noUnusedVariables/);
  assert.match(report, /`npm test` failed \(exit 2\):\nnot ok 3 - widget renders/);
});
