// Corpus rows: one per Review round to replay. Failed rounds first, then as many first-pass controls, most recent first.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { corpusRows, main, storyBody } from "./corpus.mjs";

const review = (initiative, story, round, createdAt) => ({ initiative, story, step: "review", round, createdAt });
const commit = (oid, committedDate, parent, parentDate) => ({ oid, committedDate, parent, parentDate });
const key = (story) => `init/${story}`;

const stories = [
  { initiative: "init", id: "S1", title: "First story", body: "## Goal\nDo it." },
  { initiative: "init", id: "S2" },
  { initiative: "init", id: "S3" },
  { initiative: "init", id: "S4" },
];
const agents = [
  review("init", "S1", 1, "2026-10-01T10:00:00Z"),
  review("init", "S1", 2, "2026-10-01T12:00:00Z"),
  review("init", "S2", 1, "2026-10-02T10:00:00Z"),
  review("init", "S3", 1, "2026-10-03T10:00:00Z"),
  review("init", "S4", 1, "2026-10-04T10:00:00Z"),
  { initiative: "init", story: "S1", step: "implement", round: null, createdAt: "2026-10-01T08:00:00Z" },
];
const prCommits = {
  [key("S1")]: [
    commit("a1", "2026-10-01T08:30:00Z", "base1", "2026-09-30T17:00:00Z"),
    commit("a2", "2026-10-01T09:30:00Z"),
    commit("a3", "2026-10-01T11:00:00Z"),
  ],
  [key("S2")]: [commit("b1", "2026-10-02T08:00:00Z", "base2", "2026-10-01T20:00:00Z"), commit("b2", "2026-10-02T09:00:00Z")],
  [key("S3")]: [commit("c1", "2026-10-03T08:00:00Z", "base3", "2026-10-02T20:00:00Z")],
  [key("S4")]: [commit("d1", "2026-10-04T08:00:00Z", "base4", "2026-10-03T20:00:00Z")],
};
const findingsByRound = { [key("S1")]: { 1: ["server/a.ts:1 — missing test"] } };
const plans = { [key("S1")]: { plan: "the plan", cycles: "- [x] Cycle 1" } };

test("a failed row for the round-1-failed story: commit before the Review, base, asOf, findings, plan", () => {
  const rows = corpusRows({ stories, agents, prCommits, findingsByRound, plans, controls: 0 });
  assert.deepEqual(rows, [
    {
      initiative: "init",
      story: "S1",
      title: "First story",
      body: "## Goal\nDo it.",
      round: 1,
      kind: "failed",
      commit: "a2",
      base: "base1",
      asOf: "2026-09-30T17:00:00Z",
      findings: ["server/a.ts:1 — missing test"],
      plan: "the plan",
      cycles: "- [x] Cycle 1",
    },
  ]);
});

test("controls are first-pass Reviews, most recent first, as many as failed rounds by default", () => {
  const rows = corpusRows({ stories, agents, prCommits, findingsByRound, plans });
  assert.deepEqual(rows.map((r) => [r.story, r.round, r.kind]), [["S1", 1, "failed"], ["S4", 1, "control"]]);
  const control = rows[1];
  assert.equal(control.commit, "d1");
  assert.equal(control.base, "base4");
  assert.deepEqual(control.findings, []);
  assert.equal(control.plan, "");
  assert.equal(control.cycles, "");
});

test("a controls option overrides the count", () => {
  const rows = corpusRows({ stories, agents, prCommits, findingsByRound, plans, controls: 5 });
  assert.deepEqual(rows.filter((r) => r.kind === "control").map((r) => r.story), ["S4", "S3", "S2", "S1"]);
});

test("a story's last round of several is a final-pass control; first-pass controls say so", () => {
  const rows = corpusRows({ stories, agents, prCommits, findingsByRound, plans, controls: 5 });
  assert.deepEqual(
    rows.map((r) => [r.story, r.round, r.kind, r.source]),
    [["S1", 1, "failed", undefined], ["S4", 1, "control", "first-pass"], ["S3", 1, "control", "first-pass"], ["S2", 1, "control", "first-pass"], ["S1", 2, "control", "final-pass"]],
  );
  assert.equal(rows[4].commit, "a3");
});

test("a round with recorded findings is never a control, first or final", () => {
  const found = { ...findingsByRound, [key("S1")]: { 1: ["x"], 2: ["y"] }, [key("S4")]: { 1: ["z"] } };
  const rows = corpusRows({ stories, agents, prCommits, findingsByRound: found, plans, controls: 5 });
  assert.deepEqual(rows.filter((r) => r.kind === "control").map((r) => [r.story, r.round]), [["S3", 1], ["S2", 1]]);
});

test("a story with no PR commits is skipped", () => {
  const rows = corpusRows({ stories, agents, prCommits: { ...prCommits, [key("S1")]: [] }, findingsByRound, plans, controls: 0 });
  assert.deepEqual(rows, []);
});

test("asOf is the base's date, not the first PR commit's", () => {
  const [row] = corpusRows({ stories, agents, prCommits, findingsByRound, plans, controls: 0 });
  assert.equal(row.asOf, "2026-09-30T17:00:00Z");
});

test("a story without a title falls back to its id and an empty body", () => {
  const rows = corpusRows({ stories, agents, prCommits, findingsByRound, plans, controls: 1 });
  assert.equal(rows[1].title, "S4");
  assert.equal(rows[1].body, "");
});

test("storyBody drops frontmatter and ## Outcome but keeps the other sections", () => {
  const text = "---\nid: S1\ntitle: T\n---\n\n## Goal\nDo it.\n\n## Acceptance\n- done\n\n## Outcome\n\n### Review round 1\n- leaked finding\n";
  assert.equal(storyBody(text), "## Goal\nDo it.\n\n## Acceptance\n- done");
  const mid = "---\nid: S1\n---\n## Outcome\n- leaked\n\n## Notes\n- kept\n";
  assert.equal(storyBody(mid), "## Notes\n- kept");
});

test("a merged story with no Review agents, 0 CI fix attempts and no findings is a story-record control on the PR's last commit", () => {
  const recorded = [{ initiative: "init", id: "S5" }, { initiative: "init", id: "S6" }, { initiative: "init", id: "S7" }];
  const commits = {
    ...prCommits,
    [key("S5")]: [commit("e1", "2026-10-05T08:00:00Z", "base5", "2026-10-04T20:00:00Z"), commit("e2", "2026-10-05T09:00:00Z")],
    [key("S6")]: [commit("f1", "2026-10-06T08:00:00Z", "base6", "2026-10-05T20:00:00Z")],
    [key("S7")]: [commit("g1", "2026-10-07T08:00:00Z", "base7", "2026-10-06T20:00:00Z")],
  };
  // S1 to S4 have Review agents and an outcome too: their round must not be counted a second time.
  const outcomes = {
    [key("S1")]: { rounds: 2, fixAttempts: 0 }, [key("S2")]: { rounds: 1, fixAttempts: 0 }, [key("S3")]: { rounds: 1, fixAttempts: 0 }, [key("S4")]: { rounds: 1, fixAttempts: 0 },
    [key("S5")]: { rounds: 2, fixAttempts: 0 }, [key("S6")]: { rounds: 1, fixAttempts: 1 }, [key("S7")]: { rounds: 1, fixAttempts: 0 },
  };
  const found = { ...findingsByRound, [key("S7")]: { 1: ["a finding"] } };
  const rows = corpusRows({ stories: [...stories, ...recorded], agents, prCommits: commits, findingsByRound: found, plans, outcomes, controls: 9 });
  const record = rows.filter((r) => r.source === "story-record");
  assert.deepEqual(record.map((r) => [r.story, r.round, r.kind, r.commit, r.base]), [["S5", 2, "control", "e2", "base5"]]);
});

// main(argv, deps): the CLI, with agents, gh and git faked.
const fakeRepo = () => {
  const root = mkdtempSync(join(tmpdir(), "corpus-root-"));
  mkdirSync(join(root, ".harness", "initiatives"), { recursive: true });
  return root;
};
const quiet = (fn) => {
  const log = console.log;
  console.log = () => {};
  try { return fn(); } finally { console.log = log; }
};
const fakes = (extra = {}) => {
  const calls = { agents: [], run: [] };
  return {
    calls,
    deps: {
      loopAgents: (opts) => {
        calls.agents.push(opts);
        return [];
      },
      run: (cmd, _args, opts) => {
        calls.run.push({ cmd, cwd: opts?.cwd });
        return "[]";
      },
      exit: (code) => { throw new Error(`exit ${code}`); },
      ...extra,
    },
  };
};

test("main asks loopAgents for every agent: until is past now", () => {
  const repo = fakeRepo();
  const { calls, deps } = fakes({ repo });
  quiet(() => main(["node", "corpus.mjs"], deps));
  assert.equal(calls.agents.length, 1);
  assert.equal(calls.agents[0].repo, repo);
  assert.ok(calls.agents[0].until > new Date().toISOString());
});

test("--root makes the story files, gh cwd and output path use that directory", () => {
  const root = fakeRepo();
  const { calls, deps } = fakes();
  quiet(() => main(["node", "corpus.mjs", "--root", root], deps));
  assert.equal(calls.agents[0].repo, root);
  assert.ok(calls.run.length > 0 && calls.run.every((c) => c.cwd === root));
  assert.ok(existsSync(join(root, ".harness", "replay", "corpus.jsonl")));
});

test("--cap writes the cost-cap file next to corpus.jsonl", () => {
  const root = fakeRepo();
  quiet(() => main(["node", "corpus.mjs", "--root", root, "--cap", "50"], fakes().deps));
  assert.equal(readFileSync(join(root, ".harness", "replay", "cost-cap"), "utf8").trim(), "50");
});

test("a bad --cap exits 1 and writes nothing", () => {
  const root = fakeRepo();
  const errors = console.error;
  console.error = () => {};
  try {
    assert.throws(() => main(["node", "corpus.mjs", "--root", root, "--cap", "lots"], fakes().deps), /exit 1/);
  } finally { console.error = errors; }
  assert.ok(!existsSync(join(root, ".harness", "replay")));
});

const storyFile = (dir, name, fm, body = "") =>
  writeFileSync(join(dir, name), `---\nid: ${name.slice(0, -3)}\ntitle: T\nstatus: merged\npr: ${fm.pr}\nreview_rounds: ${fm.rounds}\nfix_attempts: 0\n---\n\n## Goal\nDo it.\n\n## Outcome\n${body}`);

test("main: a merged story's passing round is its failed rounds + 1, and a story with no Merged entry is no control", () => {
  const root = fakeRepo();
  const dir = join(root, ".harness", "initiatives", "init", "phases", "p1", "stories");
  mkdirSync(dir, { recursive: true });
  const merged = "\n### Merged\n- 2 review rounds, 0 CI fix attempts\n";
  storyFile(dir, "S1.md", { pr: 1, rounds: 1 }, `\n### Review round 1\n- server/a.ts:1 \u2014 bug\n${merged}`);
  storyFile(dir, "S2.md", { pr: 2, rounds: 0 }, "\n### Merged\n- 1 review round, 0 CI fix attempts\n");
  storyFile(dir, "S3.md", { pr: 3, rounds: 0 }, "");
  const gh = (cmd, args) => {
    if (cmd === "gh" && args[1] === "list") return JSON.stringify([1, 2, 3].map((n) => ({ number: n, headRefName: `b${n}` })));
    if (cmd === "gh") return JSON.stringify({ commits: [{ oid: `first${args[2]}`, committedDate: "2026-10-01T00:00:00Z" }, { oid: `last${args[2]}`, committedDate: "2026-10-02T00:00:00Z" }] });
    return args[0] === "rev-parse" ? "parent\n" : "2026-09-30T00:00:00Z\n";
  };
  quiet(() => main(["node", "corpus.mjs", "--root", root, "--controls", "9"], fakes({ run: gh }).deps));
  const rows = readFileSync(join(root, ".harness", "replay", "corpus.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const record = rows.filter((r) => r.source === "story-record").map((r) => [r.story, r.round, r.commit]).sort();
  assert.deepEqual(record, [["S1", 2, "last1"], ["S2", 1, "last2"]]);
});

test("a commit made in the same second as the Review (gh drops the milliseconds) still counts as before it", () => {
  const rows = corpusRows({
    stories: [{ initiative: "init", id: "S1" }],
    agents: [review("init", "S1", 1, "2026-10-10T01:40:12.903Z"), review("init", "S1", 2, "2026-10-10T01:47:03.244Z")],
    prCommits: { [key("S1")]: [commit("a1", "2026-10-10T01:40:12Z", "base", "2026-10-09T20:00:00Z"), commit("a2", "2026-10-10T01:47:03Z")] },
    controls: 0,
  });
  assert.deepEqual(rows.map((r) => [r.kind, r.round, r.commit]), [["failed", 1, "a1"]]);
});
