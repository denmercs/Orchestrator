import assert from "node:assert/strict";
import { test } from "node:test";
import { briefFor, type Memory, type Note } from "./memory";
import { ARMS, MEMORY_ARMS, armBrief, fits, newFindingsLines, outcomeOf, pairKey, parseJudge, replayQueue, type ArmSpec, type CorpusRow } from "./replay";

function note(over: Partial<Note>): Note {
  return {
    slug: "n",
    type: "fact",
    steps: [],
    area: "server",
    files: [],
    citations: [],
    verified_at: null,
    last_used: null,
    status: "active",
    learned_in: [],
    supports: [],
    supersedes: [],
    superseded_by: [],
    globs: [],
    category: null,
    count: 0,
    evidence: [],
    extra: {},
    body: "",
    ...over,
  };
}

const area = note({ type: "area", slug: "server", area: null, globs: ["server/**"] });
const fact = note({ slug: "a-fact", body: "\nA fact.\n", files: ["server/a.ts"] });
const correction = note({ slug: "a-fix", type: "correction", category: "testing", count: 3, body: "\nA correction.\n" });
const memory: Memory = { areas: [area], notes: [fact, correction], backlinks: {}, summary: "", errors: [] };
const paths = ["server/x.ts"];

function spec(name: string): ArmSpec {
  const found = MEMORY_ARMS.find((a) => a.name === name);
  if (!found) throw new Error(`no memory arm ${name}`);
  return found;
}

test("MEMORY_ARMS names equal today's ARMS, in order", () => {
  assert.deepEqual(
    MEMORY_ARMS.map((a) => a.name),
    ["none", "facts", "facts+corrections"],
  );
  assert.deepEqual(
    MEMORY_ARMS.map((a) => a.name),
    ARMS,
  );
});

test("armBrief follows spec.brief, and an arm without one gets no brief", () => {
  assert.deepEqual(armBrief(memory, { name: "x" }, paths), []);
  assert.deepEqual(armBrief(memory, { name: "x", brief: "facts" }, paths), armBrief(memory, spec("facts"), paths));
  assert.deepEqual(armBrief(memory, { name: "renamed", brief: "facts+corrections" }, paths), armBrief(memory, spec("facts+corrections"), paths));
});

test("armBrief none is empty", () => {
  assert.deepEqual(armBrief(memory, spec("none"), paths), []);
});

test("armBrief facts drops correction notes", () => {
  assert.deepEqual(armBrief(memory, spec("facts"), paths), ["area server: server/**", "A fact. — server/a.ts"]);
});

test("armBrief facts+corrections is the full review brief", () => {
  const full = armBrief(memory, spec("facts+corrections"), paths);
  assert.deepEqual(full, briefFor(memory, { step: "review", paths }));
  assert.equal(full.at(-1), "A correction. (×3)");
});

test("armBrief caps at 15 lines", () => {
  const many = Array.from({ length: 30 }, (_, i) => note({ slug: `f${i}`, body: `\nFact ${i}.\n` }));
  assert.equal(armBrief({ ...memory, notes: many }, spec("facts+corrections"), paths).length, 15);
});

test("parseJudge reads matches and new findings", () => {
  assert.deepEqual(parseJudge('{"matches":[[0,1]],"new":[1]}', 2, 2), { matches: [[0, 1]], new: [1] });
});

test("parseJudge tolerates a fenced json block", () => {
  const reply = 'Here you go:\n```json\n{"matches":[[0,0]],"new":[]}\n```';
  assert.deepEqual(parseJudge(reply, 1, 1), { matches: [[0, 0]], new: [] });
});

test("parseJudge finds the JSON object inside surrounding prose", () => {
  const reply = 'Comparing the lists:\n{"matches":[[0,0]],"new":[1]}\nReplay 1 is a separate problem.';
  assert.deepEqual(parseJudge(reply, 2, 1), { matches: [[0, 0]], new: [1] });
});

test("parseJudge drops a bad match or new index and keeps the rest of the verdict", () => {
  // Seen in a replay: three replay findings, and the judge matched a fourth that does not exist.
  assert.deepEqual(parseJudge('```json\n{"matches":[[2,2],[3,3]],"new":[0,1]}\n```', 3, 9), { matches: [[2, 2]], new: [0, 1] });
  assert.deepEqual(parseJudge('{"matches":[[0,0],[5,null],[-1,0],[1]],"new":[1,7]}', 2, 1), { matches: [[0, 0]], new: [1] });
  assert.deepEqual(parseJudge('{"matches":[[0,0]],"new":[5]}', 2, 1), { matches: [[0, 0]], new: [] });
});

test("parseJudge returns null for bad JSON, wrong shapes, and a reply whose every match is bad", () => {
  assert.equal(parseJudge("not json", 1, 1), null);
  assert.equal(parseJudge('{"matches":[[2,0]],"new":[]}', 2, 1), null);
  assert.equal(parseJudge('{"matches":[[0,1]],"new":[]}', 2, 1), null);
  assert.equal(parseJudge('{"matches":[[-1,0]],"new":[]}', 2, 1), null);
  assert.equal(parseJudge('{"matches":[[0]],"new":[]}', 2, 1), null);
  assert.equal(parseJudge('{"matches":"x","new":[]}', 2, 1), null);
  assert.equal(parseJudge('{"matches":[]}', 2, 1), null);
  assert.equal(parseJudge("[]", 2, 1), null);
});

test("outcomeOf splits recorded into caught and not caught, and lists unmatched replay findings as new", () => {
  const out = outcomeOf(["r0", "r1", "r2"], ["p0", "p1", "p2"], [
    [0, 2],
    [2, 0],
  ]);
  assert.deepEqual(out, { caught: ["r0", "r2"], notCaught: ["r1"], new: ["p1"] });
});

test("outcomeOf is null when the judge gave no matches", () => {
  assert.equal(outcomeOf(["r0"], ["p0"], null), null);
});

test("newFindingsLines makes a yes/no checklist line per new finding", () => {
  const row = { initiative: "i", story: "S8", round: 1, arm: "facts" as const, outcome: { caught: [], notCaught: [], new: ["Missing check", "Odd name"] } };
  assert.deepEqual(newFindingsLines(row), [
    "- [ ] yes / no — i/S8 r1 facts: Missing check",
    "- [ ] yes / no — i/S8 r1 facts: Odd name",
  ]);
  assert.deepEqual(newFindingsLines({ ...row, outcome: null }), []);
});

function row(story: string, round: number, kind: CorpusRow["kind"]): CorpusRow {
  return { initiative: "i", story, title: story, body: "", round, kind, commit: "c", base: "b", asOf: "2026-01-01T00:00:00Z", findings: [], plan: "", cycles: "" };
}
const label = (q: { row: CorpusRow }[]) => q.map((r) => `${r.row.story}${r.row.round}`);

test("replayQueue alternates failed and control rounds, failed first, with every arm", () => {
  const corpus = [row("a", 1, "failed"), row("b", 1, "failed"), row("c", 1, "control"), row("d", 1, "control")];
  const q = replayQueue(corpus, new Set());
  assert.deepEqual(label(q), ["a1", "c1", "b1", "d1"]);
  assert.deepEqual(q[0].arms, ARMS);
});

test("replayQueue carries on with the longer kind once the other runs out", () => {
  const corpus = [row("a", 1, "failed"), row("b", 1, "failed"), row("c", 1, "failed"), row("d", 1, "control")];
  assert.deepEqual(label(replayQueue(corpus, new Set())), ["a1", "d1", "b1", "c1"]);
});

test("replayQueue drops finished rounds and keeps only the missing arms of a partly done one", () => {
  const corpus = [row("a", 1, "failed"), row("c", 1, "control"), row("b", 1, "failed")];
  const done = new Set([...ARMS.map((arm) => pairKey(corpus[0], arm)), pairKey(corpus[1], "none")]);
  const q = replayQueue(corpus, done);
  assert.deepEqual(label(q), ["c1", "b1"]);
  assert.deepEqual(q[0].arms, ["facts", "facts+corrections"]);
  assert.deepEqual(q[1].arms, ARMS);
});

test("pairKey tells rounds and arms apart", () => {
  const a = row("a", 1, "failed");
  assert.notEqual(pairKey(a, "none"), pairKey(a, "facts"));
  assert.notEqual(pairKey(a, "none"), pairKey({ ...a, round: 2 }, "none"));
  assert.notEqual(pairKey(a, "none"), pairKey({ ...a, initiative: "j" }, "none"));
});

test("fits refuses a round that would overrun the cap", () => {
  assert.equal(fits(0, 1.2, 120, 3), true);
  assert.equal(fits(116.4, 1.2, 120, 3), true);
  assert.equal(fits(116.5, 1.2, 120, 3), false);
  assert.equal(fits(100, 1.2, 120, 0), true);
});

test("replayQueue and pairKey work with arbitrary arm names", () => {
  const corpus = [row("a1", 1, "failed")];
  const q = replayQueue(corpus, new Set([pairKey(corpus[0], "A")]), ["A", "B"]);
  assert.deepEqual(q[0].arms, ["B"]);
  assert.notEqual(pairKey(corpus[0], "A"), pairKey(corpus[0], "B"));
});
