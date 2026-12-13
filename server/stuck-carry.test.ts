import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ToolItem } from "../shared/exploration";
import { frontmatter } from "./harness-layout";
import { carryStuck } from "./stuck-carry";

const redRun = (name: string): ToolItem => ({
  type: "tool_call",
  status: "completed",
  detail: { type: "shell", command: ".harness/bin/brief npm test", output: `brief: exit 1\nnot ok 1 - ${name}\n# tests 5\n# fail 1` },
});

function setup(t: TestContext, withHistory: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "stuck-carry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (withHistory) {
    mkdirSync(join(dir, ".test-orchestrator"));
    const run = (status: string) => JSON.stringify({ at: "t", kind: "full", commit: null, codeHash: "h1", results: [{ testId: "a.test.ts > wobbles", status }] });
    writeFileSync(join(dir, ".test-orchestrator", "history.jsonl"), `${run("passed")}\n${run("failed")}\n`);
  }
  const file = join(dir, "story.md");
  writeFileSync(file, "---\nid: s\n---\nbody\n");
  return { dir, file };
}
const options = { step: "verify", subagents: false, stuckTurns: 99 };

test("carryStuck keeps fail_runs at 0 over three reds of a test testorch marks flaky", (t) => {
  // Arrange: the worktree's history shows `wobbles` passing and failing at one code hash.
  const { dir, file } = setup(t, true);
  const meta = { worktree: dir };
  // Act
  const result = carryStuck(file, meta, [redRun("wobbles"), redRun("wobbles"), redRun("wobbles")], options);
  // Assert
  assert.equal(result.evidence, null);
  assert.equal(frontmatter(readFileSync(file, "utf8")).fail_runs ?? "", "");
});

test("carryStuck still counts three reds of the same test when the worktree has no testorch", (t) => {
  const { dir, file } = setup(t, false);
  const result = carryStuck(file, { worktree: dir }, [redRun("wobbles"), redRun("wobbles"), redRun("wobbles")], options);
  assert.match(result.evidence ?? "", /wobbles failed 3 test runs in a row/);
  assert.equal(frontmatter(readFileSync(file, "utf8")).fail_runs, "3");
});
