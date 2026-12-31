import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { appendOutcome } from "../shared/story-outcome";
import { captureCorrections } from "./correction-capture";
import type { Classify, Observation } from "./corrections";
import type { Match } from "./correction-dedupe";
import { frontmatter, writeFrontmatter } from "./harness-layout";
import { parseNote, writeNote } from "./memory";
import { emptyNote } from "./repo-facts";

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

const seed = (slug: string, phrase: string, over: Partial<ReturnType<typeof emptyNote>> = {}) => {
  const note = emptyNote(slug, "correction", "2026-12-01");
  Object.assign(note, { status: "candidate", category: "testing", area: null, count: 1, learned_in: ["S0"], body: `${phrase}\n` }, over);
  note.extra.sources = ["finding"];
  writeNote(root, note);
};

test("a second story with the same mechanical finding activates the correction", async () => {
  await run({ worktree: null });
  assert.equal(notesIn("testing")[0].status, "candidate");
  writeFileSync(storyPath, storyText("S2"));
  await run({ story: { id: "S2", path: storyPath }, worktree: null });
  const [note] = notesIn("testing");
  assert.equal(note.status, "active");
  assert.equal(note.extra.activated_at, new Date().toISOString().slice(0, 10));
  // The blocked note has one mention and a non-mechanical source, so it stays a candidate.
  assert.equal(notesIn("scope")[0].count, 2);
  assert.equal(notesIn("scope")[0].status, "candidate");
});

test("a sixth candidate in one area expires the lowest-count, oldest note", async () => {
  const words = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"];
  const text = [{ kind: "review-failed" as const, round: 1, findings: words }].reduce(appendOutcome, `---\nid: S1\ntitle: T\nstatus: done\n---\n\n## Goal\n\nDo it.\n`);
  writeFileSync(storyPath, text);
  const many: Classify = async (batch) => ({ costUsd: 0, filings: batch.map((o) => ({ id: o.id, category: "testing", area: null, phrase: `fix ${words.find((w) => o.text.includes(w))}` })) });
  await run({ worktree: null, classify: many });
  const notes = notesIn("testing");
  assert.equal(notes.length, 6);
  assert.deepEqual(notes.filter((n) => n.status === "expired").map((n) => n.body.trim()), ["fix alpha"]);
  assert.equal(notes.filter((n) => n.status === "candidate").length, 5);
});

test("an expired note with the same phrase is not counted up", async () => {
  seed("add-a-regression-test", "add a regression test", { status: "expired" });
  await run({ worktree: null });
  const notes = notesIn("testing");
  assert.equal(notes.length, 2);
  assert.deepEqual(notes.map((n) => [n.slug, n.status, n.count]).sort(), [["add-a-regression-test", "expired", 1], ["add-a-regression-test-2", "candidate", 1]]);
});

test("a superseded (promoted) note with the same phrase is not counted up", async () => {
  seed("add-a-regression-test", "add a regression test", { status: "superseded" });
  await run({ worktree: null });
  const notes = notesIn("testing");
  assert.equal(notes.length, 2);
  assert.deepEqual(notes.map((n) => [n.slug, n.status, n.count]).sort(), [["add-a-regression-test", "superseded", 1], ["add-a-regression-test-2", "candidate", 1]]);
});

const stubMatch = (answer: string | null, calls: Parameters<Match>[0][] = [], costUsd = 0.001): Match => async (buckets) => {
  calls.push(buckets);
  return { costUsd, matches: Object.fromEntries(buckets.flatMap((b) => b.phrases.map((p) => [`${b.category}|${b.area ?? ""}|${p}`, answer]))) };
};

test("a near-duplicate in the same bucket counts up the existing note", async () => {
  seed("write-a-regression-test", "write a regression test");
  const calls: Parameters<Match>[0][] = [];
  await run({ worktree: null, match: stubMatch("write a regression test", calls) });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [{ category: "testing", area: null, phrases: ["add a regression test"], existing: ["write a regression test"] }]);
  const [note] = notesIn("testing");
  assert.equal(notesIn("testing").length, 1);
  assert.equal(note.count, 2);
  assert.deepEqual(note.learned_in, ["S0", "S1"]);
  assert.deepEqual(note.evidence, ["https://example.test/pull/9"]);
  assert.deepEqual(note.extra.sources, ["finding", "finding"]);
  assert.equal(note.status, "active");
});

test("a note in another area is not offered to the matcher, so nothing merges", async () => {
  seed("write-a-regression-test", "write a regression test", { area: "server" });
  const calls: Parameters<Match>[0][] = [];
  await run({ worktree: null, match: stubMatch("write a regression test", calls) });
  assert.equal(calls.length, 0);
  assert.equal(notesIn("testing").length, 2);
});

test("a matcher answer that is an unknown phrase leaves a new candidate", async () => {
  seed("write-a-regression-test", "write a regression test");
  await run({ worktree: null, match: stubMatch("name every file the story touches") });
  assert.equal(notesIn("testing").length, 2);
  assert.equal(notesIn("testing").find((n) => n.slug === "write-a-regression-test")?.count, 1);
});

test("a matcher answer naming a phrase from another bucket leaves a new candidate", async () => {
  seed("write-a-regression-test", "write a regression test");
  seed("avoid-any", "avoid any", { category: "types" });
  await run({ worktree: null, match: stubMatch("avoid any") });
  assert.equal(notesIn("testing").length, 2);
  assert.equal(notesIn("types").length, 1);
  assert.equal(notesIn("types")[0].count, 1);
});

test("the match call's cost is logged on success and on failure", async () => {
  seed("write-a-regression-test", "write a regression test");
  await run({ worktree: null, match: stubMatch(null, [], 0.0042) });
  assert.ok(logs.some((l) => l.includes("match spent $0.0042")));
  rmSync(join(root, ".harness/memory/corrections/testing/add-a-regression-test.md"));
  await run({ worktree: null, match: async () => { throw Object.assign(new Error("bad reply"), { costUsd: 0.0021 }); } });
  assert.ok(logs.some((l) => l.includes("match failed (spent $0.0021): bad reply")));
});

test("a matcher that throws, or no matcher, leaves a new candidate and the run goes on", async () => {
  seed("write-a-regression-test", "write a regression test");
  await run({ worktree: null, match: async () => { throw new Error("model down"); } });
  assert.equal(notesIn("testing").length, 2);
  assert.ok(logs.some((l) => l.includes("model down")));
  assert.equal(notesIn("scope").length, 1);

  rmSync(join(root, ".harness/memory/corrections/testing/add-a-regression-test.md"));
  await run({ worktree: null });
  assert.equal(notesIn("testing").length, 2);
});

test("a matcher is skipped and logged when filing left too little of the cost cap", async () => {
  seed("write-a-regression-test", "write a regression test");
  const spendy: Classify = async (batch, ctx) => ({ ...(await classify(batch, ctx)), costUsd: 0.048 });
  const calls: Parameters<Match>[0][] = [];
  await run({ worktree: null, classify: spendy, match: stubMatch("write a regression test", calls) });
  assert.equal(calls.length, 0);
  assert.ok(logs.some((l) => l.includes("match skipped")));
  assert.equal(notesIn("testing").length, 2);
});

const REPEATED = "corrections/error-handling/rethrow-caught-errors";
const seedRepeat = () => seed("rethrow-caught-errors", "rethrow caught errors", { category: "error-handling", status: "active", count: 3 });
const storyField = (field: string) => frontmatter(readFileSync(storyPath, "utf8"))[field];

test("Known mistakes: a Review finding repeating a loaded note records it as recurred on the story", async () => {
  seedRepeat();
  writeFrontmatter(storyPath, { loaded_corrections: `${REPEATED}, corrections/x/other`, recurred_corrections: "corrections/x/earlier" });
  await run();
  assert.equal(notesIn("error-handling")[0].count, 4);
  assert.equal(storyField("recurred_corrections"), `corrections/x/earlier, ${REPEATED}`);
});

test("Known mistakes: a held note that a Review finding repeats is recorded as recurred too", async () => {
  seedRepeat();
  writeFrontmatter(storyPath, { held_corrections: REPEATED });
  await run();
  assert.equal(storyField("recurred_corrections"), REPEATED);
});

test("Known mistakes: a repeat from CI only, or of a note the story did not list, records nothing", async () => {
  seedRepeat();
  seed("add-a-regression-test", "add a regression test");
  // The testing note is repeated by a non-Review source (a Review failure outcome) and is listed; the Review-repeated note is not listed.
  writeFrontmatter(storyPath, { loaded_corrections: "corrections/testing/add-a-regression-test" });
  await run();
  assert.equal(notesIn("testing").find((n) => n.slug === "add-a-regression-test")?.count, 2);
  assert.equal(notesIn("error-handling")[0].count, 4);
  assert.equal(storyField("recurred_corrections"), undefined);
});
