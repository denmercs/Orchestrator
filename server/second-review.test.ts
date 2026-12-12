import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentProfile } from "../shared/agent-profiles";
import { changedPaths, secondReviewDecision, type SecondReviewInput } from "./second-review";

const OPUS: AgentProfile = { id: "p-opus", name: "Business - Opus", provider: "cursor", model: "claude-opus-5-5" };
const GROK: AgentProfile = { id: "p-grok", name: "Grok", provider: "cursor", model: "grok-4.7" };
const CLAUDE_SONNET: AgentProfile = { id: "p-son", name: "Sonnet", provider: "cursor", model: "claude-sonnet-5" };

// A passing-through baseline: block present, a high-risk file changed, first Review ran on Grok, Opus profile exists.
function input(over: Partial<SecondReviewInput> = {}): SecondReviewInput {
  return {
    block: { paths: ["server/**"], profile: "p-opus" },
    changed: ["server/a.ts", "docs/x.md"],
    head: "abc123",
    meta: { review_model: "cursor/grok-4.7" },
    profile: OPUS,
    ...over,
  };
}

test("secondReviewDecision", async (t) => {
  const cases: { name: string; input: SecondReviewInput; want: unknown }[] = [
    {
      name: "this turn was the second Review: recorded with HEAD and the profile name",
      input: input({ meta: { second_review: "Business - Opus", review_model: "cursor/grok-4.7" } }),
      want: { kind: "recorded", sha: "abc123", profile: "Business - Opus" },
    },
    { name: "no block: skip", input: input({ block: null }), want: { kind: "skip" } },
    { name: "no changed path matches: skip", input: input({ changed: ["docs/x.md"] }), want: { kind: "skip" } },
    {
      name: "already reviewed at this HEAD: skip",
      input: input({ meta: { second_review_sha: "abc123", review_model: "cursor/grok-4.7" } }),
      want: { kind: "skip" },
    },
    {
      name: "profile missing on this host: blocked with the exact text",
      input: input({ profile: null }),
      want: { kind: "blocked", text: "secondReview.profile p-opus isn't set up on this host" },
    },
    {
      name: "same model as the first Review: skipped with the model named",
      input: input({ profile: GROK }),
      want: { kind: "skipped", text: "same model as Review (grok-4.7)" },
    },
    {
      name: "different family: start, no warning, matched files listed",
      input: input(),
      want: { kind: "start", profile: OPUS, warn: false, matched: ["server/a.ts"] },
    },
    {
      name: "same family, different model: start with a warning",
      input: input({ profile: CLAUDE_SONNET, meta: { review_model: "cursor/claude-opus-5-5" } }),
      want: { kind: "start", profile: CLAUDE_SONNET, warn: true, matched: ["server/a.ts"] },
    },
  ];
  for (const c of cases) {
    await t.test(c.name, () => assert.deepEqual(secondReviewDecision(c.input), c.want));
  }
});

test("changedPaths lists files committed on the branch since the merge base, not later base commits or uncommitted edits", () => {
  // Arrange: main has a file; the branch adds one and edits one; main moves on; one edit stays uncommitted.
  const dir = mkdtempSync(join(tmpdir(), "second-review-"));
  try {
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    mkdirSync(join(dir, "server"));
    writeFileSync(join(dir, "server", "old.ts"), "1");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "feature");
    writeFileSync(join(dir, "server", "old.ts"), "2");
    writeFileSync(join(dir, "new.md"), "x");
    git("add", "-A");
    git("commit", "-q", "-m", "work");
    git("checkout", "-q", "main");
    writeFileSync(join(dir, "main-only.txt"), "m");
    git("add", "-A");
    git("commit", "-q", "-m", "main moves");
    git("checkout", "-q", "feature");
    writeFileSync(join(dir, "uncommitted.txt"), "u");
    // Act
    const paths = changedPaths(dir, "main");
    // Assert
    assert.deepEqual([...paths].sort(), ["new.md", "server/old.ts"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
