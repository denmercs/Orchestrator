// The Landed section: every merged story, newest first. Render only; the search and phase filter run on the server.
import { html } from "../vendor/htm-preact-standalone.module.js";

const DASH = "—";
const LIVE = { live: "● live", "not-live": "○ not live", unknown: "? unknown" };

// A missing value is a dash, never 0.
const num = (n) => (n === null || n === undefined ? DASH : String(n));

const storyHref = (base, row) => `${base}story/${encodeURIComponent(row.id)}?repo=${encodeURIComponent(row.repo)}&initiative=${encodeURIComponent(row.initiative)}`;

export const Landed = ({ rows, base, onCopy }) => html`
  <section aria-label="Landed">
    <h2>Landed</h2>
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
