import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { appendOutcome } from "../shared/story-outcome";
import { captureCorrections } from "./correction-capture";
import type { Classify, Observation } from "./corrections";
import { parseNote } from "./memory";

let dir: string;
let root: string;
let repo: string;
let storyPath: string;
const logs: string[] = [];

const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8" });
const state = (marker: string, files: string, extra = "") => `# S1\n\n## Status\n${marker}\n\n## Plan\nDo it.\n\n**Files:**\n${files}\n${extra}`;
const commit = (text: string, message: string) => {
  mkdirSync(join(repo, ".harness"), { recursive: true });
  writeFileSync(join(repo, ".harness/state.md"), text);
  git(["add", "-A"], repo);
  git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", message], repo);
};

// One filing per source, except: a failing check files under a category that does not exist, and a plan drop files a phrase with a path.
const classify: Classify = async (batch: Observation[]) => ({
  costUsd: 0,
  filings: batch.map((o) => {
    if (o.source === "finding") return { id: o.id, category: "testing", area: null, phrase: "Add a regression test " };
    if (o.source === "ci-check") return { id: o.id, category: "bogus", area: null, phrase: "fix the lint run" };
    if (o.source === "blocked") return { id: o.id, category: "scope", area: null, phrase: "ask before using a new key" };
    if (o.source === "review-finding") return { id: o.id, category: "error-handling", area: null, phrase: "rethrow caught errors" };
    if (o.text.startsWith("plan missed")) return { id: o.id, category: "conventions", area: null, phrase: "name every file the story touches" };
    return { id: o.id, category: "conventions", area: null, phrase: "drop server/a.ts from the plan" };
  }),
});

const storyText = (id: string) =>
  [
    { kind: "review-failed" as const, round: 1, findings: ["the parser has no test"] },
    { kind: "fix" as const, attempt: 1, checks: ["lint"] },
    { kind: "blocked" as const, reason: "needs a key" },
  ].reduce(appendOutcome, `---\nid: ${id}\ntitle: Thing\nstatus: done\n---\n\n## Goal\n\nDo it.\n`);

const notesIn = (category: string) => {
  const folder = join(root, ".harness/memory/corrections", category);
  return existsSync(folder) ? readdirSync(folder).map((f) => parseNote(readFileSync(join(folder, f), "utf8"), f.replace(/\.md$/, ""))) : [];
};
const run = (over: Partial<Parameters<typeof captureCorrections>[0]> = {}) =>
  captureCorrections({ root, story: { id: "S1", path: storyPath }, worktree: repo, prUrl: "https://example.test/pull/9", classify, git, log: (l) => logs.push(l), ...over });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "capture-"));
  root = join(dir, "root");
  repo = join(dir, "repo");
  mkdirSync(root);
  mkdirSync(repo);
  logs.length = 0;
  git(["init", "-q", "-b", "main"], repo);
  commit("# base\n", "base");
  git(["checkout", "-q", "-b", "story"], repo);
  commit(state("plan-ready", "- `server/a.ts`"), "plan draft");
  commit(state("plan-done", "- `server/a.ts`"), "plan approved");
  commit(
    state("implement-done", "- `server/b.ts`", "\n## Review findings\n- [ ] server/b.ts:3 — swallows the error — rethrow\n- [ ] follow-up: rename the helper\n"),
    "final",
  );
  storyPath = join(dir, "01-thing.md");
  writeFileSync(storyPath, storyText("S1"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("a merged story files candidate notes for valid filings only", async () => {
  await run();
  const found = (c: string) => notesIn(c).map((n) => [n.status, n.category, n.count, n.body.split("\n")[0], n.learned_in, n.evidence, n.extra.sources]);
  assert.deepEqual(found("testing"), [["candidate", "testing", 1, "add a regression test", ["S1"], ["https://example.test/pull/9"], ["finding"]]]);
  assert.deepEqual(found("scope")[0].slice(0, 4), ["candidate", "scope", 1, "ask before using a new key"]);
  assert.deepEqual(found("error-handling")[0].slice(-1), [["review-finding"]]);
  assert.deepEqual(found("conventions")[0].slice(-1), [["plan"]]);
  // Nothing for the unknown category, the phrase with a path, or the follow-up line.
  assert.equal(existsSync(join(root, ".harness/memory/corrections/bogus")), false);
  assert.equal(readdirSync(join(root, ".harness/memory/corrections")).sort().join(), "conventions,error-handling,scope,testing");
  assert.equal(notesIn("conventions").length, 1);
  assert.ok(logs.some((l) => l.includes("bogus")));
  assert.ok(!JSON.stringify(readdirSync(join(root, ".harness/memory/corrections/error-handling"))).includes("rename"));
});

test("with no worktree it captures from the story file alone", async () => {
  await run({ worktree: null });
  assert.equal(readdirSync(join(root, ".harness/memory/corrections")).sort().join(), "scope,testing");
  assert.ok(logs.some((l) => l.includes("no worktree")));
});

test("an exact match counts up instead of overwriting", async () => {
  await run({ worktree: null });
  writeFileSync(storyPath, storyText("S2"));
  await run({ story: { id: "S2", path: storyPath }, worktree: null, prUrl: "https://example.test/pull/10" });
  const [note] = notesIn("testing");
  assert.equal(notesIn("testing").length, 1);
  assert.equal(note.count, 2);
  assert.deepEqual(note.learned_in, ["S1", "S2"]);
  assert.deepEqual(note.evidence, ["https://example.test/pull/9", "https://example.test/pull/10"]);
  assert.deepEqual(note.extra.sources, ["finding", "finding"]);
});
