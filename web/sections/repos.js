// The repo dropdown and the empty-repo view. The list, its order and the default come from the server's board.picker.
import { html, useState } from "../vendor/htm-preact-standalone.module.js";

// The repo the board address names (/<token>/?repo=), or null; story and coverage addresses carry their own repo.
export const pickedRepo = () => {
  const [, , area] = location.pathname.split("/");
  return area ? null : new URLSearchParams(location.search).get("repo") || null;
};

// The board address for a repo the person picked; no repo is the plain board.
export const boardHref = (base, repo) => (repo ? `${base}?${new URLSearchParams({ repo })}` : base);

// The shown repo: the one picked (while the server still lists it), else the default held since the page loaded.
export const shownRepo = (picker, picked, held) => {
  if (!picker) return null;
  const listed = (root) => root !== null && picker.repos.some((r) => r.root === root);
  return listed(picked) ? picked : listed(held) ? held : picker.defaultRepo;
};

// The board narrowed to one repo. Cards with no story (Not live) stay; loop counts stay loop-wide.
export const scopeBoard = (board, repo) =>
  repo === null
    ? board
    : {
        ...board,
        initiatives: board.initiatives.filter((i) => i.repo === repo),
        phases: board.phases.filter((p) => p.repo === repo),
        needsYou: board.needsYou.filter((c) => !c.story || c.story.repo === repo),
        running: board.running.filter((r) => r.story.repo === repo),
      };

const optionLabel = (option, waiting) => {
  const parts = [option.active ? `● ${option.name} — ${option.agents} ${option.agents === 1 ? "agent" : "agents"} active` : option.name];
  if (!option.hasInitiatives) parts.push("no initiatives");
  if (waiting > 0) parts.push(`${waiting} need${waiting === 1 ? "s" : ""} you`);
  parts.push(option.compat ? `${option.compat.score}/100` : "not scored");
  return parts.join(" · ");
};

export const RepoSelect = ({ picker, repo, needsYou, onPick }) => html`
  <select class="repo-select" aria-label="Repo" value=${repo ?? ""} onChange=${(e) => onPick(e.target.value)}>
    ${picker.repos.map((o) => html`<option key=${o.root} value=${o.root} title=${o.root}>${optionLabel(o, needsYou.filter((c) => c.story?.repo === o.root).length)}</option>`)}
  </select>`;

// The shown repo's agent score and the commit it was scored at; Re-check scores it again.
export const CompatLine = ({ option, onRecheck }) => {
  const [busy, setBusy] = useState(false);
  const recheck = async () => {
    setBusy(true);
    try {
      await onRecheck(option.root);
    } finally {
      setBusy(false);
    }
  };
  return html`
    <span class="compat-line">
      ${option.compat ? `Agent score ${option.compat.score}/100${option.compat.commit ? ` at ${option.compat.commit.slice(0, 7)}` : ""}` : "Not scored yet"} ·
      <button class="btn" disabled=${busy} onClick=${recheck}>${busy ? "Re-checking…" : "Re-check"}</button>
    </span>`;
};

// A repo with no initiatives: Plan an initiative starts the architecture session for its first phase.
export const EmptyRepo = ({ option, base, connected, notConnected, onDone }) => {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [phase, setPhase] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const submit = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    let result;
    try {
      const response = await fetch(`${base}api/plan-initiative`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ repo: option.root, title, phase }),
      });
      result = response.ok ? await response.json() : { ok: false, error: "The Control Room refused the request." };
    } catch {
      result = { ok: false, error: "The Control Room could not be reached." };
    }
    setBusy(false);
    if (!result.ok) return setError(result.error ?? "The architect did not start.");
    setOpen(false);
    onDone(result);
  };
  return html`
    <section aria-label="No initiatives">
      <h2>${option.name}</h2>
      <p class="empty">No initiatives yet</p>
      ${option.compat?.failing.length ? html`<ul>${option.compat.failing.slice(0, 3).map((f) => html`<li key=${f.label}>${f.label}: ${f.fix}</li>`)}</ul>` : ""}
      ${open
        ? html`<form class="plan-form" onSubmit=${submit}>
            <label>Initiative <input required value=${title} onInput=${(e) => setTitle(e.target.value)} placeholder="What should be true when it is done?" /></label>
            <label>First phase <input value=${phase} onInput=${(e) => setPhase(e.target.value)} placeholder="Defaults to the initiative name" /></label>
            <div class="actions">
              <button class="btn primary" type="submit" disabled=${busy || !title.trim()}>${busy ? "Starting…" : "Start the architect"}</button>
              <button class="btn" type="button" onClick=${() => setOpen(false)}>Cancel</button>
            </div>
            ${error ? html`<p class="result refused" role="status">${error}</p>` : ""}
          </form>`
        : html`<button class="btn primary" disabled=${!connected} title=${connected ? "" : notConnected} onClick=${() => setOpen(true)}>Plan an initiative</button>`}
    </section>`;
};
