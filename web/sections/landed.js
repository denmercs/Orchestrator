// The Landed section: every merged story, newest first. Render only; the search and phase filter run on the server.
import { html } from "../vendor/htm-preact-standalone.module.js";

const DASH = "—";
const LIVE = { live: "● live", "not-live": "○ not live", unknown: "? unknown" };

// A missing value is a dash, never 0.
const num = (n) => (n === null || n === undefined ? DASH : String(n));

// Cost in USD, cycle time in minutes, the rest as a percentage. A missing target says so; a missing actual is a dash.
const pct = (n) => `${+(n * 100).toFixed(1)}%`;
const METRICS = [
  ["cost", "Cost per story", (n) => `$${n.toFixed(2)}`],
  ["cycleMinutes", "Step cycle time", (n) => `${+n.toFixed(1)} min`],
  ["errorRate", "Step error rate", pct],
  ["stuckRate", "Stuck rate", pct],
  ["completion", "Completion rate", pct, (n) => (n >= 0.5 ? "finished alone" : "needed you")],
];

// Target beside actual for the shown repo; a breached metric is marked.
const Targets = ({ targets }) => html`
  <table class="landed targets" aria-label="Targets and actuals">
    <thead><tr><th>Metric</th><th>Target</th><th>Actual</th><th></th></tr></thead>
    <tbody>${METRICS.map(([key, label, fmt, latest = fmt]) => {
      const m = targets[key];
      return html`<tr key=${key}><td>${label}</td><td>${m.target === null ? "no target yet" : fmt(m.target)}</td><td>${m.actual === null ? DASH : latest(m.actual)}</td><td>${m.breach ? "off target" : ""}</td></tr>`;
    })}</tbody>
  </table>`;

const storyHref = (base, row) => `${base}story/${encodeURIComponent(row.id)}?repo=${encodeURIComponent(row.repo)}&initiative=${encodeURIComponent(row.initiative)}`;

export const Landed = ({ rows, base, onCopy, targets = null }) => html`
  <section aria-label="Landed">
    <h2>Landed</h2>
    ${targets ? html`<${Targets} targets=${targets} />` : ""}
    ${rows.length === 0 ? html`<p class="empty">Nothing landed yet.</p>` : html`
      <table class="landed">
        <thead><tr><th>Story</th><th>Title</th><th>PR</th><th>Commit</th><th>Files</th><th>Tests</th><th>Untested changed lines</th><th>Live</th></tr></thead>
        <tbody>${rows.map((r) => html`
          <tr key=${`${r.repo}/${r.initiative}/${r.id}`} class="clickable" onClick=${(e) => { if (!e.target.closest("a, button")) location.href = storyHref(base, r); }}>
            <td><a href=${storyHref(base, r)}>${r.id}</a></td>
            <td>${r.title}</td>
            <td>${r.pr === null ? DASH : `#${r.pr}`}</td>
            <td>${r.commit ? html`<button class="chip" title="Copy the commit" onClick=${() => onCopy(r.commit)}>${r.commit.slice(0, 7)}</button>` : DASH}</td>
            <td>${num(r.files)}</td>
            <td>${r.tests ? `${r.tests.passed}/${r.tests.total}` : DASH}</td>
            <td>${num(r.untestedChangedLines)}</td>
            <td>${LIVE[r.live] ?? LIVE.unknown}</td>
          </tr>`)}</tbody>
      </table>`}
  </section>`;
