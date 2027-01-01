// The Story page: one story's header, trail, files, lineage, outcome and card. Render only; the server wrote every sentence.
import { html, useEffect, useState } from "../vendor/htm-preact-standalone.module.js";
import { VerifySection } from "./verify.js";

const DASH = "—";
const MARK = { done: "✓", current: "▶", failed: "✗", todo: "" };

// A missing count is a dash, never 0.
const num = (n) => (n === null || n === undefined ? DASH : String(n));
const when = (at) => new Date(at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
// Step time as text: "45s", "14m", "1h 05m". Null or missing is unknown and shows nothing.
export const duration = (ms) => {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
};
// A trail node's slowest tool calls as one line; "not available (<provider>)" for a node marked so, and nothing when there is no data at all.
export const SlowTools = ({ slowTools, slowToolsUnavailable }) =>
  slowTools?.length
    ? html`<span class="meta">slowest: ${slowTools.map((t) => `${t.name} ${duration(t.ms)}`).join(", ")}</span>`
    : slowToolsUnavailable?.length
      ? html`<span class="meta">${`slowest: not available (${slowToolsUnavailable.join(", ")})`}</span>`
      : "";
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// Where a story's page lives: under the page's own token, with its repo and initiative.
export const storyHref = (base, repo, initiative, id) => `${base}story/${encodeURIComponent(id)}?repo=${encodeURIComponent(repo)}&initiative=${encodeURIComponent(initiative)}`;

// Where Coverage opens for one of this story's files.
const coverageHref = (base, repo, initiative, story, path) => `${base}coverage?${new URLSearchParams({ repo, initiative, story, path })}`;

const Linked = ({ base, repo, initiative, link }) => html`<a href=${storyHref(base, repo, initiative, link.id)}>${link.id}</a> ${link.title}`;

// What needs a look on this story: one line each, with a link to the page that shows it. Links arrive without the page's token prefix.
export const AttentionSection = ({ attention, base }) => html`
  <div aria-label="Attention">
    <h3>Attention</h3>
    ${attention.length === 0 ? html`<p class="empty">Nothing to look at.</p>` : html`<ul class="attention">${attention.map((a, i) => html`
      <li key=${i}><a href=${`${base}${a.link.replace(/^\//, "")}`}>${a.reason}</a> ${a.at ? html`<span class="meta">${when(a.at)}</span>` : ""}</li>`)}</ul>`}
  </div>`;

// The story's decision lines, oldest first as the server sends them, and where its record folder is (null before a merge or give-up).
export const DecisionsSection = ({ decisions, recordPath }) => html`
  <div aria-label="Decisions">
    <h3>Decisions</h3>
    ${decisions.length === 0 ? html`<p class="empty">No decisions recorded yet.</p>` : html`<ol class="decisions">${decisions.map((d, i) => html`
      <li key=${i}><span class="meta">${when(d.at)}</span> <strong>${d.kind}</strong> · ${d.by}: ${d.text}${d.why ? html` <span class="meta">— ${d.why}</span>` : ""}</li>`)}</ol>`}
    ${recordPath ? html`<p>Record: <code>${recordPath}</code></p>` : ""}
  </div>`;

// `card` is the story's Needs-you card, drawn by the page (it owns the buttons); `view` is null while loading.
export const Story = ({ view, repo, initiative, base, card, onCopyTrace }) => {
  const [open, setOpen] = useState(null);
  // Open Verify log lands here with #verify; the section exists only once the story has loaded.
  useEffect(() => { if (view && !("notFound" in view) && location.hash === "#verify") document.getElementById("verify")?.scrollIntoView(); }, [view]);
  if (view === null) return html`<section aria-label="Story"><p class="empty">Loading…</p></section>`;
  if ("notFound" in view) return html`<section aria-label="Story"><p class="empty">${view.notFound}</p></section>`;
  const { header, trail, files, lineage, outcome } = view;
  const link = (l) => html`<li key=${l.id}><${Linked} base=${base} repo=${repo} initiative=${initiative} link=${l} /></li>`;
  const lineageRows = [["Depends on", lineage.dependsOn], ["Discovered from", lineage.discoveredFrom ? [lineage.discoveredFrom] : []], ["Discovered", lineage.discovered]].filter(([, links]) => links.length > 0);
  return html`
    <section aria-label="Story">
      <h2>${header.id} ${header.title}</h2>
      <p aria-label="Story header">${header.status} · ${header.phase}${header.pr === null ? "" : ` · PR #${header.pr}`}${header.step ? ` · ${header.step}${header.round ? ` round ${header.round}` : ""}` : ""}</p>
      <div class="actions"><button class="btn" onClick=${() => onCopyTrace(view.trace)}>Copy trace</button></div>
      ${card ?? ""}
      <h3>Trail</h3>
      <ol class="trail" aria-label="Trail">${trail.map((n) => html`
        <li key=${n.key} class=${`trail-${n.state}`}>
          ${n.detail ? html`<button class="chip" aria-expanded=${open === n.key} onClick=${() => setOpen(open === n.key ? null : n.key)}>${MARK[n.state]} ${n.label}${duration(n.durationMs) ? ` · ${duration(n.durationMs)}` : ""}</button>` : html`<span>${MARK[n.state]} ${n.label}${duration(n.durationMs) ? ` · ${duration(n.durationMs)}` : ""}</span>`}
          ${n.round ? html` <span class="meta">round ${n.round}</span>` : ""}
          ${n.at ? html` <span class="meta">${when(n.at)}</span>` : ""}
          <${SlowTools} slowTools=${n.slowTools} slowToolsUnavailable=${n.slowToolsUnavailable} />
          ${open === n.key && n.detail ? html`<pre class="detail">${n.detail}</pre>` : ""}
        </li>`)}</ol>
      <${VerifySection} runs=${view.verify ?? []} />
      <${AttentionSection} attention=${view.attention ?? []} base=${base} />
      <${DecisionsSection} decisions=${view.decisions ?? []} recordPath=${view.recordPath ?? null} />
      <h3>Files</h3>
      ${files.length === 0 ? html`<p class="empty">No files yet.</p>` : html`
        <table class="landed" aria-label="Files">
          <thead><tr><th>File</th><th>Added</th><th>Removed</th><th>Untested lines</th><th>Coverage</th></tr></thead>
          <tbody>${files.map((f) => html`<tr key=${f.path}><td>${f.path}</td><td>${num(f.added)}</td><td>${num(f.removed)}</td><td>${num(f.untested)}</td><td>${f.pct === null || f.pct === undefined ? DASH : html`<span class="mini-bar" role="img" aria-label=${`${f.pct}% tested`}><span style=${`width:${f.pct}%`}></span></span> ${f.pct}%`} <a href=${coverageHref(base, repo, initiative, header.id, f.path)}>Coverage</a></td></tr>`)}</tbody>
        </table>`}
      <div aria-label="Lineage">
        <h3>Lineage</h3>
        ${lineageRows.length === 0 ? html`<p class="empty">No related stories.</p>` : lineageRows.map(([label, links]) => html`<p key=${label}>${label}:</p><ul>${links.map(link)}</ul>`)}
      </div>
      <div aria-label="Outcome">
        <h3>Outcome</h3>
        <p>${plural(outcome.reviewRounds, "review round")} · ${plural(outcome.fixAttempts, "fix attempt")}</p>
        ${outcome.failedChecks.length > 0 ? html`<p>Failed checks: ${outcome.failedChecks.join(", ")}</p>` : ""}
        ${outcome.entries.map((e, i) => html`<div key=${i}><strong>${e.title}</strong><ul>${e.lines.map((l, j) => html`<li key=${j}>${l}</li>`)}</ul></div>`)}
      </div>
    </section>`;
};
