// The Coverage section: header, legend, file list with filters and sort, and the code view with its gutter circles.
// Render only; the server applied every rule (rows, %, filters, sort, cell names, the stops of n / N).
import { html, useEffect, useRef, useState } from "../vendor/htm-preact-standalone.module.js";

const SCOPES = [["changed", "Changed in story"], ["all", "All files"]];
const LAYERS = [["unit", "Unit"], ["e2e", "E2E"], ["both", "Both"]];
const SORTS = [["untested-changed", "Untested changed"], ["pct", "% tested"], ["path", "Path"]];

// The circle drawn in a gutter cell: filled green when tested, a hollow grey ring when not, a half-filled yellow circle when only some branches ran.
const Circle = ({ gutter }) => html`<svg class=${`circle ${gutter}`} viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
  ${gutter === "tested" ? html`<circle cx="6" cy="6" r="5" />` : html`<circle cx="6" cy="6" r="4.25" />`}
  ${gutter === "half" ? html`<path d="M6 1.75 A4.25 4.25 0 0 0 6 10.25 Z" />` : ""}
</svg>`;

const Legend = ({ block }) => html`<ul class="legend" aria-label="Legend">
  <li><${Circle} gutter="tested" /> tested</li>
  <li><${Circle} gutter="untested" /> not tested</li>
  <li class="amber"><${Circle} gutter="untested" /> changed and not tested</li>
  ${block
    ? html`<li aria-label="Half tested"><${Circle} gutter="half" /> half tested: a branch on the line never ran</li>`
    : html`<li class="disabled" aria-label="Half tested" aria-disabled="true"><${Circle} gutter="half" /> half tested — needs block coverage</li>`}
  <li><span class="bar-key" aria-hidden="true"></span> changed in this story</li>
</ul>`;

const testLine = (t) => `${t.id} · ${t.layer} · last ${t.last ?? "unknown"}${t.flaky ? " · flaky" : ""}`;

const Popover = ({ cell }) => {
  const { state, fn, tests, branches } = cell.popover;
  return html`<div class="popover" role="region" aria-label=${`Line ${cell.n} details`}>
    <p><strong>${state === "tested" ? "Tested" : state === "untested" ? "Not tested" : state === "half" ? "Half tested" : "Not code"}</strong>${state === "half" && branches ? ` · ${branches}` : ""}${cell.changed ? " · changed in this story" : ""}</p>
    ${fn ? html`<p>In ${fn}</p>` : ""}
    ${tests.length > 0 ? html`<p>Tested by</p><ul>${tests.map((t) => html`<li key=${t.id}>${testLine(t)}</li>`)}</ul>` : ""}
  </div>`;
};

const Chips = ({ label, options, value, onPick }) => html`<span role="group" aria-label=${label}>
  ${options.map(([id, text]) => html`<button class="chip" key=${id} aria-pressed=${value === id} onClick=${() => onPick(id)}>${text}</button> `)}
</span>`;

// `route` is { repo, initiative, story, path }; `onPath` records the chosen file in the address. `onTargets` hands the app the stops of n / N.
export const Coverage = ({ base, route, onPath, onTargets }) => {
  const [filters, setFilters] = useState({ scope: route.story ? "changed" : "all", layer: "both", sort: "untested-changed" });
  const [summary, setSummary] = useState(null);
  const [file, setFile] = useState(null);
  const [open, setOpen] = useState(null);
  const [pinned, setPinned] = useState(null);
  const [tick, setTick] = useState(0);
  const [fileTick, setFileTick] = useState(0);
  const [note, setNote] = useState(null);
  const [half, setHalf] = useState(false);
  const params = (extra) => new URLSearchParams({ repo: route.repo, ...(route.initiative ? { initiative: route.initiative } : {}), ...(route.story ? { story: route.story } : {}), ...extra });
  useEffect(() => {
    let stale = false;
    fetch(`${base}api/coverage?${params(filters)}`).then((r) => (r.ok ? r.json() : null)).then((v) => { if (!stale) setSummary(v); }).catch(() => {});
    return () => { stale = true; };
  }, [route.repo, route.initiative, route.story, filters.scope, filters.layer, filters.sort, tick]);
  // While a run goes, ask again every 2 s; when it ends, the file's circles are read again from the new map.
  const running = summary?.rerun?.state === "running";
  useEffect(() => {
    if (!running) return undefined;
    const timer = setInterval(() => setTick((t) => t + 1), 2000);
    return () => clearInterval(timer);
  }, [running]);
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !running) setFileTick((t) => t + 1);
    wasRunning.current = running;
  }, [running]);
  const rerun = async () => {
    setNote(null);
    const res = await fetch(`${base}api/act/rerun-tests`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repo: route.repo, initiative: route.initiative, storyId: route.story }) }).then((r) => r.json()).catch(() => null);
    if (res && !res.ok) setNote(res.error);
    setTick((t) => t + 1);
  };
  const path = route.path ?? summary?.rows[0]?.path ?? null;
  useEffect(() => {
    setOpen(null);
    setPinned(null);
    if (path === null) { setFile(null); onTargets({}); return; }
    let stale = false;
    fetch(`${base}api/coverage/file?${params({ path, layer: filters.layer, ...(half ? { half: "1" } : {}) })}`).then((r) => (r.ok ? r.json() : null)).then((v) => { if (!stale) { setFile(v); onTargets(v?.jumps ?? {}); } }).catch(() => {});
    return () => { stale = true; };
  }, [route.repo, route.initiative, route.story, path, filters.layer, half, fileTick]);
  if (summary === null) return html`<section aria-label="Coverage"><p class="empty">Loading…</p></section>`;
  const set = (key) => (value) => setFilters((f) => ({ ...f, [key]: value }));
  // Escape closes the popover, pinned or not.
  useEffect(() => {
    const close = (e) => { if (e.key === "Escape") { setOpen(null); setPinned(null); } };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, []);
  const block = summary.granularity === "block";
  const shown = pinned ?? open;
  const cell = (file?.cells ?? []).find((c) => c.n === shown) ?? null;
  const groups = [["code", "Code"], ["not code", "Not code"]].map(([id, title]) => [title, summary.rows.filter((r) => r.group === id)]).filter(([, rows]) => rows.length > 0);
  return html`
    <section aria-label="Coverage">
      <h2>${summary.header}</h2>
      ${summary.rerun ? html`<p><button class="chip" disabled=${summary.rerun.state === "running" || Boolean(summary.rerun.disabled)} title=${summary.rerun.disabled ?? undefined} onClick=${rerun}>Rerun tests</button>${summary.rerun.disabled ? html` <span class="meta">${summary.rerun.disabled}</span>` : ""}</p>` : ""}
      ${summary.rerun?.state === "failed" && summary.rerun.reason ? html`<p class="empty" role="alert">${summary.rerun.reason}</p>` : ""}
      ${note ? html`<p class="empty" role="alert">${note}</p>` : ""}
      ${summary.note ? html`<p class="meta">${summary.note}</p>` : ""}
      ${summary.message ? html`<p class="empty" role="status">${summary.message}</p>` : ""}
      <${Legend} block=${block} />
      <div class="actions">
        <${Chips} label="Scope" options=${SCOPES} value=${filters.scope} onPick=${set("scope")} />
        <${Chips} label="Test layer" options=${LAYERS} value=${filters.layer} onPick=${set("layer")} />
        ${block ? html`<label><input type="checkbox" checked=${half} onChange=${(e) => setHalf(e.target.checked)} /> Include half-tested in n/N</label>` : ""}
        <label>Sort <select aria-label="Sort" value=${filters.sort} onChange=${(e) => set("sort")(e.target.value)}>${SORTS.map(([id, text]) => html`<option key=${id} value=${id}>${text}</option>`)}</select></label>
      </div>
      <div class="coverage-body">
        <div class="files" aria-label="Files">
          ${groups.map(([title, rows]) => html`<h3 key=${title}>${title}</h3><ul>${rows.map((r) => html`
            <li key=${r.path}><button class="file" aria-current=${r.path === path ? "true" : undefined} onClick=${() => onPath(r.path)}>${r.path}<span class="meta">${r.pct === null ? "" : ` ${r.pct}%`}${r.untestedChanged > 0 ? ` · ${r.untestedChanged} untested changed` : ""}</span></button></li>`)}</ul>`)}
        </div>
        <div class="code" aria-label=${path ? `Code of ${path}` : "Code"}>
          ${(file?.cells ?? []).map((c) => html`
            <div class=${c.changed ? "line changed" : "line"} key=${c.n}>
              ${c.gutter === null ? html`<span class="gutter"></span>` : html`<button class=${`gutter cell ${c.gutter}${c.changed && c.gutter === "untested" ? " amber" : ""}`} data-line=${c.n} aria-label=${c.label}
                onKeyDown=${(e) => { if (e.key === "Enter") { e.preventDefault(); setOpen(c.n); } }}
                onClick=${(e) => { if (e.detail > 0) setPinned((p) => (p === c.n ? null : c.n)); }}
                onMouseEnter=${() => setOpen(c.n)}
                onMouseLeave=${() => setOpen((o) => (o === c.n ? null : o))}
                onBlur=${() => setOpen((o) => (o === c.n ? null : o))}><${Circle} gutter=${c.gutter} /></button>`}
              <span class="num">${c.n}</span><code>${c.text}</code>
            </div>`)}
          ${cell ? html`<${Popover} cell=${cell} />` : ""}
        </div>
      </div>
    </section>`;
};
