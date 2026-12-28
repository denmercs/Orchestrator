import assert from "node:assert/strict";
import { test } from "node:test";
import type { Scenario } from "./debrief-coverage";
import { debriefPage, type DebriefPageData } from "./debrief-page";

const data: DebriefPageData = {
  summary: "Adds the renderer.",
  branch: "feature/x",
  base: "main",
  sha: "0123456789abcdef0123456789abcdef01234567",
  date: "2026-11-19T10:00:00-06:00",
  files: [
    { path: "server/a.ts", status: "A" },
    { path: "server/b.ts", status: "M" },
  ],
  problems: ["notes[1]: dropped"],
  drift: { dependencies: [], shared: [], interface: [], scope: [] },
  expectations: { saved: false, rows: [] },
  notes: null,
};

const embedded = (html: string) => {
  const match = /<script type="application\/json" id="debrief-data">([^]*?)<\/script>/.exec(html);
  assert.ok(match);
  return JSON.parse(match[1]!);
};

test("the page shows the header, the changed files and the problems", () => {
  const html = debriefPage(data);
  for (const text of ["Adds the renderer.", "feature/x", "main", "0123456", "2026-11-19T10:00:00-06:00", "server/a.ts", "server/b.ts", "notes[1]: dropped"]) {
    assert.ok(html.includes(text), text);
  }
  assert.ok(!html.replace(/<script[^]*?<\/script>/g, "").includes("0123456789abcdef"), "only the short sha is shown");
});

test("the page has the five section anchors, with coming soon only on Run", () => {
  const html = debriefPage(data);
  for (const id of ["run", "path", "expectations", "drift", "gate"]) {
    assert.ok(html.includes(`id="${id}"`), id);
    assert.ok(html.includes(`href="#${id}"`), `nav ${id}`);
  }
  assert.equal(html.match(/coming soon/gi)?.length, 1);
});

test("the Done button posts to the relative url done and falls back to the board", () => {
  const html = debriefPage(data);
  assert.match(html, /<button[^>]*>\s*Done\s*<\/button>/);
  assert.ok(html.includes('fetch("done", { method: "POST" })'));
  assert.ok(html.includes("Open this page from the board to press Done."));
});

test("the embedded data has sorted keys and survives text that would break out of the script", () => {
  const nasty = { ...data, summary: "</script><script>alert(1)</script>" };
  const html = debriefPage(nasty);
  assert.equal(html.match(/<\/script>/g)?.length, 2, "only the page's own two scripts close");
  assert.ok(!html.includes("<script>alert"), "the text is escaped everywhere");
  assert.equal(embedded(html).summary, nasty.summary);
  assert.deepEqual(Object.keys(embedded(html)), Object.keys(embedded(html)).slice().sort());
});

test("the page stays offline: no urls, no src, no link tags", () => {
  const html = debriefPage(data);
  assert.doesNotMatch(html, /https?:/);
  assert.doesNotMatch(html, /\bsrc=/);
  assert.doesNotMatch(html, /<link/i);
});

const ref = (side: "+" | "-", snippet: string) => ({ file: "client/strip.tsx", side, snippet });
const motion: NonNullable<DebriefPageData["motion"]> = {
  file: "/out/motion.md",
  text: 'Make a 65-second animated explainer.\n\n**Scene 1 (0–8s): Start.** "z 1000" <b>',
  cut: [{ path: "yarn.lock", reason: "generated" }],
  problems: ["scenes[2] (Old): decision cites no added line"],
  motion: {
    title: "T",
    subtitle: "S",
    metaphor: "m",
    scenes: [
      {
        name: "Start",
        visual: "v",
        labels: [],
        beats: [{ caption: "c" }],
        decision: { text: "Raise the strip.", refs: [ref("+", "zIndex: 1000")] },
        instead_of: { text: "A portal.", refs: [ref("-", "<Overlay portal />")] },
        because: null,
      },
    ],
  },
};

test("with no motion brief the page has no Motion brief section", () => {
  const html = debriefPage(data);
  assert.ok(!html.includes('id="motion"'));
  assert.ok(!html.includes('href="#motion"'));
});

test("the Motion brief section shows the text to copy, its path, the cut files and each scene's cited lines", () => {
  const html = debriefPage({ ...data, motion });
  assert.ok(html.includes('id="motion"') && html.includes('href="#motion"'));
  assert.match(html, /<h2>Motion brief<\/h2>/);
  assert.match(html, /<textarea id="motion-text" readonly[^>]*>Make a 65-second animated explainer\.\n\n\*\*Scene 1 \(0–8s\): Start\.\*\* &quot;z 1000&quot; &lt;b&gt;<\/textarea>/);
  assert.match(html, /<button id="copy-motion" type="button">Copy<\/button>/);
  for (const text of ["/out/motion.md", "yarn.lock", "generated", "scenes[2] (Old): decision cites no added line", "Raise the strip.", "zIndex: 1000", "A portal.", "&lt;Overlay portal /&gt;", "None shown in the diff."]) {
    assert.ok(html.includes(text), text);
  }
  assert.equal(html.match(/coming soon/gi)?.length, 1);
  assert.doesNotMatch(html, /https?:|\bsrc=|<link/i);
});

test("the Copy button works from a local file: clipboard API with a select-and-copy fallback", () => {
  const html = debriefPage({ ...data, motion });
  assert.ok(html.includes("navigator.clipboard.writeText"));
  assert.ok(html.includes('document.execCommand("copy")'));
});

test("a motion brief that wasn't written says so and still lists its problems", () => {
  const html = debriefPage({ ...data, motion: { file: null, text: null, cut: [], problems: ["No architectural decision in this diff."], motion: null } });
  assert.ok(html.includes("No motion brief was written."));
  assert.ok(html.includes("No architectural decision in this diff."));
  assert.ok(!html.includes('id="copy-motion"'));
});

const rows = (start: number, count: number) =>
  Array.from({ length: count }, (_, i) => ({ n: start + i, o: start + i, s: "same" as const, h: `<span class="n">${start + i}</span>` }));
const reader: NonNullable<DebriefPageData["reader"]> = {
  files: [
    {
      path: "server/a.ts",
      status: "M",
      lang: "ts",
      lines: [
        ...rows(1, 3),
        { n: null, o: 4, s: "del", h: "const old = 1;" },
        { n: 4, o: null, s: "add", h: `<span class="k">const</span> <span class="sym def" data-sym="fresh">fresh</span> = 2;` },
        ...rows(5, 2),
      ],
      gaps: [{ from: 0, to: 1 }],
    },
    { path: "server/gone.ts", status: "D", lang: "ts", lines: [{ n: null, o: 1, s: "del", h: "gone();" }], gaps: [] },
    { path: "assets/logo.png", status: "A", lang: "plain", binary: true, lines: [], gaps: [] },
  ],
  defs: { fresh: { file: "server/a.ts", line: 4 } },
  stops: [{ file: "server/a.ts", line: 4, why: "Start here: the new constant." }],
  scenarios: [],
  notes: [
    { kind: "decision", file: "server/a.ts", line: 4, text: "Keep it a constant.", rejected: "A setting, nobody changes it." },
    { kind: "watch", file: "server/a.ts", line: 5, text: "Check the caller." },
    { kind: "note", file: "server/a.ts", line: 6, text: "Plain aside." },
  ],
};

test("the Path section is the code reader: tree, tabs, toggles, Prev and Next, one container per changed file", () => {
  const html = debriefPage({ ...data, reader });
  const path = /<section id="path"[^]*?<\/section>/.exec(html)![0];
  assert.doesNotMatch(path, /coming soon/i);
  for (const text of ["Changes only", "Full file", "Final", "Diff", "Prev", "Next", "Start here: the new constant."]) {
    assert.ok(path.includes(text), text);
  }
  assert.doesNotMatch(path, /id="prev"[^>]*hidden/);
  // tree: a status letter beside each path
  assert.match(path, /<span class="status">D<\/span>server\/gone\.ts/);
  // one container per file, only the first open
  const containers = path.match(/<div class="file"[^>]* id="file-[^"]*"[^>]*>/g)!;
  assert.equal(containers.length, 3);
  assert.ok(containers[0]!.includes('id="file-server/a.ts"') && !containers[0]!.includes("hidden"));
  assert.ok(containers.slice(1).every((c) => c.includes("hidden")));
  assert.equal(path.match(/class="tab/g)?.length, 3);
});

test("the reader renders each line with its number and html, folds as buttons, and notes under their lines", () => {
  const html = debriefPage({ ...data, reader });
  assert.match(html, /<div class="row add" data-line="4"><span class="ln">4<\/span><code><span class="k">const<\/span> <span class="sym def" data-sym="fresh">fresh<\/span> = 2;<\/code><\/div>/);
  assert.match(html, /<div class="row del"[^>]*><span class="ln"><\/span><code>const old = 1;<\/code><\/div>/);
  assert.match(html, /<button type="button" class="gap" data-gap="0" data-from="0" data-to="1">2 unchanged lines<\/button>/);
  assert.equal(html.match(/class="row same" data-gap="0"/g)?.length, 2, "the folded rows carry the gap id");
  // each note follows its line and carries its label; the decision shows what was rejected
  assert.match(html, /data-line="4">[^]*?<div class="note decision"><b>Decision<\/b> Keep it a constant\.<p class="rejected">Instead: A setting, nobody changes it\.<\/p><\/div>/);
  assert.match(html, /<div class="note watch"><b>Watch<\/b> Check the caller\./);
  assert.match(html, /<div class="note note-plain"><b>Note<\/b> Plain aside\./);
  assert.ok(html.indexOf("Keep it a constant.") < html.indexOf('data-line="5"'));
});

test("deleted and binary files say so instead of showing code", () => {
  const html = debriefPage({ ...data, reader });
  assert.ok(html.includes("Deleted in this PR."));
  assert.ok(html.includes("Binary file, not shown."));
  assert.equal(html.match(/Deleted in this PR\./g)?.length, 1, "only the deleted file says it");
});

test("with no stops Prev and Next are hidden; with no reader the section says there is nothing to read", () => {
  const quiet = debriefPage({ ...data, reader: { ...reader, stops: [] } });
  assert.match(quiet, /id="prev"[^>]*hidden/);
  assert.match(quiet, /id="next"[^>]*hidden/);
  for (const empty of [null, undefined]) {
    const html = debriefPage({ ...data, reader: empty });
    assert.ok(html.includes("No changed files to read."));
    assert.equal(html.match(/coming soon/gi)?.length, 1);
  }
});

test("the reader script handles j and k, hashchange links to a file, and names that are not changed", () => {
  const script = /<script>([^]*?)<\/script>/.exec(debriefPage({ ...data, reader }))![1]!;
  assert.match(script, /addEventListener\("keydown"/);
  assert.ok(script.includes('"j"') && script.includes('"k"'));
  assert.ok(script.includes('addEventListener("hashchange"'));
  assert.ok(script.includes("not changed in this PR"));
});

test("a path with markup in it is escaped in the reader, and the page stays offline", () => {
  const nasty = { ...reader, files: [{ ...reader.files[0]!, path: 'a"><img>.ts' }] };
  const html = debriefPage({ ...data, reader: nasty });
  assert.ok(!html.includes("<img>"));
  assert.ok(html.includes('id="file-a&quot;&gt;&lt;img&gt;.ts"'));
  assert.doesNotMatch(html, /https?:|\bsrc=|<link/i);
  assert.equal(debriefPage({ ...data, reader }), debriefPage({ ...data, reader }));
});

// Runs the page script against a tiny fake document: three stops in one file, and a list of the rows scrolled to.
const runScript = (hash: string) => {
  const script = /<script>([^]*?)<\/script>/.exec(debriefPage({ ...data, reader }))![1]!;
  const scrolled: string[] = [];
  const listeners: Record<string, (e: unknown) => void> = {};
  const classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
  const inert = { classList, dataset: {}, addEventListener() {}, textContent: "" };
  const row = (line: string) => ({ dataset: {}, classList, scrollIntoView: () => scrolled.push(line) });
  const file = { dataset: { file: "a.ts" }, hidden: false, classList, querySelector: (sel: string) => row(sel), querySelectorAll: () => [] };
  const stop = (line: string) => ({ dataset: { file: "a.ts", line } });
  const path = {
    className: "scope-changes view-final",
    addEventListener() {},
    querySelectorAll: (sel: string) => (sel === ".file" ? [file] : sel === ".stop" ? [stop("1"), stop("2"), stop("3")] : []),
  };
  const fakeDocument = {
    getElementById: (id: string) => (id === "path" ? path : id === "debrief-data" ? { textContent: "{}" } : inert),
    addEventListener: (type: string, fn: (e: unknown) => void) => void (listeners[type] = fn),
  };
  new Function("document", "window", "location", script)(fakeDocument, { addEventListener() {} }, { hash });
  const press = (key: string, mods: object = {}) => listeners.keydown!({ key, target: { closest: () => null }, ...mods });
  return { scrolled, press };
};

test("the scope and view toggles swap their own class and leave the other one alone", () => {
  // Arrange: pull the class-swap helper out of the emitted script, the way the browser receives it
  const script = /<script>([^]*?)<\/script>/.exec(debriefPage({ ...data, reader }))![1]!;
  const source = /const swap = [^\n]*/.exec(script)![0]!;
  const swap = new Function(`${source}; return swap;`)() as (cls: string, kind: string, value: string) => string;
  // Act and assert
  const full = swap("scope-changes view-final", "scope", "full");
  assert.equal(full, "scope-full view-final");
  assert.equal(swap(full, "view", "diff"), "scope-full view-diff");
});

test("the first stop is selected on load, unless the page was opened on a file link", () => {
  assert.deepEqual(runScript("").scrolled, ['[data-line="1"]']);
  assert.deepEqual(runScript("#file-a.ts").scrolled, []);
});

test("j and k step through the stops, but not with Ctrl, Meta or Alt held", () => {
  const { scrolled, press } = runScript("");
  press("j");
  press("k");
  assert.deepEqual(scrolled, ['[data-line="1"]', '[data-line="2"]', '[data-line="1"]']);
  press("k", { metaKey: true });
  press("j", { ctrlKey: true });
  press("j", { altKey: true });
  assert.equal(scrolled.length, 3, "modified keys are left to the browser");
});

const scenarios: Scenario[] = [
  { name: "pick > a", file: "src/pick.test.ts", passed: true, lines: { "server/a.ts": [1, 4] } },
  { name: "pick > <b>", file: "src/pick.test.ts", passed: false, lines: { "server/a.ts": [5], "server/other.ts": [2] } },
];

test("the picker lists each scenario with passed or failed, and the data holds their line sets", () => {
  const html = debriefPage({ ...data, reader: { ...reader, scenarios } });
  const picker = /<select id="scenario"[^>]*>([^]*?)<\/select>/.exec(html)![1]!;
  assert.deepEqual(picker.match(/<option[^>]*>[^<]*<\/option>/g), [
    '<option value="">No scenario</option>',
    '<option value="pick &gt; a">pick &gt; a — passed</option>',
    '<option value="pick &gt; &lt;b&gt;">pick &gt; &lt;b&gt; — failed</option>',
  ]);
  assert.deepEqual(embedded(html).reader.scenarios, scenarios);
});

test("with no scenarios the page has no picker", () => {
  assert.ok(!debriefPage({ ...data, reader }).includes('id="scenario"'));
});

// Runs the page script against a fake document with rows 1..6 in a.ts and 1..3 in other.ts, and returns the rows marked ran.
const pickScenario = (...picks: string[]) => {
  const script = /<script>([^]*?)<\/script>/.exec(debriefPage({ ...data, reader: { ...reader, scenarios } }))![1]!;
  const ran = new Set<string>();
  const makeRow = (file: string, line: string) => {
    const id = `${file}:${line}`;
    const only = (fn: () => void) => (cls: string) => cls === "ran" && fn();
    return { dataset: {}, classList: { add: only(() => ran.add(id)), remove: only(() => ran.delete(id)), toggle() {}, contains: () => ran.has(id) } };
  };
  const rowsOf = (file: string, count: number) => Array.from({ length: count }, (_, i) => makeRow(file, String(i + 1)));
  const fileOf = (file: string, count: number) => {
    const list = rowsOf(file, count);
    return {
      dataset: { file },
      querySelector: (sel: string) => list[Number(/data-line="(\d+)"/.exec(sel)![1]) - 1],
      querySelectorAll: () => list,
    };
  };
  const files = [fileOf("server/a.ts", 6), fileOf("server/other.ts", 3)];
  const allRows = () => files.flatMap((f) => f.querySelectorAll());
  const inert = { classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, dataset: {}, addEventListener() {}, textContent: "" };
  let change: (e: unknown) => void = () => {};
  const path = {
    className: "scope-changes view-final",
    addEventListener() {},
    querySelectorAll: (sel: string) => (sel === ".file" ? files : sel === ".row.ran" ? allRows().filter((r) => r.classList.contains()) : []),
  };
  const picker = { addEventListener: (_: string, fn: (e: unknown) => void) => void (change = fn) };
  const fakeDocument = {
    getElementById: (id: string) =>
      id === "path" ? path : id === "scenario" ? picker : id === "debrief-data" ? { textContent: JSON.stringify({ reader: { scenarios } }) } : inert,
    addEventListener() {},
  };
  new Function("document", "window", "location", script)(fakeDocument, { addEventListener() {} }, { hash: "" });
  const results = picks.map((value) => {
    change({ target: { value } });
    return [...ran].sort();
  });
  return results;
};

test("picking a scenario marks its lines ran in each file, and switching or clearing removes the old marks", () => {
  const [first, second, none] = pickScenario("pick > a", "pick > <b>", "");
  assert.deepEqual(first, ["server/a.ts:1", "server/a.ts:4"]);
  assert.deepEqual(second, ["server/a.ts:5", "server/other.ts:2"]);
  assert.deepEqual(none, []);
});
