import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { renderDebrief } from "./debrief-render";
import { SKIP_NO_SYMLINKS } from "../test-support/platform.mjs";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tmp = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

// main has a.ts (2 lines); the branch adds b.ts (3 lines).
const repo = () => {
  const worktree = tmp("debrief-repo-");
  git(worktree, "init", "-q", "-b", "main");
  writeFileSync(join(worktree, "a.ts"), "one\ntwo\n");
  git(worktree, "add", "-A");
  git(worktree, "commit", "-q", "-m", "base");
  git(worktree, "checkout", "-q", "-b", "feature");
  writeFileSync(join(worktree, "b.ts"), "x\ny\nz\n");
  git(worktree, "add", "-A");
  git(worktree, "commit", "-q", "-m", "work");
  return { worktree, head: git(worktree, "rev-parse", "HEAD") };
};

// The one line a repo with no node:test file gets.
const NO_SCENARIOS = "scenarios: no node:test file in this PR, so none were recorded";

const notes = {
  version: 1,
  summary: "Adds b.",
  stops: [{ file: "b.ts", line: 2, why: "The new file." }],
  notes: [{ kind: "watch", file: "b.ts", line: 3, text: "Last line." }],
  boxes: [],
  built: [],
};
const notesIn = (dir: string, body: unknown = notes) => {
  const file = join(dir, "notes.json");
  writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body));
  return file;
};

test("renderDebrief writes debrief.html into a new nested outDir and returns it with only the no-scenarios line", async () => {
  const { worktree, head } = repo();
  const outDir = join(tmp("debrief-out-"), "deep", "er");
  const result = await renderDebrief({ worktree, base: "main", head, notesFile: notesIn(tmp("n-")), outDir });
  assert.deepEqual(result, { file: join(outDir, "debrief.html"), problems: [NO_SCENARIOS] });
  const html = readFileSync(result.file, "utf8");
  for (const text of ["Adds b.", "feature", "main", head.slice(0, 7), "b.ts", 'id="gate"']) assert.ok(html.includes(text), text);
});

test("renderDebrief throws when outDir is the worktree, inside it, or reaches it through a symlink", { skip: SKIP_NO_SYMLINKS }, async () => {
  const { worktree, head } = repo();
  const notesFile = notesIn(tmp("n-"));
  const link = join(tmp("link-"), "sneaky");
  symlinkSync(worktree, link);
  for (const outDir of [worktree, join(worktree, "out", "debrief"), join(worktree, "..out"), join(link, "out")]) {
    await assert.rejects(renderDebrief({ worktree, base: "main", head, notesFile, outDir }), /outDir/);
  }
  assert.throws(() => readFileSync(join(worktree, "out", "debrief", "debrief.html")));
  assert.throws(() => readFileSync(join(worktree, "..out", "debrief.html")));
});

test("renderDebrief throws when head is not a commit in the worktree", async () => {
  const { worktree } = repo();
  const outDir = join(tmp("debrief-out-"), "o");
  await assert.rejects(
    renderDebrief({ worktree, base: "main", head: "no-such-ref", notesFile: notesIn(tmp("n-")), outDir }),
    /head/,
  );
});

const render = async (notesFile: string, outDir = join(tmp("debrief-out-"), "o")) => {
  const { worktree, head } = repo();
  const result = await renderDebrief({ worktree, base: "main", head, notesFile, outDir });
  return { ...result, html: readFileSync(result.file, "utf8") };
};

test("a missing notes file, bad JSON and a schema failure are one problem each, and the page lists it", async () => {
  const dir = tmp("n-");
  for (const [notesFile, pattern] of [
    [join(dir, "missing.json"), /file not found/],
    [notesIn(tmp("n-"), "{ nope"), /not valid JSON/],
    [notesIn(tmp("n-"), { ...notes, version: 2 }), /version/],
  ] as const) {
    const { problems, html } = await render(notesFile);
    assert.equal(problems.length, 2);
    assert.match(problems[0]!, /^notes\.json: /);
    assert.equal(problems[1], NO_SCENARIOS);
    assert.match(problems[0]!, pattern);
    assert.ok(html.includes(problems[0]!), "the page lists it");
    assert.ok(html.includes("No summary: see problems below."));
    assert.ok(html.includes("b.ts"), "the changed files still render");
  }
});

test("a bad entry is dropped with its own line and the rest renders", async () => {
  const bad = { kind: "decision", file: "b.ts", line: 1, text: "No rejected." };
  const past = { file: "b.ts", line: 4, why: "Past the end." };
  const { problems, html } = await render(notesIn(tmp("n-"), { ...notes, stops: [...notes.stops, past], notes: [bad, ...notes.notes] }));
  assert.equal(problems.length, 3);
  assert.match(problems[0]!, /^stops\[1\]: /);
  assert.match(problems[1]!, /^notes\[0\]: /);
  assert.equal(problems[2], NO_SCENARIOS);
  assert.ok(html.includes("Adds b."));
  assert.ok(html.includes(problems[0]!) && html.includes(problems[1]!));
});

test("a stop on an unchanged file and a note past a file's end are problems", async () => {
  const stop = { file: "a.ts", line: 1, why: "Not touched." };
  const note = { kind: "note", file: "b.ts", line: 4, text: "Past the end." };
  const { problems } = await render(notesIn(tmp("n-"), { ...notes, stops: [stop], notes: [note] }));
  assert.equal(problems.length, 3);
  assert.match(problems[0]!, /a\.ts is not changed in this PR/);
  assert.match(problems[1]!, /b\.ts has 3 lines, not 4/);
  assert.equal(problems[2], NO_SCENARIOS);
});

test("a notes file that exists but can't be read is not reported as missing", async () => {
  const dir = tmp("n-"); // a directory where the file should be: EISDIR
  const { problems } = await render(dir);
  assert.deepEqual(problems, ["notes.json: couldn't be read", NO_SCENARIOS]);
});

test("a base with no shared history is a problem, not a throw", async () => {
  const { worktree, head } = repo();
  const { problems } = await renderDebrief({
    worktree, base: "no-such-ref", head, notesFile: notesIn(tmp("n-")), outDir: join(tmp("debrief-out-"), "o"),
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /^base: /);
});

test("two renders of the same inputs are byte-identical", async () => {
  const { worktree, head } = repo();
  const notesFile = notesIn(tmp("n-"));
  const [a, b] = [join(tmp("out-a-"), "o"), join(tmp("out-b-"), "o")];
  await renderDebrief({ worktree, base: "main", head, notesFile, outDir: a });
  await renderDebrief({ worktree, base: "main", head, notesFile, outDir: b });
  assert.equal(readFileSync(join(a, "debrief.html"), "utf8"), readFileSync(join(b, "debrief.html"), "utf8"));
});

test("the rendered page makes no network requests", async () => {
  const { html } = await render(notesIn(tmp("n-")));
  assert.doesNotMatch(html, /https?:/);
  assert.doesNotMatch(html, /\bsrc=/);
  assert.doesNotMatch(html, /<link/i);
});

const readerOf = (html: string) => {
  const match = /<script type="application\/json" id="debrief-data">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(match);
  return JSON.parse(match[1]!).reader;
};

// main has mod.ts (30 lines) and gone.ts; the branch changes line 15 of mod.ts, adds new.ts and doc.md, deletes gone.ts.
const readerRepo = () => {
  const worktree = tmp("debrief-repo-");
  git(worktree, "init", "-q", "-b", "main");
  const top = ["export function alpha(): number {", "  return 1;", "}", "export class Beta {}", "export const gamma = 3;", "export type Delta = string;"];
  const modAt = (limit: number) =>
    `${[...top, ...Array.from({ length: 8 }, (_, i) => `// filler ${i + 7}`), `const limit = ${limit};`, ...Array.from({ length: 15 }, (_, i) => `// filler ${i + 16}`)].join("\n")}\n`;
  writeFileSync(join(worktree, "mod.ts"), modAt(1));
  writeFileSync(join(worktree, "gone.ts"), "export function removed() {}\n");
  git(worktree, "add", "-A");
  git(worktree, "commit", "-q", "-m", "base");
  git(worktree, "checkout", "-q", "-b", "feature");
  writeFileSync(join(worktree, "mod.ts"), modAt(2));
  writeFileSync(join(worktree, "new.ts"), "export const fresh = 1;\nfresh;\n");
  writeFileSync(join(worktree, "doc.md"), "# Title\n");
  git(worktree, "rm", "-q", "gone.ts");
  git(worktree, "add", "-A");
  git(worktree, "commit", "-q", "-m", "work");
  return { worktree, head: git(worktree, "rev-parse", "HEAD") };
};

test("the page embeds the code reader: files in path order with head line numbers, base del lines, gaps, defs, stops and notes", async () => {
  const { worktree, head } = readerRepo();
  const body = {
    ...notes,
    stops: [{ file: "mod.ts", line: 2, why: "The entry." }],
    notes: [{ kind: "note", file: "new.ts", line: 1, text: "Fresh." }],
  };
  const outDir = join(tmp("debrief-out-"), "o");
  const { file, problems } = await renderDebrief({ worktree, base: "main", head, notesFile: notesIn(tmp("n-"), body), outDir });
  assert.deepEqual(problems, [NO_SCENARIOS]);
  const reader = readerOf(readFileSync(file, "utf8"));
  const files = reader.files as { path: string; status: string; lang: string; lines: { n: number | null; o: number | null; s: string }[]; gaps: unknown[] }[];
  assert.deepEqual(files.map((f) => [f.path, f.status, f.lang]), [["doc.md", "A", "plain"], ["gone.ts", "D", "ts"], ["mod.ts", "M", "ts"], ["new.ts", "A", "ts"]]);
  const [doc, gone, mod, added] = files;
  assert.deepEqual(doc!.lines.map((l) => [l.n, l.o, l.s]), [[1, null, "add"]]);
  assert.deepEqual(gone!.lines.map((l) => [l.n, l.o, l.s]), [[null, 1, "del"]]);
  assert.deepEqual(added!.lines.map((l) => l.n), [1, 2]);
  assert.equal(mod!.lines.length, 31);
  assert.deepEqual(mod!.lines.slice(13, 17).map((l) => [l.n, l.o, l.s]), [[14, 14, "same"], [null, 15, "del"], [15, null, "add"], [16, 16, "same"]]);
  assert.deepEqual(mod!.gaps, [{ from: 0, to: 0 }, { from: 2, to: 10 }, { from: 19, to: 30 }]);
  assert.deepEqual(added!.gaps, []);
  assert.deepEqual(reader.defs.alpha, { file: "mod.ts", line: 1 });
  assert.deepEqual(reader.defs.fresh, { file: "new.ts", line: 1 });
  assert.deepEqual([reader.defs.Beta.line, reader.defs.gamma.line, reader.defs.Delta.line, reader.defs.limit.line], [4, 5, 6, 15]);
  assert.ok(!("removed" in reader.defs), "a deleted file defines nothing");
  assert.deepEqual(reader.stops, body.stops);
  assert.deepEqual(reader.notes, body.notes);
});

test("two renders of the reader repo are byte-identical", async () => {
  const { worktree, head } = readerRepo();
  const notesFile = notesIn(tmp("n-"), { ...notes, stops: [{ file: "mod.ts", line: 2, why: "The entry." }], notes: [] });
  const [a, b] = [join(tmp("out-a-"), "o"), join(tmp("out-b-"), "o")];
  await renderDebrief({ worktree, base: "main", head, notesFile, outDir: a });
  await renderDebrief({ worktree, base: "main", head, notesFile, outDir: b });
  const html = readFileSync(join(a, "debrief.html"), "utf8");
  assert.ok(readerOf(html).files.length === 4, "the reader is not empty");
  assert.equal(html, readFileSync(join(b, "debrief.html"), "utf8"));
});

test("a file that changes type (symlink to file) still shows its changed lines", async () => {
  const worktree = tmp("debrief-repo-");
  git(worktree, "init", "-q", "-b", "main");
  writeFileSync(join(worktree, "target.ts"), "export const a = 1;\n");
  symlinkSync("target.ts", join(worktree, "link.ts"));
  git(worktree, "add", "-A");
  git(worktree, "commit", "-q", "-m", "base");
  git(worktree, "checkout", "-q", "-b", "feature");
  rmSync(join(worktree, "link.ts"));
  writeFileSync(join(worktree, "link.ts"), "export const b = 2;\nexport const c = 3;\n");
  git(worktree, "add", "-A");
  git(worktree, "commit", "-q", "-m", "work");
  const head = git(worktree, "rev-parse", "HEAD");
  const { file } = await renderDebrief({ worktree, base: "main", head, notesFile: notesIn(tmp("n-")), outDir: join(tmp("debrief-out-"), "o") });
  const link = readerOf(readFileSync(file, "utf8")).files.find((f: { path: string }) => f.path === "link.ts");
  assert.equal(link.status, "T");
  assert.deepEqual(link.lines.map((l: { s: string }) => l.s), ["del", "add", "add"]);
});

test("the reader is empty when the base has no shared history", async () => {
  const { worktree, head } = repo();
  const outDir = join(tmp("debrief-out-"), "o");
  const { file } = await renderDebrief({ worktree, base: "no-such-ref", head, notesFile: notesIn(tmp("n-")), outDir });
  assert.deepEqual(readerOf(readFileSync(file, "utf8")), { defs: {}, files: [], notes: [], scenarios: [], stops: [] });
});

// main has package.json; the branch adds src/pick.mjs (an if/else) and src/pick.test.mjs (two tests, one per branch).
const pickRepo = (extra: Record<string, string> = {}) => {
  const worktree = tmp("debrief-repo-");
  git(worktree, "init", "-q", "-b", "main");
  writeFileSync(join(worktree, "package.json"), JSON.stringify({ name: "pick", private: true, scripts: { test: "node --test" } }));
  git(worktree, "add", "-A");
  git(worktree, "commit", "-q", "-m", "base");
  git(worktree, "checkout", "-q", "-b", "feature");
  mkdirSync(join(worktree, "src"));
  writeFileSync(
    join(worktree, "src", "pick.mjs"),
    ["export function pick(x) {", "  if (x) {", '    return "a";', "  } else {", '    return "b";', "  }", "}", ""].join("\n"),
  );
  writeFileSync(
    join(worktree, "src", "pick.test.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import { describe, test } from "node:test";',
      'import { pick } from "./pick.mjs";',
      'describe("pick", () => {',
      '  test("a", () => assert.equal(pick(true), "a"));',
      '  test("b", () => assert.equal(pick(false), "b"));',
      "});",
      "",
    ].join("\n"),
  );
  for (const [name, text] of Object.entries(extra)) writeFileSync(join(worktree, name), text);
  git(worktree, "add", "-A");
  git(worktree, "commit", "-q", "-m", "work");
  return { worktree, head: git(worktree, "rev-parse", "HEAD") };
};
const pickNotes = { ...notes, stops: [], notes: [] };
const renderPick = async (body: unknown) => {
  const { worktree, head } = pickRepo();
  const result = await renderDebrief({ worktree, base: "main", head, notesFile: notesIn(tmp("n-"), body), outDir: join(tmp("debrief-out-"), "o") });
  return { ...result, html: readFileSync(result.file, "utf8") };
};

test("the changed node:test file's tests become scenarios with their own branch lines, and the page has the picker", async () => {
  const { problems, html } = await renderPick(pickNotes);
  assert.deepEqual(problems, []);
  const scenarios = readerOf(html).scenarios as { name: string; file: string; passed: boolean; lines: Record<string, number[]> }[];
  assert.deepEqual(scenarios.map((s) => [s.name, s.file, s.passed]), [["pick > a", "src/pick.test.mjs", true], ["pick > b", "src/pick.test.mjs", true]]);
  const [a, b] = scenarios.map((s) => s.lines["src/pick.mjs"]!);
  assert.ok(a!.includes(3) && !a!.includes(5), "a ran the if branch only");
  assert.ok(b!.includes(5) && !b!.includes(3), "b ran the else branch only");
  assert.ok(html.includes('id="scenario"'), "the page has the picker");
});

test("a note naming a scenario that is not a test in this PR is dropped with one problem line", async () => {
  const note = { kind: "note", file: "src/pick.mjs", line: 2, text: "The branch.", scenario: "x" };
  const kept = { kind: "note", file: "src/pick.mjs", line: 3, text: "Kept.", scenario: "pick > a" };
  const { problems, html } = await renderPick({ ...pickNotes, notes: [note, kept] });
  assert.deepEqual(problems, ['notes[0]: scenario "x" is not a test in this PR']);
  assert.deepEqual((readerOf(html).notes as { text: string }[]).map((n) => n.text), ["Kept."]);
});

test("a differs row naming an unknown scenario gets that one line and not the no-scenario line", async () => {
  const row = { text: "Picks.", match: "differs", scenario: "x" };
  const { problems } = await renderPick({ ...pickNotes, built: [row] });
  assert.deepEqual(problems, ['built[0]: scenario "x" is not a test in this PR, so the row names no scenario']);
});

// pick.mjs plus flow.ts (top calls mid, mid calls leaf, leaf has a ternary) and pad.ts (12 one-line functions, past the cap of 10 boxes).
const flow = [
  "export function top(x: number) {", "  const a = mid(x);", "  return a;", "}",
  "export function mid(x: number) {", "  const b = leaf(x);", "  return b;", "}",
  "export function leaf(x: number) {", "  return x > 1 ? 2 : 3;", "}", "",
].join("\n");
const pad = `${Array.from({ length: 12 }, (_, i) => `export function p${i}() { return ${i}; }`).join("\n")}\n`;
const graphOf = (html: string) => JSON.parse(/<script type="application\/json" id="debrief-data">([\s\S]*?)<\/script>/.exec(html)![1]!).graph;
const renderGraph = async (body: unknown = pickNotes) => {
  const { worktree, head } = pickRepo({ "src/flow.ts": flow, "src/pad.ts": pad });
  const run = async () => {
    const outDir = join(tmp("debrief-out-"), "o");
    const result = await renderDebrief({ worktree, base: "main", head, notesFile: notesIn(tmp("n-"), body), outDir });
    return { ...result, html: readFileSync(result.file, "utf8") };
  };
  return run;
};

test("the page embeds the See it run graph: boxes, cap line, edges, and what each scenario reaches", async () => {
  const run = await renderGraph();
  const { problems, html } = await run();
  const graph = graphOf(html);
  const ids = (graph.boxes as { id: string }[]).map((b) => b.id);
  assert.deepEqual(ids, [
    "src/pick.mjs#pick", "src/pick.mjs:2", "src/flow.ts#top", "src/flow.ts#mid", "src/flow.ts#leaf", "src/flow.ts:10",
    "src/pad.ts#p0", "src/pad.ts#p1", "src/pad.ts#p2", "src/pad.ts#p3",
  ]);
  assert.deepEqual(problems, ["graph: 18 boxes found, kept 10"]);
  const edges = (graph.edges as { from: string; to: string; kind: string }[]).map((e) => `${e.from}>${e.to}:${e.kind}`);
  assert.ok(edges.includes("src/flow.ts#top>src/flow.ts#mid:call") && edges.includes("src/flow.ts#mid>src/flow.ts#leaf:call"));
  assert.ok(edges.includes("src/pick.mjs#pick>src/pick.mjs:2:contains"));
  assert.ok(graph.reached["pick > a"].includes("src/pick.mjs:2"), "a runs the if arm");
  assert.ok(!graph.reached["pick > b"].includes("src/pick.mjs:2"), "b does not");
  assert.ok(graph.reached["pick > b"].includes("src/pick.mjs#pick"), "b still runs the function");
});

test("a graph box label from the notes is used, and an unknown box id is one problem line", async () => {
  const run = await renderGraph({ ...pickNotes, boxes: [{ id: "src/pick.mjs#pick", label: "The picker" }, { id: "nope#x", label: "Ghost" }] });
  const { problems, html } = await run();
  assert.ok(problems.includes("boxes[1]: nope#x is not a box in this graph"));
  const boxes = graphOf(html).boxes as { id: string; label: string }[];
  assert.equal(boxes.find((b) => b.id === "src/pick.mjs#pick")!.label, "The picker");
});

test("two renders of the graph repo are byte-identical", async () => {
  const run = await renderGraph();
  assert.equal((await run()).html, (await run()).html);
});

test("there is no graph, and no graph problem line, when the base has no shared history", async () => {
  const { worktree, head } = repo();
  const { file, problems } = await renderDebrief({ worktree, base: "no-such-ref", head, notesFile: notesIn(tmp("n-")), outDir: join(tmp("debrief-out-"), "o") });
  assert.equal(problems.length, 1);
  assert.equal(graphOf(readFileSync(file, "utf8")), undefined);
});
