// Verify as the page shows it: the chip on a Running row and the Story page's Verify section. Render only; the server wrote every sentence.
import { html } from "../vendor/htm-preact-standalone.module.js";

const when = (at) => new Date(at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;
// The server's own link to a coverage snapshot; anything that could run script is not a link.
const safeHref = (href) => (/^\s*javascript:/i.test(href) ? "#" : href);

// The Verify chip: `label` is the server's text (null before a PR), `state` the frontmatter status, coloured by CSS.
export const VerifyChip = ({ label, state }) => (label ? html`<span class=${`chip verify-${state ?? "none"}`}>${label}</span>` : "");

// The CI chip beside it.
export const CiChip = ({ ci }) => (ci ? html`<span class=${`chip ci-${ci}`}>CI ${ci}</span>` : "");

const Run = ({ run }) => html`
  <li class=${run.ok ? "verify-run verify-passed" : "verify-run verify-failed"} aria-label=${`Verify run ${run.sha.slice(0, 7)}`}>
    <p><strong>${run.sha.slice(0, 7)}</strong> · ${run.trigger} · ${when(run.at)} · ${run.ok ? "passed" : "failed"}${run.reason ? ` · ${run.reason}` : ""}</p>
    <ul>${run.commands.map((c, i) => html`
      <li key=${i}><code>${c.cmd}</code> · ${c.exit === null ? "timed out" : `exit ${c.exit}`} · ${seconds(c.ms)}${c.exit !== 0 && c.tail ? html`<pre class="detail">${c.tail}</pre>` : ""}</li>`)}</ul>
    ${run.flaky.length > 0 ? html`<p>Flaky tests: ${run.flaky.join(", ")}</p>` : ""}
    ${run.groups.length > 0 ? html`<div><p>Root causes:</p><ul>${run.groups.map((g) => html`<li key=${g.cause}>${g.cause}: ${g.tests.join(", ")}</li>`)}</ul></div>` : ""}
    ${run.outOfScope.length > 0 ? html`<p>Outside the plan: ${run.outOfScope.join(", ")}</p>` : ""}
    ${run.coverage ? html`<p><a href=${safeHref(run.coverage)}>Coverage</a></p>` : ""}
  </li>`;

// `runs` is newest first, as the server sends it.
export const VerifySection = ({ runs }) => html`
  <div id="verify" aria-label="Verify">
    <h3>Verify</h3>
    ${runs.length === 0 ? html`<p class="empty">No Verify runs yet.</p>` : html`<ol class="verify-runs">${runs.map((run, i) => html`<${Run} key=${`${run.sha}-${run.at}-${i}`} run=${run} />`)}</ol>`}
  </div>`;
