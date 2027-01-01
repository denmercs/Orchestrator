import assert from "node:assert/strict";
import { test } from "node:test";
import type { Scenario } from "./debrief-coverage";
import { debriefPage, type DebriefPageData } from "./debrief-page";
import type { LearningReport } from "./learning-report";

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
  const match = /<script type="application\/json" id="debrief-data">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(match);
  return JSON.parse(match[1]!);
};

test("the page shows the header, the changed files and the problems", () => {
  const html = debriefPage(data);
  for (const text of ["Adds the renderer.", "feature/x", "main", "0123456", "2026-11-19T10:00:00-06:00", "server/a.ts", "server/b.ts", "notes[1]: dropped"]) {
    assert.ok(html.includes(text), text);
  }
  assert.ok(!html.replace(/<script[\s\S]*?<\/script>/g, "").includes("0123456789abcdef"), "only the short sha is shown");
});

test("the page has the five section anchors and no coming soon", () => {
  const html = debriefPage(data);
  for (const id of ["run", "path", "expectations", "drift", "gate"]) {
    assert.ok(html.includes(`id="${id}"`), id);
    assert.ok(html.includes(`href="#${id}"`), `nav ${id}`);
  }
  assert.doesNotMatch(html, /coming soon/i);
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
  assert.doesNotMatch(html, /coming soon/i);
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
  const path = /<section id="path"[\s\S]*?<\/section>/.exec(html)![0];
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
  assert.match(html, /data-line="4">[\s\S]*?<div class="note decision"><b>Decision<\/b> Keep it a constant\.<p class="rejected">Instead: A setting, nobody changes it\.<\/p><\/div>/);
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
    assert.doesNotMatch(html, /coming soon/i);
  }
});

test("the reader script handles j and k, hashchange links to a file, and names that are not changed", () => {
  const script = /<script>([\s\S]*?)<\/script>/.exec(debriefPage({ ...data, reader }))![1]!;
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
  const script = /<script>([\s\S]*?)<\/script>/.exec(debriefPage({ ...data, reader }))![1]!;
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
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      listeners[type] = fn;
    },
  };
  new Function("document", "window", "location", script)(fakeDocument, { addEventListener() {} }, { hash });
  const press = (key: string, mods: object = {}) => listeners.keydown!({ key, target: { closest: () => null }, ...mods });
  return { scrolled, press };
};

test("the scope and view toggles swap their own class and leave the other one alone", () => {
  // Arrange: pull the class-swap helper out of the emitted script, the way the browser receives it
  const script = /<script>([\s\S]*?)<\/script>/.exec(debriefPage({ ...data, reader }))![1]!;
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
  const picker = /<select id="scenario"[^>]*>([\s\S]*?)<\/select>/.exec(html)![1]!;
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
  const script = /<script>([\s\S]*?)<\/script>/.exec(debriefPage({ ...data, reader: { ...reader, scenarios } }))![1]!;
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
  const picker = { addEventListener: (_: string, fn: (e: unknown) => void) => {
    change = fn;
  } };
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

const graph: NonNullable<DebriefPageData["graph"]> = {
  boxes: [
    { id: "server/a.ts#pick", kind: "function", name: "pick", path: "server/a.ts", start: 1, end: 9, changed: 4, layer: 0, x: 10, y: 10, width: 160, height: 40, label: "Pick one", isNew: false, headHtml: '<span class="k">const</span> head', baseHtml: 'base <span class="n">1</span>' },
    { id: "server/a.ts:3", kind: "branch", name: "if", path: "server/a.ts", start: 3, end: 5, changed: 2, layer: 1, x: 10, y: 90, width: 160, height: 40, label: "if L3", isNew: true, headHtml: "head arm" },
  ],
  edges: [{ from: "server/a.ts#pick", to: "server/a.ts:3", kind: "contains" }, { from: "server/a.ts#pick", to: "server/a.ts#pick", kind: "call" }],
  width: 180,
  height: 140,
  reached: { "pick > a": ["server/a.ts:3"] },
};
const run = (html: string) => /<section id="run"[\s\S]*?<\/section>/.exec(html)![0];
const withScenarios = { ...reader, scenarios: [{ name: "pick > a", file: "server/a.test.ts", passed: true, lines: {} }, { name: "pick > <b>", file: "server/a.test.ts", passed: false, lines: {} }] };

test("the Run section draws one box per graph box inside an SVG, with edges, dashed for containment", () => {
  const section = run(debriefPage({ ...data, reader: withScenarios, graph }));
  assert.match(section, /<svg[^>]*viewBox="0 0 180 140"/);
  assert.equal(section.match(/<g class="box/g)?.length, 2);
  assert.match(section, /<g class="box[^"]*" data-box="server\/a\.ts#pick" data-new="false"[^>]*>[\s\S]*?<rect[^>]*x="10" y="10" width="160" height="40"[\s\S]*?Pick one/);
  assert.match(section, /<g class="box pill[^"]*" data-box="server\/a\.ts:3" data-new="true"/);
  assert.ok(!/class="box pill[^"]*" data-box="server\/a\.ts#pick"/.test(section), "only branches are pills");
  // centres: (90,30) to (90,110); the call edge is solid, the containment edge dashed
  assert.match(section, /<line class="edge contains"[^>]*x1="90" y1="30" x2="90" y2="110"/);
  assert.match(section, /<line class="edge call"[^>]*x1="90" y1="30" x2="90" y2="30"/);
  assert.doesNotMatch(section, /coming soon/i);
});

test("the Run section has the scenario picker, Reveal, the before toggle, hidden head and base peeks and an Open in reader link", () => {
  const section = run(debriefPage({ ...data, reader: withScenarios, graph }));
  assert.match(section, /<select id="run-scenario"[^>]*>[\s\S]*?<option value="pick &gt; a">pick &gt; a<\/option>[\s\S]*?<option value="pick &gt; &lt;b&gt;">/);
  assert.match(section, /<button[^>]*id="run-reveal"[^>]*>Reveal<\/button>/);
  assert.match(section, /<button[^>]*id="run-before"[^>]*>before \(main\)<\/button>/);
  assert.match(section, /<pre class="peek head" data-box="server\/a\.ts#pick" hidden><code><span class="k">const<\/span> head<\/code><\/pre>/);
  assert.match(section, /<pre class="peek base" data-box="server\/a\.ts#pick" hidden><code>base <span class="n">1<\/span><\/code><\/pre>/);
  assert.equal(section.match(/class="peek base"/g)?.length, 1, "a new box has no base peek");
  assert.match(section, /<a class="open-reader" href="#path" data-box="server\/a\.ts:3" data-file="server\/a\.ts" data-line="3" hidden>Open in reader<\/a>/);
});

test("with no graph the Run section says nothing is drawn; with no scenarios it has no picker and says so", () => {
  for (const g of [undefined, { ...graph, boxes: [], edges: [] }]) {
    const section = run(debriefPage({ ...data, reader: withScenarios, graph: g }));
    assert.ok(section.includes("No changed functions to draw."));
    assert.doesNotMatch(section, /<svg/);
  }
  for (const r of [null, reader]) {
    const section = run(debriefPage({ ...data, reader: r, graph }));
    assert.doesNotMatch(section, /id="run-scenario"/);
    assert.ok(section.includes("No scenarios were recorded."));
    assert.equal(section.match(/<g class="box/g)?.length, 2, "the graph still draws");
  }
});

test("box labels and paths are escaped in the Run section", () => {
  const nasty = { ...graph, boxes: [{ ...graph.boxes[0]!, id: 'x"><i>', path: 'x"><i>', label: "<script>1</script>" }] , edges: [] };
  const section = run(debriefPage({ ...data, graph: nasty }));
  assert.ok(!section.includes("<i>") && !section.includes("<script>"));
  assert.ok(section.includes("&lt;script&gt;1&lt;/script&gt;"));
});

// Runs the page script against a fake document holding the Run section: boxes, peeks, a link, the controls and one reader row.
const runPage = () => {
  const html = debriefPage({ ...data, reader: withScenarios, graph });
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;
  const fakeEl = (classes: string[], dataset: Record<string, string> = {}) => {
    const set = new Set(classes);
    const el = {
      dataset,
      hidden: true,
      classList: {
        add: (c: string) => void set.add(c),
        remove: (c: string) => void set.delete(c),
        toggle: (c: string, force?: boolean) => void ((force ?? !set.has(c)) ? set.add(c) : set.delete(c)),
        contains: (c: string) => set.has(c),
      },
      closest: (sel: string) => (set.has(sel.slice(1)) ? el : null),
      addEventListener() {},
      textContent: "",
    };
    return el;
  };
  const box = (id: string) => fakeEl(["box"], { box: id });
  const [fn, arm] = [box("server/a.ts#pick"), box("server/a.ts:3")];
  const peeks = ["head", "base"].flatMap((kind) => [fn, arm].filter((b) => kind === "head" || b === fn).map((b) => fakeEl(["peek", kind], { box: b.dataset.box })));
  const links = [fn, arm].map((b) => fakeEl(["open-reader"], { box: b.dataset.box, file: "server/a.ts", line: b === fn ? "1" : "3" }));
  const click: Record<string, (e: unknown) => void> = {};
  const controls = Object.fromEntries(["run-scenario", "run-reveal", "run-before"].map((id) => [id, { ...fakeEl([]), value: "", addEventListener: (type: string, fn: (e: unknown) => void) => {
    click[`${id}:${type}`] = fn;
  } }]));
  const section = {
    ...fakeEl(["run-head"]),
    querySelectorAll: (sel: string) => (sel === ".box" ? [fn, arm] : sel === ".peek" ? peeks : sel === ".open-reader" ? links : []),
    addEventListener: (type: string, f: (e: unknown) => void) => {
      click[`run:${type}`] = f;
    },
  };
  const current = new Set<string>();
  const scrolled: string[] = [];
  const row = (line: string) => ({ dataset: {}, classList: { add: (c: string) => c === "current" && current.add(line), remove: (c: string) => c === "current" && current.delete(line), toggle() {}, contains: () => false }, scrollIntoView: () => scrolled.push(line) });
  const rows = { 1: row("1"), 3: row("3") } as Record<string, ReturnType<typeof row>>;
  const file = { dataset: { file: "server/a.ts" }, hidden: false, classList: fakeEl([]).classList, querySelector: (sel: string) => rows[/data-line="(\d+)"/.exec(sel)![1]!], querySelectorAll: () => [] };
  const path = {
    className: "scope-changes view-final",
    addEventListener() {},
    querySelectorAll: (sel: string) => (sel === ".file" ? [file] : sel === ".row.current" ? [...current].map((l) => rows[l]!) : []),
  };
  const inert = { classList: fakeEl([]).classList, dataset: {}, addEventListener() {}, textContent: "" };
  const fakeDocument = {
    getElementById: (id: string) =>
      id === "run" ? section : id === "path" ? path : id in controls ? controls[id] : id === "debrief-data" ? { textContent: JSON.stringify({ graph }) } : inert,
    addEventListener() {},
  };
  new Function("document", "window", "location", script)(fakeDocument, { addEventListener() {} }, { hash: "#file-x" });
  const classesOf = (b: typeof fn) => (["guess", "ran", "wrong", "missed"] as const).filter((c) => b.classList.contains(c));
  return {
    fn, arm, peeks, links, section, current, scrolled, classesOf,
    pickScenario: (value: string) => { controls["run-scenario"]!.value = value; click["run-scenario:change"]!({ target: { value } }); },
    clickBox: (b: typeof fn) => click["run:click"]!({ target: b }),
    clickLink: (a: (typeof links)[number]) => {
      const event = { target: a, prevented: false, preventDefault() { this.prevented = true; } };
      click["run:click"]!(event);
      return event.prevented;
    },
    pressKey: (b: typeof fn, key: string) => {
      const event = { key, target: b, prevented: false, preventDefault() { this.prevented = true; } };
      click["run:keydown"]!(event);
      return event.prevented;
    },
    reveal: () => click["run-reveal:click"]!({}),
    before: () => click["run-before:click"]!({}),
  };
};

test("guess two boxes, Reveal: reached ones are ran, a wrong guess is wrong, an unguessed reached one is missed, and changing the scenario clears it", () => {
  // Arrange: "pick > a" reaches only the branch; guess the branch and the function
  const page = runPage();
  page.pickScenario("pick > a");
  // Act
  page.clickBox(page.fn);
  page.clickBox(page.arm);
  assert.deepEqual([page.classesOf(page.fn), page.classesOf(page.arm)], [["guess"], ["guess"]]);
  page.reveal();
  // Assert: the function was guessed but did not run; the branch was guessed and ran
  assert.deepEqual(page.classesOf(page.fn), ["guess", "wrong"]);
  assert.deepEqual(page.classesOf(page.arm), ["guess", "ran"]);
  // A reached box nobody guessed is missed
  page.pickScenario("pick > a");
  page.clickBox(page.fn);
  page.reveal();
  assert.deepEqual([page.classesOf(page.fn), page.classesOf(page.arm)], [["guess", "wrong"], ["ran", "missed"]]);
  // Changing the scenario clears every mark
  page.pickScenario("pick > <b>");
  assert.deepEqual([page.classesOf(page.fn), page.classesOf(page.arm)], [[], []]);
});

test("a click opens that box's peek and its Open in reader link, even with no scenario picked, and guesses nothing", () => {
  const page = runPage();
  page.clickBox(page.arm);
  assert.deepEqual(page.peeks.filter((p) => !p.hidden).map((p) => [p.dataset.box, p.classList.contains("head")]), [["server/a.ts:3", true]]);
  assert.deepEqual(page.links.map((a) => a.hidden), [true, false]);
  assert.deepEqual(page.classesOf(page.arm), []);
  page.clickBox(page.fn);
  assert.deepEqual(page.peeks.filter((p) => !p.hidden).map((p) => p.dataset.box), ["server/a.ts#pick"]);
  assert.deepEqual(page.links.map((a) => a.hidden), [false, true]);
});

test("before (main) shows base peeks where a box has one, and toggles show-base so new boxes are marked", () => {
  const page = runPage();
  page.clickBox(page.fn);
  page.clickBox(page.arm);
  page.before();
  assert.ok(page.section.classList.contains("show-base"));
  // The branch is new and has no base peek, so it keeps its head peek
  assert.deepEqual(page.peeks.filter((p) => !p.hidden).map((p) => [p.dataset.box, p.classList.contains("base")]), [["server/a.ts:3", false]]);
  page.clickBox(page.fn);
  assert.deepEqual(page.peeks.filter((p) => !p.hidden).map((p) => [p.dataset.box, p.classList.contains("base")]), [["server/a.ts#pick", true]]);
  page.before();
  assert.ok(!page.section.classList.contains("show-base"));
  assert.deepEqual(page.peeks.filter((p) => !p.hidden).map((p) => p.classList.contains("head")), [true]);
});

test("Open in reader shows the box's first line in the reader, marking the row current", () => {
  const page = runPage();
  assert.equal(page.clickLink(page.links[1]!), true, "the browser's own jump to #path is cancelled");
  assert.deepEqual([...page.current], ["3"]);
  assert.deepEqual(page.scrolled, ["3"]);
  page.clickLink(page.links[0]!);
  assert.deepEqual([...page.current], ["1"], "the old current row is cleared");
});

test("Enter and Space on a focused box do what a click does, and other keys do nothing", () => {
  const page = runPage();
  page.pickScenario("pick > a");
  assert.equal(page.pressKey(page.arm, "Enter"), true);
  assert.deepEqual(page.classesOf(page.arm), ["guess"]);
  assert.deepEqual(page.peeks.filter((p) => !p.hidden).map((p) => p.dataset.box), ["server/a.ts:3"]);
  page.pressKey(page.fn, " ");
  assert.deepEqual(page.classesOf(page.fn), ["guess"]);
  assert.equal(page.pressKey(page.fn, "a"), false);
  assert.deepEqual(page.classesOf(page.fn), ["guess"]);
});

// A learning report with a little of everything; `untracked` and `settings` are the parts the tests below vary.
const learned: LearningReport = {
  targets: {
    costUsd: { hit: 3, missed: 2, none: 1, worst: [{ id: "S-9", variance: 2.5 }] },
    reviewRounds: { hit: 5, missed: 0, none: 1, worst: [] },
    fixAttempts: { hit: 4, missed: 1, none: 1, worst: [] },
    minutes: { hit: 6, missed: 0, none: 0, worst: [] },
  },
  settings: [
    { at: "2026-12-10", key: "profile.review", from: "small", to: "large", why: "reviews kept missing", state: "kept" },
    { at: "2026-12-12", key: "profile.plan", from: "large", to: "small", why: "plans were cheap", state: "rolled back" },
  ],
  promotions: [
    {
      at: "2026-12-10",
      key: "profile.review",
      from: "small",
      to: "large",
      why: "reviews kept missing",
      after: { successShare: 0.8, medianCost: 1.25, meanRounds: 1.5, count: 4 },
      before: { successShare: 0.5, medianCost: 2, meanRounds: 2.5, count: 6 },
    },
  ],
  memory: { off: { at: "2026-12-05", missed: ["Missed the cost bar"] }, memoryStories: 7, holdoutStories: 3, bar: null, progress: "3 of 12 each" },
  mistakes: { shown: { n: 3, recurred: 1 }, held: { n: 2, recurred: 0 }, enough: false },
  corrections: [{ repo: "orch", id: "a/b", kind: "activated", category: "style", area: null, phrase: "Prefer early returns", count: 2, at: "2026-12-20" }],
  trend: {
    points: [
      { id: "S-1", costUsd: 2, reviewRounds: 3, exploration: 0.4 },
      { id: "S-2", costUsd: 1, reviewRounds: 1, exploration: 0.2 },
    ],
    costUsd: { then: 2, now: 1 },
    reviewRounds: { then: 3, now: 1 },
    exploration: { then: 0.4, now: null },
  },
  untracked: { count: 2, total: 8, all: false },
  relatedStory: { enough: true, shown: { n: 6, costUsd: 0.8, reviewRounds: 0.5, successShare: 0.5 }, held: { n: 5, costUsd: 1.4, reviewRounds: 1, successShare: 0.2 } },
  expectedResult: { enough: true, shown: { n: 6, costUsd: 0.8, reviewRounds: 1 }, holdout: { n: 5, costUsd: 1.4, reviewRounds: 2 } },
  routing: {
    plan: { trial: { n: 3, costRatio: null, extraRounds: null, successShare: null }, usual: { n: 9, costRatio: 1, extraRounds: 1, successShare: 1 }, enough: false },
    implement: { trial: { n: 12, costRatio: 0.6, extraRounds: 1.5, successShare: 0.75 }, usual: { n: 20, costRatio: 1.25, extraRounds: 2, successShare: 0.9 }, enough: true },
    review: { trial: { n: 0, costRatio: null, extraRounds: null, successShare: null }, usual: { n: 0, costRatio: null, extraRounds: null, successShare: null }, enough: false },
    fix: { trial: { n: 0, costRatio: null, extraRounds: null, successShare: null }, usual: { n: 0, costRatio: null, extraRounds: null, successShare: null }, enough: false },
  },
  seatRouting: {
    ladder: { routed: { n: 3, costUsd: null, meanRounds: null, successShare: null }, usual: { n: 20, costUsd: 1, meanRounds: 1, successShare: 1 }, enough: false },
    small: { routed: { n: 12, costUsd: 0.5, meanRounds: 1.5, successShare: 0.75 }, usual: { n: 20, costUsd: 1, meanRounds: 2, successShare: 0.9 }, enough: true },
    r2: { routed: { n: 0, costUsd: null, meanRounds: null, successShare: null }, usual: { n: 20, costUsd: 1, meanRounds: 2, successShare: 0.9 }, enough: false },
  },
  overhead: {
    weeks: [
      { start: "2026-12-11", spend: 0.3, wall: 0.1, failures: 3, hasData: true },
      { start: "2026-12-18", spend: null, wall: null, failures: 0, hasData: false },
      { start: "2026-12-25", spend: 0.05, wall: 0.08, failures: 1, hasData: true },
    ],
    direction: "down",
  },
  sc: [
    {
      provider: "unknown",
      n: { memory: 0, holdout: 0 },
      sc1: { memory: null, holdout: null, verdict: "not enough data yet" },
      sc2: { memory: null, holdout: null, verdict: "not enough data yet" },
      sc3: { memory: null, holdout: null, verdict: "not enough data yet" },
      sc4: { memory: null, holdout: null, verdict: "not enough data yet", outside: { memory: 0, holdout: 0 } },
    },
  ],
};

const section = (html: string) => /<section id="learned">[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";

test("the learned section and its nav link show what the loop learned, in plain lines", () => {
  // Arrange and act
  const html = debriefPage({ ...data, learned });
  const learnedHtml = section(html);

  // Assert: the anchor and nav link exist, and every part of the report reads as a line.
  assert.ok(html.includes('<a href="#learned">'), "nav link");
  for (const text of [
    "Cost: 3 hit, 2 missed",
    "Review rounds: 5 hit, 0 missed",
    "profile.review: small → large (kept)",
    "profile.plan: large → small (rolled back)",
    "2026-12-10",
    "since: 4 stories, 80% success, median $1.25, 1.5 rounds",
    "before: 6 stories, 50% success, median $2.00, 2.5 rounds",
    "Memory turned off 2026-12-05: Missed the cost bar",
    "7 memory stories, 3 holdout stories",
    "3 of 12 each",
    "Known mistakes: not enough data (3 shown, 2 held)",
    "Prefer early returns",
    "Cost: 2 → 1",
    "2 of 8 stories came through paths that don't record targets",
  ]) {
    assert.ok(learnedHtml.includes(text), text);
  }
  assert.match(learnedHtml, /<svg[^>]*><path d="M0,[\d.]+ L[\d.]+,[\d.]+"/, "the trend sparkline");
  assert.ok(!/<button/.test(learnedHtml), "read-only");
});

test("Known mistakes line shows recurrence when there is enough data", () => {
  const html = debriefPage({ ...data, learned: { ...learned, mistakes: { shown: { n: 6, recurred: 1 }, held: { n: 5, recurred: 3 }, enough: true } } });
  assert.ok(section(html).includes("Known mistakes: recurred 1/6 shown vs 3/5 held"));
});

test("the learned section has an Outcome criteria group with the SC lines", () => {
  const html = section(debriefPage({ ...data, learned }));
  assert.ok(html.includes("<h3>Outcome criteria</h3>"), "group heading");
  for (const text of [
    "SC-1 cost per story: not enough data yet (memory 0, holdout 0 of 12 each)",
    "SC-4 no human involvement: not enough data yet",
    "Seat routing, cheaper ladder: not enough data yet (routed 3, usual 20 of 12 each)",
    "Seat routing, small story: routed 12 stories, median $0.50, 1.5 rounds, 75% success vs usual 20 stories, median $1.00, 2 rounds, 90% success",
    "Seat routing, review round 2 step-down: not enough data yet (routed 0, usual 20 of 12 each)",
    "human = a `you` line in the story&#39;s decision log; exception = the story also has an alert",
  ]) {
    assert.ok(html.includes(text), text);
  }
});

test("a rolled-back promotion shows its rollback date and reason, and the rollback is listed", () => {
  // Arrange: the fixture's promotion was rolled back on 12-14 to the default.
  const [promoted] = learned.promotions;
  const rollback = { at: "2026-12-14", key: "profile.review", from: "large", to: null, why: "success 0.5 against 0.8", rollback: true as const, after: null, before: null };
  const html = section(debriefPage({ ...data, learned: { ...learned, promotions: [rollback, { ...promoted, rolledBack: { at: "2026-12-14", why: "success 0.5 against 0.8" } }] } }));

  // Assert: the promotion line ends with the rollback, and the rollback has its own line.
  assert.ok(html.includes("rolled back 2026-12-14: success 0.5 against 0.8</li>"), "promotion line");
  assert.ok(html.includes("2026-12-14 profile.review rolled back large → default: success 0.5 against 0.8"), "rollback line");
});

test("when every merged story is untracked the section says so instead of listing targets", () => {
  const html = section(debriefPage({ ...data, learned: { ...learned, untracked: { count: 8, total: 8, all: true } } }));
  const sentence = "Every merged story came through factory or pipeline merges, which don't record targets, tune settings or route models.";
  assert.equal(html.split(sentence).length - 1, 3, "targets, settings and promotions each say so");
  assert.ok(!html.includes("Cost: 3 hit") && !html.includes("No setting changes.") && !html.includes("No promotions."));
});

test("without a report there is no learned section or nav link, and the output is the same for the same input", () => {
  const without = debriefPage(data);
  assert.ok(!without.includes('id="learned"') && !without.includes('href="#learned"'));
  const nulled = debriefPage({ ...data, learned: null });
  assert.ok(!nulled.includes('id="learned"') && !nulled.includes('href="#learned"'));
  assert.equal(debriefPage({ ...data, learned }), debriefPage({ ...data, learned: structuredClone(learned) }));
});

test("text in the report is escaped", () => {
  const html = section(debriefPage({ ...data, learned: { ...learned, corrections: [{ ...learned.corrections[0]!, phrase: "<img src=x>" }] } }));
  assert.ok(html.includes("&lt;img src=x&gt;") && !html.includes("<img"));
});

test("Expected result line shows the medians per side, or not enough data under the minimum", () => {
  // Arrange and act
  const enough = section(debriefPage({ ...data, learned }));
  const few = section(debriefPage({ ...data, learned: { ...learned, expectedResult: { ...learned.expectedResult, enough: false } } }));

  // Assert: with enough stories each side reads n and its medians; otherwise only "not enough data".
  assert.ok(enough.includes("Expected result: with it 6 stories, cost 0.8x, rounds 1x; without it 5 stories, cost 1.4x, rounds 2x"), enough);
  assert.ok(few.includes("Expected result: not enough data"), few);
  assert.ok(!few.includes("without it"), "no numbers when not enough");
});

test("Related story line shows shown against held, or not enough data under the minimum", () => {
  const enough = section(debriefPage({ ...data, learned }));
  const few = section(debriefPage({ ...data, learned: { ...learned, relatedStory: { ...learned.relatedStory, enough: false } } }));

  assert.ok(enough.includes("Related story: shown 6 stories, cost $0.80, 0.5 rounds, 50% success; held 5 stories, cost $1.40, 1 rounds, 20% success"), enough);
  assert.ok(few.includes("Related story: not enough data yet (6 shown, 5 held)"), few);
});

test("Routing group lists each step's trial against usual, or not enough data under 10 trials", () => {
  // Arrange and act
  const html = section(debriefPage({ ...data, learned }));

  // Assert: Implement reads both sides; the other steps only say not enough data, with no numbers.
  assert.ok(html.includes("<h3>Routing</h3>"), "group title");
  assert.ok(html.includes("implement: trial 12 stories, cost 0.6x, 1.5 extra rounds, 75% success; usual 20 stories, cost 1.25x, 2 extra rounds, 90% success"), html);
  for (const step of ["plan", "review", "fix"]) assert.ok(html.includes(`<li>${step}: not enough data</li>`), step);
  assert.ok(html.indexOf("<h3>Promotions</h3>") < html.indexOf("<h3>Routing</h3>"), "after Promotions");
});

test("Routing line says none, not no%, for a side with no stories", () => {
  // Arrange: enough trials, but no usual stories to compare against.
  const empty = { n: 0, costRatio: null, extraRounds: null, successShare: null };
  const noUsual = { ...learned, routing: { ...learned.routing, implement: { trial: learned.routing.implement.trial, usual: empty, enough: true } } };
  // Act
  const html = section(debriefPage({ ...data, learned: noUsual }));
  // Assert
  assert.ok(html.includes("usual 0 stories, cost none, none extra rounds, none success"), html);
  assert.ok(!html.includes("no%"), "no no%");
});

test("the Trend section shows the loop overhead weeks and direction against the 15% line", () => {
  // Act
  const html = section(debriefPage({ ...data, learned }));

  // Assert
  assert.ok(html.includes("Loop overhead, week of 2026-12-11: spend 30%, wall 10%, 3 failures, over 15%"));
  assert.ok(html.includes("Loop overhead is trending down (15% line)"));
});
