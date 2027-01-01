import type { DebriefNotes } from "../shared/debrief-notes";
import type { MotionClaim } from "../shared/motion-brief";
import type { DriftReport, DriftRow } from "./debrief-drift";
import type { ChangedFile } from "./debrief-git";
import type { Graph } from "./debrief-graph";
import type { Reader, ReaderFile, ReaderNote } from "./debrief-reader";
import type { ExpectationsReport } from "./debrief-expectations";
import type { MotionResult } from "./motion-brief";
import { mistakesLine, overheadTrendLines, relatedLine, scLines, seatRoutingLines, sparkPath } from "../shared/learning-report";
import type { LearningReport, TargetMetric } from "./learning-report";

// The Debrief page (see CONTEXT.md, "Debrief renderer"): one fixed template, one file, its own CSS,
// no network. The data is embedded as JSON with sorted keys, so the same inputs give the same bytes.

export type DebriefPageData = {
  summary: string | null;
  branch: string;
  base: string;
  sha: string;
  date: string;
  files: ChangedFile[];
  drift: DriftReport;
  expectations: ExpectationsReport;
  problems: string[];
  notes: DebriefNotes | null;
  reader?: Reader | null; // the code reader data; renderDebrief always passes it
  graph?: Graph; // the See it run graph; absent when there is no merge base
  motion?: MotionResult | null; // the Motion brief section shows only when given
  learned?: LearningReport | null; // the What it learned section shows only when given
};

const esc = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const sorted = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(sorted)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([key, inner]) => [key, sorted(inner)]),
        )
      : value;

const STYLE = `
body { font: 15px/1.5 system-ui, sans-serif; margin: 0; background: #18181b; color: #e4e4e7; }
header, section, nav { max-width: 60rem; margin: 0 auto; padding: 1rem 1.5rem; }
nav a { color: #38bdf8; margin-right: 1rem; }
h1 { font-size: 1.4rem; margin: 0 0 .5rem; }
h2 { font-size: 1.1rem; border-bottom: 1px solid #3f3f46; padding-bottom: .25rem; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: .25rem 1rem; margin: 0; }
dt { color: #a1a1aa; }
code, li.file { font-family: ui-monospace, monospace; }
.status { display: inline-block; width: 1.5rem; color: #a1a1aa; }
.problems li { color: #fbbf24; }
.soon { color: #71717a; font-style: italic; }
button { background: #0369a1; color: #fff; border: 0; border-radius: .375rem; padding: .5rem 1.25rem; font: inherit; cursor: pointer; }
#done-note, #copy-note { margin-left: 1rem; }
textarea { width: 100%; height: 16rem; margin-top: .5rem; background: #27272a; color: inherit; border: 1px solid #3f3f46; font: 13px/1.4 ui-monospace, monospace; }
h3 { font-size: 1rem; margin: 1rem 0 .25rem; }
#path { max-width: 80rem; }
.bar { display: flex; flex-wrap: wrap; gap: .5rem; margin-bottom: .5rem; }
.bar button, .tab, .tree-file, .gap, .stop { background: #27272a; color: inherit; border: 1px solid #3f3f46; padding: .15rem .6rem; }
.bar button.on, .tab.on { background: #0369a1; }
.reader { display: grid; grid-template-columns: 16rem 1fr; gap: 1rem; }
.tree { list-style: none; margin: 0; padding: 0; }
.tree-file { display: block; width: 100%; text-align: left; font: 12px ui-monospace, monospace; }
.stops { margin: .5rem 0 0; padding-left: 1.25rem; font-size: 13px; }
.stop { border: 0; background: none; color: #38bdf8; text-align: left; padding: 0; }
.row { display: flex; font: 13px/1.5 ui-monospace, monospace; white-space: pre; }
.row code { font: inherit; }
.ln { flex: none; width: 3rem; text-align: right; padding-right: .75rem; color: #71717a; }
.row.del { background: #450a0a; }
.view-final .row.del, .view-final .deleted-msg ~ .row, .view-diff .deleted-msg { display: none; }
.view-diff .row.add { background: #052e16; }
.row.ran .ln::before { content: "\\25B6 "; color: #86efac; }
.row.current { outline: 1px solid #38bdf8; }
.scope-changes .row[data-gap]:not(.open) { display: none; }
.scope-full .gap, .gap.open { display: none; }
.gap { display: block; width: 100%; color: #a1a1aa; font: 12px ui-monospace, monospace; }
.note { margin: .25rem 0 .25rem 3.75rem; padding: .25rem .5rem; border-left: 3px solid #a1a1aa; background: #27272a; }
.note.decision { border-color: #38bdf8; }
.note.watch { border-color: #fbbf24; }
.note p { margin: .25rem 0 0; color: #a1a1aa; }
.k { color: #c084fc; }
.s { color: #86efac; }
.c { color: #71717a; font-style: italic; }
.n { color: #fdba74; }
.sym.def { text-decoration: underline; cursor: pointer; }
table { border-collapse: collapse; width: 100%; }
#run svg { max-width: 100%; height: auto; display: block; margin: .5rem 0; }
.edge { stroke: #71717a; stroke-width: 1.5; }
.edge.contains { stroke-dasharray: 4 3; }
.box { cursor: pointer; }
.box rect { fill: #27272a; stroke: #3f3f46; stroke-width: 1.5; }
.box text { fill: #e4e4e7; font: 12px ui-monospace, monospace; pointer-events: none; }
.box.pill rect { fill: #1f2937; }
.box.guess rect { stroke: #38bdf8; }
.box.ran rect { fill: #052e16; stroke: #86efac; }
.box.wrong rect { fill: #450a0a; stroke: #f87171; }
.box.missed rect { stroke: #fbbf24; stroke-dasharray: 4 3; }
.show-base .box[data-new="true"] rect { stroke-dasharray: 4 3; stroke: #c084fc; }
.peek { background: #27272a; padding: .5rem; margin: .5rem 0 0; overflow-x: auto; font: 13px/1.5 ui-monospace, monospace; }
.open-reader { color: #38bdf8; font-size: 13px; }
th, td { text-align: left; vertical-align: top; padding: .25rem .5rem; border-bottom: 1px solid #3f3f46; }
`;

const SCRIPT = `
const button = document.getElementById("done");
const note = document.getElementById("done-note");
const board = "Couldn't reach the board. Open this page from the board to press Done.";
button.addEventListener("click", async () => {
  try {
    const response = await fetch("done", { method: "POST" });
    note.textContent = response.ok ? "Done. Recorded that you read it." : board;
  } catch {
    note.textContent = board;
  }
});
// The Copy button must work with the page opened as a local file, where the clipboard API can be missing.
const copy = document.getElementById("copy-motion");
copy?.addEventListener("click", async () => {
  const area = document.getElementById("motion-text");
  try {
    await navigator.clipboard.writeText(area.value);
  } catch {
    area.select();
    document.execCommand("copy");
  }
  document.getElementById("copy-note").textContent = "Copied.";
});
// The code reader: the markup is all server-side, so this only toggles classes and hidden.
const path = document.getElementById("path");
const data = JSON.parse(document.getElementById("debrief-data").textContent);
const defs = data.reader?.defs ?? {};
const scenarios = data.reader?.scenarios ?? [];
const files = [...path.querySelectorAll(".file")];
const stops = [...path.querySelectorAll(".stop")];
const symNote = document.getElementById("sym-note");
let at = -1;
const open = (file) => {
  files.forEach((f) => (f.hidden = f.dataset.file !== file));
  path.querySelectorAll(".tab").forEach((t) => {
    if (t.dataset.file === file) t.hidden = false;
    t.classList.toggle("on", t.dataset.file === file);
  });
};
const swap = (cls, kind, value) => cls.replace(new RegExp(kind + "-[a-z]+"), kind + "-" + value);
const expand = (file, gap) => file.querySelectorAll('[data-gap="' + gap + '"]').forEach((e) => e.classList.add("open"));
const show = (name, line) => {
  open(name);
  const file = files.find((f) => f.dataset.file === name);
  const row = file?.querySelector('[data-line="' + line + '"]');
  if (!row) return;
  if (row.dataset.gap) expand(file, row.dataset.gap);
  path.querySelectorAll(".row.current").forEach((r) => r.classList.remove("current"));
  row.classList.add("current");
  row.scrollIntoView({ block: "center" });
};
// Picking a scenario marks the rows it ran, in every file it touched; "No scenario" only clears.
document.getElementById("scenario")?.addEventListener("change", (e) => {
  path.querySelectorAll(".row.ran").forEach((r) => r.classList.remove("ran"));
  const lines = scenarios.find((s) => s.name === e.target.value)?.lines ?? {};
  for (const name of Object.keys(lines)) {
    const file = files.find((f) => f.dataset.file === name);
    lines[name].forEach((n) => file?.querySelector('.row[data-line="' + n + '"]')?.classList.add("ran"));
  }
});
const go = (i) => {
  if (!stops.length) return;
  at = (i + stops.length) % stops.length;
  show(stops[at].dataset.file, stops[at].dataset.line);
};
const fromHash = () => {
  const hit = document.getElementById(decodeURIComponent(location.hash.slice(1)));
  if (hit?.classList.contains("file")) open(hit.dataset.file);
};
path.addEventListener("click", (e) => {
  const on = (selector) => e.target.closest(selector);
  const toggle = on("[data-scope], [data-view]");
  if (toggle) {
    const kind = toggle.dataset.scope ? "scope" : "view";
    path.className = swap(path.className, kind, toggle.dataset[kind]);
    path.querySelectorAll("[data-" + kind + "]").forEach((b) => b.classList.toggle("on", b === toggle));
  } else if (on(".tree-file, .tab")) open(on(".tree-file, .tab").dataset.file);
  else if (on(".gap")) expand(on(".file"), on(".gap").dataset.gap);
  else if (on("#prev")) go(at - 1);
  else if (on("#next")) go(at + 1);
  else if (on(".stop")) go(stops.indexOf(on(".stop")));
  else if (on(".sym")) {
    const name = on(".sym").dataset.sym;
    symNote.hidden = !!defs[name];
    symNote.textContent = name + " is not changed in this PR.";
    if (defs[name]) show(defs[name].file, defs[name].line);
  }
});
document.addEventListener("keydown", (e) => {
  if (e.target.closest("textarea, input") || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === "j") go(at + 1);
  if (e.key === "k") go(at - 1);
});
// See it run: guess which boxes a scenario reaches, then Reveal. Guesses live only in the DOM, as the guess class.
if (data.graph?.boxes?.length) {
  const run = document.getElementById("run");
  const pick = document.getElementById("run-scenario");
  const boxes = [...run.querySelectorAll(".box")];
  let peeked = "";
  const clear = () => {
    run.classList.remove("revealed");
    boxes.forEach((b) => ["guess", "ran", "wrong", "missed"].forEach((c) => b.classList.remove(c)));
  };
  const showPeek = () => {
    const base = run.classList.contains("show-base");
    const both = [...run.querySelectorAll(".peek")].filter((p) => p.dataset.box === peeked);
    const want = base && both.some((p) => p.classList.contains("base")) ? "base" : "head";
    run.querySelectorAll(".peek").forEach((p) => (p.hidden = !(p.dataset.box === peeked && p.classList.contains(want))));
    run.querySelectorAll(".open-reader").forEach((a) => (a.hidden = a.dataset.box !== peeked));
  };
  pick?.addEventListener("change", clear);
  document.getElementById("run-reveal").addEventListener("click", () => {
    if (!pick?.value) return;
    const reached = data.graph.reached?.[pick.value] ?? [];
    run.classList.add("revealed");
    boxes.forEach((b) => {
      const ran = reached.includes(b.dataset.box);
      const guessed = b.classList.contains("guess");
      b.classList.toggle("ran", ran);
      b.classList.toggle("wrong", guessed && !ran);
      b.classList.toggle("missed", ran && !guessed);
    });
  });
  document.getElementById("run-before").addEventListener("click", () => {
    run.classList.toggle("show-base");
    showPeek();
  });
  const activate = (e) => {
    const box = e.target.closest(".box");
    const link = e.target.closest(".open-reader");
    if (box) {
      // A guess is open while a scenario is picked and not yet revealed.
      if (pick?.value && !run.classList.contains("revealed")) box.classList.toggle("guess");
      peeked = box.dataset.box;
      showPeek();
    } else if (link) {
      // The link's own jump to #path would scroll back over the row show() just scrolled to.
      e.preventDefault();
      show(link.dataset.file, link.dataset.line);
    }
  };
  run.addEventListener("click", activate);
  run.addEventListener("keydown", (e) => {
    if ((e.key === "Enter" || e.key === " ") && e.target.closest(".box")) {
      e.preventDefault();
      activate(e);
    }
  });
}
window.addEventListener("hashchange", fromHash);
fromHash();
if (!location.hash.startsWith("#file-")) go(0);
`;

// The See it run section: the graph is drawn here on the server; the script only toggles classes (ran, wrong, missed, guess).
function runSection(graph: Graph | undefined, reader: Reader | null | undefined): string {
  if (!graph?.boxes.length) return `<section id="run"><h2>See it run</h2><p class="soon">No changed functions to draw.</p></section>`;
  const scenarios = reader?.scenarios ?? [];
  const picker = scenarios.length
    ? `<select id="run-scenario" aria-label="Scenario"><option value="">No scenario</option>${scenarios
        .map((s) => `<option value="${esc(s.name)}">${esc(s.name)}</option>`)
        .join("")}</select>`
    : `<span class="soon">No scenarios were recorded.</span>`;
  const centre = new Map(graph.boxes.map((b) => [b.id, { x: b.x + Math.floor(b.width / 2), y: b.y + Math.floor(b.height / 2) }]));
  const edges = graph.edges.flatMap((e) => {
    const from = centre.get(e.from);
    const to = centre.get(e.to);
    return from && to ? [`<line class="edge ${e.kind}" x1="${from.x}" y1="${from.y}" x2="${to.x}" y2="${to.y}"/>`] : [];
  });
  const boxes = graph.boxes.map(
    (b) => `<g class="box${b.kind === "branch" ? " pill" : ""}" data-box="${esc(b.id)}" data-new="${b.isNew}" tabindex="0" role="button" aria-label="${esc(b.label)}"><rect x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" rx="${b.kind === "branch" ? Math.floor(b.height / 2) : 6}"/><text x="${b.x + Math.floor(b.width / 2)}" y="${b.y + Math.floor(b.height / 2)}" text-anchor="middle" dominant-baseline="middle">${esc(b.label)}</text></g>`,
  );
  const peeks = graph.boxes.map(
    (b) =>
      `<pre class="peek head" data-box="${esc(b.id)}" hidden><code>${b.headHtml}</code></pre>` +
      (b.baseHtml === undefined ? "" : `<pre class="peek base" data-box="${esc(b.id)}" hidden><code>${b.baseHtml}</code></pre>`) +
      `<a class="open-reader" href="#path" data-box="${esc(b.id)}" data-file="${esc(b.path)}" data-line="${b.start}" hidden>Open in reader</a>`,
  );
  return `<section id="run" class="run-head"><h2>See it run</h2>
<div class="bar">${picker}<button type="button" id="run-reveal">Reveal</button><button type="button" id="run-before">before (main)</button></div>
<svg id="run-graph" viewBox="0 0 ${graph.width} ${graph.height}" width="${graph.width}" height="${graph.height}" role="img" aria-label="Changed functions and what calls them">
${edges.join("\n")}
${boxes.join("\n")}
</svg>
<div id="run-peek">${peeks.join("\n")}</div>
</section>`;
}

const list = (items: string[]) => `<ul>${items.map((item) => `<li>${item}</li>`).join("")}</ul>`;

// One drift row per fixed title; each item links to its changed file's list item.
const driftRow = (title: string, items: DriftRow | "unknown") =>
  `<dt>${title}</dt><dd>${
    items === "unknown"
      ? `<span class="soon">unknown \u2014 the plan names no paths</span>`
      : items.length
      ? list(items.map((i) => `<a href="#file-${esc(i.file)}"><code>${esc(i.file)}</code></a> ${esc(i.detail)}`))
      : `<span class="soon">none</span>`
  }</dd>`;

const driftSection = (drift: DriftReport) =>
  `<section id="drift"><h2>Drift</h2>
<dl>${driftRow("New dependencies", drift.dependencies)}${driftRow("Shared modules", drift.shared)}${driftRow("Public interface", drift.interface)}${driftRow("Outside story scope", drift.scope)}</dl>
</section>`;

const expectationsSection = ({ saved, rows }: ExpectationsReport) => {
  const body = !saved
    ? `<p class="soon">No expectations were saved at plan approval.</p>`
    : `<table>
<tr><th>Expected</th><th>Built</th><th>Scenario</th><th>Verdict</th></tr>
${rows
  .map(({ expected, built }) => {
    const left = expected === null ? "" : esc(expected);
    return built
      ? `<tr><td>${left}</td><td>${esc(built.text)}</td><td>${esc(built.scenario ?? "")}</td><td>${built.match}</td></tr>`
      : `<tr><td>${left}</td><td class="soon">Nothing built for this line</td><td></td><td></td></tr>`;
  })
  .join("\n")}
</table>`;
  return `<section id="expectations"><h2>Expectations</h2>${body}</section>`;
};

const claimRow = (title: string, claim: MotionClaim | null) =>
  `<dt>${title}</dt><dd>${
    claim
      ? esc(claim.text) + list(claim.refs.map((r) => `<code>${esc(r.file)}</code> ${r.side} <code>${esc(r.snippet)}</code>`))
      : `<span class="soon">None shown in the diff.</span>`
  }</dd>`;

function motionSection(motion: MotionResult): string {
  const brief = motion.text
    ? `<p>File: <code>${esc(motion.file ?? "")}</code></p>
<button id="copy-motion" type="button">Copy</button><span id="copy-note"></span>
<textarea id="motion-text" readonly>${esc(motion.text)}</textarea>`
    : `<p class="soon">No motion brief was written.</p>`;
  const problems = motion.problems.length ? `<ul class="problems">${motion.problems.map((p) => `<li>${esc(p)}</li>`).join("\n")}</ul>` : "";
  const cut = motion.cut.length
    ? `<p>Left out of the writer's diff for size:</p>${list(motion.cut.map((c) => `<code>${esc(c.path)}</code> (${c.reason})`))}`
    : "";
  const scenes = (motion.motion?.scenes ?? []).map(
    (scene, i) => `<h3>Scene ${i + 1}: ${esc(scene.name)}</h3>
<dl>${claimRow("Decision", scene.decision)}${claimRow("Instead of", scene.instead_of)}${claimRow("Because", scene.because)}</dl>`,
  );
  return `<section id="motion"><h2>Motion brief</h2>
${brief}
${problems}${cut}${scenes.join("\n")}
</section>`;
}

const NOTE_LABEL: Record<string, string> = { decision: "Decision", watch: "Watch", note: "Note" };

const noteRow = (n: ReaderNote) =>
  `<div class="note ${n.kind === "note" ? "note-plain" : esc(n.kind)}"><b>${esc(NOTE_LABEL[n.kind] ?? n.kind)}</b> ${esc(n.text)}${
    n.rejected ? `<p class="rejected">Instead: ${esc(n.rejected)}</p>` : ""
  }</div>`;

function fileView(file: ReaderFile, notes: ReaderNote[], hidden: boolean): string {
  const gapAt = new Map(file.gaps.map((g, i) => [g.from, { ...g, i }]));
  const gapOf = (index: number) => file.gaps.findIndex((g) => index >= g.from && index <= g.to);
  const body = file.binary
    ? `<p class="soon">Binary file, not shown.</p>`
    : (file.status === "D" ? `<p class="deleted-msg soon">Deleted in this PR.</p>` : "") +
      file.lines
        .map((line, index) => {
          const gap = gapAt.get(index);
          const g = gapOf(index);
          const fold = gap
            ? `<button type="button" class="gap" data-gap="${gap.i}" data-from="${gap.from}" data-to="${gap.to}">${gap.to - gap.from + 1} unchanged lines</button>`
            : "";
          const row = `<div class="row ${line.s}"${g >= 0 ? ` data-gap="${g}"` : ""}${line.n === null ? "" : ` data-line="${line.n}"`}><span class="ln">${line.n ?? ""}</span><code>${line.h}</code></div>`;
          const under = line.n === null ? "" : notes.filter((n) => n.file === file.path && n.line === line.n).map(noteRow).join("");
          return fold + row + under;
        })
        .join("\n");
  return `<div class="file" data-file="${esc(file.path)}" id="file-${esc(file.path)}"${hidden ? " hidden" : ""}>${body}</div>`;
}

function pathSection(reader: Reader | null | undefined): string {
  if (!reader?.files.length) return `<section id="path"><h2>Read the code</h2><p class="soon">No changed files to read.</p></section>`;
  const hide = reader.stops.length ? "" : " hidden";
  const button = (attr: string, value: string, label: string, on: boolean) =>
    `<button type="button" data-${attr}="${value}"${on ? ' class="on"' : ""}>${label}</button>`;
  const tree = reader.files.map(
    (f) => `<li><button type="button" class="tree-file" data-file="${esc(f.path)}"><span class="status">${esc(f.status)}</span>${esc(f.path)}</button></li>`,
  );
  const tabs = reader.files.map(
    (f, i) => `<button type="button" class="tab${i ? "" : " on"}" data-file="${esc(f.path)}"${i ? " hidden" : ""}>${esc(f.path)}</button>`,
  );
  const stops = reader.stops.map(
    (s) => `<li><button type="button" class="stop" data-file="${esc(s.file)}" data-line="${s.line}">${esc(s.file)}:${s.line} ${esc(s.why)}</button></li>`,
  );
  const picker = reader.scenarios.length
    ? `<select id="scenario" aria-label="Scenario"><option value="">No scenario</option>${reader.scenarios
        .map((s) => `<option value="${esc(s.name)}">${esc(s.name)} — ${s.passed ? "passed" : "failed"}</option>`)
        .join("")}</select>`
    : "";
  return `<section id="path" class="scope-changes view-final"><h2>Read the code</h2>
<div class="bar">${button("scope", "changes", "Changes only", true)}${button("scope", "full", "Full file", false)}${button("view", "final", "Final", true)}${button("view", "diff", "Diff", false)}
<button type="button" id="prev"${hide}>Prev</button><button type="button" id="next"${hide}>Next</button>${picker}</div>
<div class="reader"><div><ul class="tree">${tree.join("")}</ul><ol class="stops">${stops.join("")}</ol></div>
<div><div class="strip">${tabs.join("")}</div><p id="sym-note" class="soon" hidden></p>
${reader.files.map((f, i) => fileView(f, reader.notes, i > 0)).join("\n")}</div></div>
</section>`;
}

const TARGET_LABEL: Record<TargetMetric, string> = { costUsd: "Cost", reviewRounds: "Review rounds", fixAttempts: "Fix attempts", minutes: "Minutes" };

const ONLY_OUTSIDE = "Every merged story came through factory or pipeline merges, which don't record targets, tune settings or route models.";

const shown = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value) ?? "none");
const num = (n: number | null) => (n === null ? "none" : String(Math.round(n * 100) / 100));

// Read-only: the loop's learning report as plain lines. Same report, same bytes.
function learnedSection(report: LearningReport): string {
  const item = (text: string) => `<li>${esc(text)}</li>`;
  const group = (title: string, lines: string[], empty: string) =>
    `<h3>${title}</h3>${lines.length ? `<ul>${lines.join("\n")}</ul>` : `<p class="soon">${empty}</p>`}`;
  const { untracked, memory, mistakes, trend } = report;
  const targets = untracked.all
    ? `<p>${ONLY_OUTSIDE}</p>`
    : `${untracked.count > 0 ? `<p>${untracked.count} of ${untracked.total} stories came through paths that don't record targets.</p>` : ""}<ul>${(Object.keys(TARGET_LABEL) as TargetMetric[])
        .map((metric) => {
          const t = report.targets[metric];
          return item(`${TARGET_LABEL[metric]}: ${t.hit} hit, ${t.missed} missed${t.none ? `, ${t.none} with no target` : ""}${t.worst.length ? `; worst ${t.worst.map((w) => `${w.id} (${num(w.variance)}x)`).join(", ")}` : ""}`);
        })
        .join("\n")}</ul>`;
  const window = (label: string, n: { successShare: number; medianCost: number | null; meanRounds: number; count: number } | null) =>
    n ? `${label}: ${n.count} stories, ${Math.round(n.successShare * 100)}% success, median ${n.medianCost === null ? "none" : `$${n.medianCost.toFixed(2)}`}, ${num(n.meanRounds)} rounds` : `${label}: none yet`;
  const memoryLines = [
    ...(memory.off ? [`Memory turned off ${memory.off.at}: ${memory.off.missed.join("; ")}`] : []),
    `${memory.memoryStories} memory stories, ${memory.holdoutStories} holdout stories`,
    mistakesLine(mistakes),
    relatedLine(report.relatedStory),
    ...(memory.bar ? [`Pass bar: ${memory.bar.length ? memory.bar.join("; ") : "met"}`] : memory.progress ? [`Pass bar: ${memory.progress}`] : []),
  ];
  const { expectedResult: er } = report;
  const erSide = (label: string, side: { n: number; costUsd: number | null; reviewRounds: number | null }) => `${label} ${side.n} stories, cost ${num(side.costUsd)}x, rounds ${num(side.reviewRounds)}x`;
  const expectedLine = `Expected result: ${er.enough ? `${erSide("with it", er.shown)}; ${erSide("without it", er.holdout)}` : "not enough data"}`;
  const routeSide = (label: string, side: { n: number; costRatio: number | null; extraRounds: number | null; successShare: number | null }) =>
    `${label} ${side.n} stories, cost ${side.costRatio === null ? "none" : `${num(side.costRatio)}x`}, ${num(side.extraRounds)} extra rounds, ${side.successShare === null ? "none" : `${Math.round(side.successShare * 100)}%`} success`;
  const routingLines = (Object.keys(report.routing) as (keyof LearningReport["routing"])[]).map((step) => {
    const r = report.routing[step];
    return item(`${step}: ${r.enough ? `${routeSide("trial", r.trial)}; ${routeSide("usual", r.usual)}` : "not enough data"}`);
  });
  const costs = trend.points.flatMap((p) => (p.costUsd === null ? [] : [p.costUsd]));
  const spark = costs.length ? `<svg viewBox="0 0 120 24" width="120" height="24" role="img" aria-label="Cost per story"><path d="${sparkPath(costs, 120, 24)}" fill="none" stroke="#38bdf8"/></svg>` : "";
  return `<section id="learned"><h2>What it learned</h2>
<h3>Targets</h3>${targets}
${untracked.all ? `<h3>Settings</h3><p>${ONLY_OUTSIDE}</p>` : group("Settings", report.settings.map((c) => item(`${c.at} ${c.key}: ${shown(c.from)} → ${shown(c.to)} (${c.state}) ${c.why}`)), "No setting changes.")}
${untracked.all
  ? `<h3>Promotions</h3><p>${ONLY_OUTSIDE}</p>`
  : group("Promotions", report.promotions.map((p) =>
      item(
        p.rollback
          ? `${p.at} ${p.key} rolled back ${shown(p.from)} → ${p.to === null ? "default" : shown(p.to)}: ${p.why}`
          : `${p.at} ${p.key}: ${shown(p.from)} → ${shown(p.to)}; ${window("since", p.after)}; ${window("before", p.before)}${p.rolledBack ? `; rolled back ${p.rolledBack.at.slice(0, 10)}: ${p.rolledBack.why}` : ""}`,
      ),
    ), "No promotions.")}
${group("Routing", routingLines, "No routing.")}
<h3>Memory</h3><ul>${memoryLines.map(item).join("\n")}</ul>
<h3>Outcome criteria</h3><ul>${[...scLines(report.sc), ...seatRoutingLines(report.seatRouting)].map(item).join("\n")}</ul>
${group("Corrections", report.corrections.map((c) => item(`${c.at} ${c.kind} ${c.category}: ${c.phrase} (${c.count})`)), "No corrections.")}
<h3>Trend</h3><ul>${item(`Cost: ${num(trend.costUsd.then)} → ${num(trend.costUsd.now)}`)}${item(`Review rounds: ${num(trend.reviewRounds.then)} → ${num(trend.reviewRounds.now)}`)}${item(`Exploration: ${num(trend.exploration.then)} → ${num(trend.exploration.now)}`)}${overheadTrendLines(report.overhead).map(item).join("")}</ul>${spark}
<h3>Expected result</h3><ul>${item(expectedLine)}</ul>
</section>`;
}

export function debriefPage(data: DebriefPageData): string {
  const json = JSON.stringify(sorted(data)).replace(/</g, "\\u003c");
  const files = data.files.length
    ? data.files.map((f) => `<li class="file"><span class="status">${esc(f.status)}</span>${esc(f.path)}</li>`).join("\n")
    : `<li class="soon">No changed files.</li>`;
  const problems = data.problems.length
    ? `<ul class="problems">${data.problems.map((p) => `<li>${esc(p)}</li>`).join("\n")}</ul>`
    : `<p class="soon">None.</p>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Debrief: ${esc(data.branch)}</title>
<style>${STYLE}</style>
</head>
<body>
<header>
<h1>${esc(data.summary ?? "No summary: see problems below.")}</h1>
<dl>
<dt>Branch</dt><dd><code>${esc(data.branch)}</code></dd>
<dt>Base</dt><dd><code>${esc(data.base)}</code></dd>
<dt>Head</dt><dd><code>${esc(data.sha.slice(0, 7))}</code> · ${esc(data.date)}</dd>
</dl>
</header>
<nav><a href="#run">Run</a><a href="#path">Path</a><a href="#expectations">Expectations</a><a href="#drift">Drift</a><a href="#gate">Gate</a>${data.motion ? `<a href="#motion">Motion</a>` : ""}${data.learned ? `<a href="#learned">Learned</a>` : ""}</nav>
<section id="files"><h2>Changed files</h2><ul>
${files}
</ul></section>
<section id="problems"><h2>Problems</h2>${problems}</section>
${runSection(data.graph, data.reader)}
${pathSection(data.reader)}
${expectationsSection(data.expectations)}
${driftSection(data.drift)}
${data.motion ? motionSection(data.motion) : ""}
${data.learned ? learnedSection(data.learned) : ""}
<section id="gate"><h2>Gate</h2><button id="done" type="button">Done</button><span id="done-note"></span></section>
<script type="application/json" id="debrief-data">${json}</script>
<script>${SCRIPT}</script>
</body>
</html>
`;
}
