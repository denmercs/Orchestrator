// The Control Room page: render only. Every sentence, label and ordering comes from the server's board.
import { html, render, useEffect, useRef, useState } from "./vendor/htm-preact-standalone.module.js";

// Every request goes under the page's own token: the first path segment, whatever deep link the page was opened at.
const BASE = `/${location.pathname.split("/")[1]}/`;

const STATE_MARK = { done: "✓", active: "▶", held: "⚑", todo: "" };

const SHORTCUTS = [
  ["/", "Search"],
  ["g n", "Go to Needs you"],
  ["g r", "Go to Running"],
  ["j / k", "Move between cards or rows"],
  ["Enter", "Primary action on the focused card"],
  ["?", "Show the shortcut list"],
];

// An external link; the server sends none today, so this only draws a button's own address.
const ExternalLink = ({ href, children }) =>
  html`<a href=${href} target="_blank" rel="noreferrer noopener">${children}</a>`;

const age = (since) => {
  if (!since) return "";
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(since)) / 60000));
  return minutes < 60 ? `${minutes} min` : `${Math.round(minutes / 60)} h`;
};

// Posts one action; the answer is an ActResult, or a plain refusal when the request itself fails.
const post = async (button) => {
  try {
    const response = await fetch(`${BASE}api/act/${button.action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(button.input),
    });
    return response.ok ? await response.json() : { ok: false, error: "The Control Room refused the request." };
  } catch {
    return { ok: false, error: "The Control Room could not be reached." };
  }
};

// "8:20 pm", from a reset time the server sent as ISO.
const clock = (iso) => new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }).replace(/\s/g, " ").toLowerCase();

const addressOf = (button) => (typeof button.input?.url === "string" && /^https:/.test(button.input.url) ? button.input.url : null);

const Button = ({ button, onAct, locked }) => {
  const address = addressOf(button);
  if (address) return html`<${ExternalLink} href=${address}>${button.label}<//>`;
  return html`<button class=${button.primary ? "btn primary" : "btn"} disabled=${locked || button.disabled !== null} title=${button.disabled ?? ""} onClick=${() => onAct(button)}>${button.label}</button>`;
};

// The top-bar pill: connection first, then a pulled-but-not-reloaded plugin, then live / behind / unknown.
const livePill = (board) => {
  if (!board.connected) return { text: "⚠ Not connected", tone: "warn", title: "" };
  const live = board.live;
  if (!live) return null;
  if (live.reloadNeeded) return { text: "pulled, reload needed", tone: "warn", title: "The checkout is ahead of the loaded plugin" };
  if (live.state === "unknown") return { text: live.reason ? `Live: unknown — ${live.reason}` : "Live: unknown", tone: "muted", title: live.reason ?? "" };
  if (live.state === "behind") return { text: `○ ${live.behind} behind`, tone: "warn", title: "Commits the loaded plugin does not have yet" };
  return { text: "● Live", tone: "ok", title: "" };
};

const Card = ({ card, focused, result, onAct, showFindings, merging, notLive }) => html`
  <article class=${focused ? "card focused" : "card"} tabindex="-1" data-key=${card.key}>
    <header>
      <strong>${card.kindLabel}${card.story ? ` · ${card.story.storyId} ${card.story.title}` : ""}</strong>
      <span class="meta">${card.story ? `${card.story.phase} · ` : ""}${age(card.since)}</span>
    </header>
    <p>${merging ? "Merging…" : card.sentence}</p>
    ${showFindings && card.kind === "not-live" ? html`<ul class="findings">${(notLive ?? []).map((id) => html`<li key=${id}>${id}</li>`)}</ul>` : ""}
    ${showFindings && card.round ? html`<ul class="findings">${card.round.findings.map((f) => html`<li key=${f}>${f}</li>`)}</ul>` : ""}
    <div class="actions">${card.buttons.map((b) => html`<${Button} key=${b.label} button=${b} onAct=${onAct} locked=${merging} />`)}</div>
    ${result && !result.ok ? html`<p class="result refused" role="status">${result.error}</p>` : ""}
  </article>`;

const NeedsYou = ({ board, focusKey, results, onAct, shown, merging }) => html`
  <section aria-label="Needs you">
    <h2>Needs you</h2>
    ${board.needsYou.length === 0 ? html`<p class="empty">Nothing needs you.</p>` : board.needsYou.map((c) => html`<${Card} key=${c.key} card=${c} focused=${focusKey === c.key} result=${results[c.key]} showFindings=${shown.has(c.key)} notLive=${board.live?.notLive} merging=${merging.has(c.key)} onAct=${(b) => onAct(c, b)} />`)}
  </section>`;

// The parallel stepper: slots used, the override line, − / + and Use the Paseo setting. Shared by the Running header and the Loop menu.
const ParallelStepper = ({ loop, onRun }) => {
  const setTo = (n) => onRun({ action: "set-parallel", input: { n, from: loop.parallel } });
  return html`<div class="parallel">
    <p>Parallel: ${loop.inFlight} of ${loop.parallel} slots used · ${loop.ready} ready</p>
    <p>${loop.parallelOverride === null ? `Using the Paseo setting (${loop.parallelSetting})` : `Set here; overrides the Paseo setting (${loop.parallelSetting})`}</p>
    <div class="actions">
      <button class="btn" aria-label="Fewer parallel" disabled=${loop.parallel <= 1} onClick=${() => setTo(loop.parallel - 1)}>−</button>
      <button class="btn" aria-label="More parallel" disabled=${loop.parallel >= 4} onClick=${() => setTo(loop.parallel + 1)}>+</button>
      ${loop.parallelOverride === null ? "" : html`<button class="btn" onClick=${() => setTo(null)}>Use the Paseo setting</button>`}
    </div>
  </div>`;
};

// Hold phase / Release phase… for one phase, in the rail and in the Loop menu.
const PhaseToggle = ({ p, onRun }) =>
  p.state === "done" ? "" : html`<button onClick=${() => onRun({ action: p.state === "held" ? "release-phase" : "hold-phase", input: { repo: p.repo, initiative: p.initiative, phase: p.dir } })}>${p.state === "held" ? "Release phase…" : "Hold phase"}</button>`;

const runKey = (r) => `run:${r.story.storyId}`;

const Running = ({ board, focusKey, onRun }) => html`
  <section aria-label="Running">
    <h2>Running</h2>
    <${ParallelStepper} loop=${board.loop} onRun=${onRun} />
    ${board.running.length === 0 ? html`<p class="empty">Nothing is running.</p>` : board.running.map((r) => html`
      <article class=${focusKey === runKey(r) ? "card focused" : "card"} aria-label=${`Running ${r.story.storyId}`} tabindex="-1" data-key=${runKey(r)} key=${runKey(r)}>
        <header>
          <strong>${r.story.storyId} ${r.story.title}</strong>
          <span class="meta">${r.step} · round ${r.round}</span>
        </header>
        <p>${r.quiet ? html`<span class="chip quiet">quiet</span> ` : ""}${r.startedAt ? `started ${age(r.startedAt)} ago` : ""}${r.startedAt && r.lastActivityAt ? " · " : ""}${r.lastActivityAt ? `last activity ${age(r.lastActivityAt)} ago` : ""}${r.pausedUntil ? ` · paused until ${clock(r.pausedUntil)}` : ""}${r.pauseAfterStep ? ` · pauses after ${r.step[0].toUpperCase()}${r.step.slice(1)}` : ""}</p>
        <div class="actions">${r.step === "pr" || r.step === "merge" ? "" : html`<button class="btn" onClick=${() => onRun({ action: "pause-after-step", input: { repo: r.story.repo, initiative: r.story.initiative, storyId: r.story.storyId, on: !r.pauseAfterStep } })}>${r.pauseAfterStep ? "Don't pause" : "Pause after this step"}</button>`}</div>
      </article>`)}
  </section>`;

const Shortcuts = ({ onClose }) => html`
  <div class="overlay" onClick=${onClose}>
    <div class="dialog" role="dialog" aria-label="Keyboard shortcuts" onClick=${(e) => e.stopPropagation()}>
      <h2>Keyboard shortcuts</h2>
      <dl>${SHORTCUTS.map(([key, what]) => html`<dt key=${key}><kbd>${key}</kbd></dt><dd>${what}</dd>`)}</dl>
    </div>
  </div>`;

const dollars = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(2));

// Asks the person to confirm what the server said needs confirming: a message with the stories it affects, a cap raise or one more review round.
// Answers null on Cancel, or { capUsd, dontAsk } on Confirm.
// The Update dialog's body: the checkout as it is now, the stories that would go live, and why a pull is refused (if it is).
const UpdateBody = ({ update }) => html`
  <p>Loaded revision ${update.loaded ?? "unknown"} · branch ${update.branch ?? "unknown"} · ${update.clean === null ? "state unknown" : update.clean ? "clean" : "dirty"}</p>
  <p>${update.behind} ${update.behind === 1 ? "commit" : "commits"} behind</p>
  ${update.stories.length > 0 ? html`<p>Stories that would go live:</p><ul>${update.stories.map((s) => html`<li key=${s}>${s}</li>`)}</ul>` : ""}
  ${update.refusal ? html`<p role="alert">${update.refusal}</p>` : ""}`;

const Confirm = ({ confirm, onAnswer }) => {
  const [capUsd, setCapUsd] = useState(confirm.kind === "cap" ? String(confirm.toUsd) : "");
  const [dontAsk, setDontAsk] = useState(false);
  const field = useRef(null);
  useEffect(() => { field.current?.focus(); }, []);
  const valid = confirm.kind !== "cap" || (Number.isFinite(Number(capUsd)) && Number(capUsd) > 0);
  return html`
    <div class="overlay">
      <div class="dialog" role="dialog" aria-label="Confirm">
        ${confirm.kind === "update" ? html`<${UpdateBody} update=${confirm.update} />` : confirm.story ? html`<p><strong>${confirm.story.storyId} ${confirm.story.title}</strong></p>` : html`<p>${confirm.message}</p>`}
        ${(confirm.stories ?? []).length > 0 ? html`<ul>${confirm.stories.map((s) => html`<li key=${s}>${s}</li>`)}</ul>` : ""}
        ${confirm.kind === "merge" ? html`<p>PR #${confirm.pr} · head ${confirm.headSha.slice(0, 7)} · CI ${confirm.ci}</p><p>This can't be undone from here.</p>` : ""}
        ${confirm.kind === "conflict" ? html`<p>PR #${confirm.pr}: ${confirm.branch} → ${confirm.base}</p><p>An agent will push to the story branch.</p>` : ""}
        ${confirm.kind === "cap" ? html`
          <p>Cap: $${dollars(confirm.fromUsd)} → $${dollars(Number(capUsd) || 0)}</p>
          <label>New cap in dollars <input ref=${field} type="number" min="0" step="any" value=${capUsd} onInput=${(e) => setCapUsd(e.target.value)} /></label>` : ""}
        ${confirm.kind === "round" ? html`
          <p>Round ${confirm.round + 1} (limit ${confirm.limit} + 1)</p>
          <ul class="findings">${confirm.findings.map((f) => html`<li key=${f}>${f}</li>`)}</ul>` : ""}
        ${confirm.kind === "cap" || confirm.kind === "round" ? html`<label class="check"><input type="checkbox" checked=${dontAsk} onChange=${(e) => setDontAsk(e.target.checked)} /> Don't ask again for this kind of action</label>` : ""}
        <div class="actions">
          ${confirm.kind === "update" && confirm.update.refusal ? "" : html`<button class="btn primary" disabled=${!valid} onClick=${() => onAnswer({ capUsd: confirm.kind === "cap" ? Number(capUsd) : undefined, dontAsk })}>${confirm.kind === "update" ? "Pull now" : "Confirm"}</button>`}
          <button class="btn" onClick=${() => onAnswer(null)}>Cancel</button>
        </div>
      </div>
    </div>`;
};

const Toast = ({ text, onUndo }) => html`<div class="toast" role="status">${text}${onUndo ? html` <button class="btn" onClick=${onUndo}>Undo</button>` : ""}</div>`;

// The Loop menu: parallel slots and the override, then Pause or Resume for each initiative, the phases, and the auto-confirm
// switches (on means that kind of action no longer asks first).
const AUTO_CONFIRM = [["cap", "Auto-confirm cost cap raises"], ["round", "Auto-confirm extra review rounds"]];
const LoopMenu = ({ board, onRun, autoConfirm, onChange, onFetch }) => html`<section class="loop-menu" role="region" aria-label="Loop menu">
    <${ParallelStepper} loop=${board.loop} onRun=${onRun} />
    ${board.initiatives.filter((i) => i.loop !== "done").map((i) => html`
      <p key=${`${i.repo}/${i.slug}`}><button class="btn" onClick=${() => onRun({ action: i.loop === "on" ? "pause-loop" : "resume-loop", input: { repo: i.repo, initiative: i.slug } })}>${i.loop === "on" ? "Pause" : "Resume"} ${i.title}</button></p>`)}
    ${board.phases.filter((p) => p.state !== "done").map((p) => html`
      <p key=${`${p.repo}/${p.initiative}/${p.id}`}>Phase ${p.id} ${p.title} <${PhaseToggle} p=${p} onRun=${onRun} /></p>`)}
    <p><button class="btn" onClick=${onFetch}>Fetch</button></p>
    ${AUTO_CONFIRM.map(([kind, label]) => html`
      <label key=${kind}><input type="checkbox" checked=${autoConfirm[kind]} onChange=${(e) => onChange(kind, e.target.checked)} /> ${label}</label>`)}
  </section>`;

// The loop-wide usage pause: Resume now posts `resume-paused` for each story whose reset has passed.
const UsageBanner = ({ loop, onResume }) => {
  const ready = loop.usageResumable.length > 0;
  return html`<p class="banner" role="status">Loop paused until ${clock(loop.usagePausedUntil)} (usage limit).
    <button class="btn" disabled=${!ready} title=${ready ? "" : `resets ${clock(loop.usagePausedUntil)}`} onClick=${onResume}>Resume now</button></p>`;
};

const App = () => {
  const [board, setBoard] = useState(null);
  const [section, setSection] = useState("needs-you");
  const [focusKey, setFocusKey] = useState(null);
  const [results, setResults] = useState({});
  const [help, setHelp] = useState(false);
  const [ask, setAsk] = useState(null);
  const [toast, setToast] = useState(null);
  const [menu, setMenu] = useState(false);
  // Client-side only: cards whose findings are open, cards left alone for this page session, and switches just flipped.
  const [shown, setShown] = useState(new Set());
  const [dismissed, setDismissed] = useState(new Set());
  const [flipped, setFlipped] = useState({});
  // Cards whose confirmed merge post is in flight.
  const [merging, setMerging] = useState(new Set());
  const toastTimer = useRef(null);
  const search = useRef(null);
  const keys = useRef(null);
  // The `g` of a two-key shortcut waits here, so a board update between the keys does not drop it.
  const pendingG = useRef(false);
  const [lost, setLost] = useState(false);

  useEffect(() => {
    let closed = false;
    // Load once, then follow the live stream.
    fetch(`${BASE}api/board`).then((r) => (r.ok ? r.json() : null)).then((b) => { if (b && !closed) setBoard(b); }).catch(() => {});
    const events = new EventSource(`${BASE}api/events`);
    // The stream is "lost" after 10 s without a connection; the browser keeps retrying on its own.
    let dropTimer = null;
    const alive = () => { clearTimeout(dropTimer); dropTimer = null; setLost(false); };
    events.addEventListener("open", alive);
    events.addEventListener("board", (e) => { alive(); setBoard(JSON.parse(e.data)); });
    events.addEventListener("error", () => { dropTimer ??= setTimeout(() => setLost(true), 10000); });
    return () => { closed = true; clearTimeout(dropTimer); events.close(); };
  }, []);

  const count = board ? board.needsYou.length : 0;
  useEffect(() => {
    document.title = count > 0 ? `(${count}) Orchestrator` : "Orchestrator";
  }, [count]);

  const say = (text, token = null) => {
    clearTimeout(toastTimer.current);
    setToast({ text, token });
    toastTimer.current = setTimeout(() => setToast(null), token ? 5000 : 4000);
  };

  const toggle = (set, key) => { const next = new Set(set); if (!next.delete(key)) next.add(key); return next; };

  // Posts a button; a confirm answer opens the dialog and, if confirmed, reposts with `confirmed: true` (and the chosen cap).
  // `first` is a confirm to ask before posting anything. Returns the final result, or null when the person cancelled.
  const run = async (button, first = null, cardKey = null) => {
    let result = first ? null : await post(button);
    const confirm = first ?? (!result.ok && result.error === "confirm" ? result.confirm : null);
    if (confirm) {
      const answer = await new Promise((resolve) => setAsk({ confirm, resolve }));
      setAsk(null);
      if (!answer) return null;
      const chosen = { ...(answer.capUsd === undefined ? {} : { capUsd: answer.capUsd }), ...(confirm.kind === "merge" ? { headSha: confirm.headSha } : {}) };
      const lock = confirm.kind === "merge" && cardKey !== null;
      if (lock) setMerging((m) => new Set(m).add(cardKey));
      try {
        result = await post({ ...button, input: { ...button.input, ...chosen, confirmed: true } });
      } finally {
        if (lock) setMerging((m) => { const next = new Set(m); next.delete(cardKey); return next; });
      }
      if (result.ok && answer.dontAsk && (confirm.kind === "cap" || confirm.kind === "round")) await setAuto(confirm.kind, true);
    }
    if (result.ok && result.note) say(result.note);
    else if (result.ok) say(/^resume-/.test(button.action) && button.input?.storyId ? `Resumed ${button.input.storyId}.` : "Done.", result.undo?.token);
    return result;
  };

  // Fetch plugin: refreshes how far behind the checkout is; a refusal (the rate limit) is shown.
  const fetchPlugin = async () => {
    const result = await post({ action: "fetch-plugin", input: {} });
    say(result.ok ? "Fetched." : result.error);
  };

  const undo = async (token) => {
    const result = await post({ action: "undo", input: { token } });
    say(result.ok ? "Undone." : result.error);
  };

  const setAuto = async (kind, on) => {
    setFlipped((f) => ({ ...f, [kind]: on }));
    const result = await post({ action: "set-auto-confirm", input: { kind, on } });
    // A refused post puts the switch back; an accepted one is shown by the board's own setting.
    if (!result.ok) setFlipped((f) => { const { [kind]: _gone, ...rest } = f; return rest; });
  };

  // Once the board reports a switch as flipped, the board is the truth again (it can change elsewhere).
  useEffect(() => {
    if (!board) return;
    setFlipped((f) => {
      const keep = Object.fromEntries(Object.entries(f).filter(([kind, on]) => board.autoConfirm?.[kind] !== on));
      return Object.keys(keep).length === Object.keys(f).length ? f : keep;
    });
  }, [board]);

  const act = async (card, button) => {
    // Read findings and Leave blocked never post; Set custom cap opens its dialog from the card's own cap data.
    if (button.action === "show-changes") return setShown((s) => toggle(s, card.key));
    if (button.action === "read-findings") return setShown((s) => toggle(s, card.key));
    if (button.action === "leave-blocked") return setDismissed((d) => new Set(d).add(card.key));
    const custom = button.action === "raise-cap" && button.input?.custom === true && card.cap;
    const first = custom ? { kind: "cap", story: { storyId: card.story.storyId, title: card.story.title }, fromUsd: card.cap.capUsd, toUsd: card.cap.nextCapUsd } : null;
    const result = await run(button, first, card.key);
    setResults((r) => ({ ...r, [card.key]: result }));
  };

  // Resume now on the banner: every resumable story is posted once; the ones inside the hold window are
  // asked about together, and the toast names what resumed and what was refused.
  const resumeAll = async () => {
    const done = [];
    const failed = [];
    const held = [];
    for (const ref of board.loop.usageResumable) {
      const button = { action: "resume-paused", input: { ...ref } };
      const result = await post(button);
      if (result.ok) done.push(ref.storyId);
      else if (result.error === "confirm" && result.confirm) held.push({ button, confirm: result.confirm });
      else failed.push(`${ref.storyId}: ${result.error}`);
    }
    if (held.length > 0) {
      const yes = await new Promise((resolve) => setAsk({ confirm: held[0].confirm, resolve }));
      setAsk(null);
      if (yes) {
        for (const { button } of held) {
          const result = await post({ ...button, input: { ...button.input, confirmed: true } });
          if (result.ok) done.push(button.input.storyId);
          else failed.push(`${button.input.storyId}: ${result.error}`);
        }
      }
    }
    const parts = [...(done.length > 0 ? [`Resumed ${done.join(", ")}`] : []), ...failed];
    if (parts.length > 0) say(`${parts.join("; ")}${failed.length === 0 ? "." : ""}`);
  };

  // The keys act on what is on screen now; the handler is rebuilt each render and called through a ref.
  const cards = board ? board.needsYou.filter((c) => !dismissed.has(c.key)) : [];
  const items = board ? (section === "running" ? board.running.map(runKey) : cards.map((c) => c.key)) : [];
  keys.current = (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const typing = event.target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName);
    if (event.key === "Escape") {
      if (help) setHelp(false);
      else if (typing) event.target.blur();
      return;
    }
    if (typing) return;
    const pending = pendingG.current;
    pendingG.current = false;
    if (pending && event.key === "n") return setSection("needs-you");
    if (pending && event.key === "r") return setSection("running");
    if (event.key === "g") { pendingG.current = true; return; }
    if (event.key === "?") return setHelp((h) => !h);
    if (event.key === "/") { event.preventDefault(); search.current?.focus(); return; }
    if (event.key === "j" || event.key === "k") {
      if (items.length === 0) return;
      const at = items.indexOf(focusKey);
      const next = event.key === "j" ? Math.min(items.length - 1, at + 1) : Math.max(0, at < 0 ? 0 : at - 1);
      setFocusKey(items[next]);
      return;
    }
    if (event.key === "Enter" && section === "needs-you") {
      const card = cards.find((c) => c.key === focusKey);
      // Enter on a button or link keeps its own meaning.
      if (!card || (event.target instanceof HTMLElement && /^(BUTTON|A)$/.test(event.target.tagName))) return;
      const primary = card.buttons.find((b) => b.primary && !addressOf(b));
      if (primary && primary.disabled === null) { event.preventDefault(); void act(card, primary); }
    }
  };
  useEffect(() => {
    const onKey = (e) => keys.current(e);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  // The focus ring is real DOM focus, so the page scrolls to it and screen readers follow.
  useEffect(() => {
    if (focusKey) document.querySelector(`[data-key="${CSS.escape(focusKey)}"]`)?.focus();
  }, [focusKey, section]);

  if (!board) return html`<p class="empty">Loading…</p>`;
  const pill = livePill(board);
  const nav = (id, label, n) => html`
    <button aria-current=${section === id ? "page" : undefined} onClick=${() => setSection(id)}>
      <span>${label}</span><span>${n}</span>
    </button>`;
  return html`
    <div class="topbar">
      <h1>Orchestrator</h1>
      ${pill ? html`<span class=${`pill ${pill.tone}`} role="status" aria-label="Plugin live status" title=${pill.title}>${pill.text}</span>` : ""}
      <span>Loop: ${board.loop.paused ? "paused" : "running"}</span>
      <button class="btn" aria-expanded=${menu} onClick=${() => setMenu((m) => !m)}>Loop</button>
      <input ref=${search} type="search" role="searchbox" aria-label="Search" placeholder="Search ( / )" />
    </div>
    ${menu ? html`<${LoopMenu} board=${board} onRun=${run} autoConfirm=${{ ...board.autoConfirm, ...flipped }} onChange=${setAuto} onFetch=${fetchPlugin} />` : ""}
    ${lost ? html`<p class="banner" role="status">Reconnecting…</p>` : ""}
    ${board.loop.usagePausedUntil ? html`<${UsageBanner} loop=${board.loop} onResume=${resumeAll} />` : ""}
    ${board.connected ? "" : html`<p class="banner" role="status">Not connected — open from Paseo</p>`}
    <div class="layout">
      <nav class="rail" aria-label="Sections">
        ${nav("needs-you", "Needs you", board.needsYou.length)}
        ${nav("running", "Running", board.running.length)}
        <h2>Phases</h2>
        ${board.phases.map((p) => html`
          <div class="phase" key=${`${p.repo}/${p.initiative}/${p.id}`}>
            <span>${p.id} ${STATE_MARK[p.state]}</span><span>${p.state === "active" ? `${p.merged}/${p.total}` : p.state === "held" ? "held" : ""}</span>
            <${PhaseToggle} p=${p} onRun=${run} />
          </div>`)}
      </nav>
      <main>${section === "running" ? html`<${Running} board=${board} focusKey=${focusKey} onRun=${run} />` : html`<${NeedsYou} board=${{ ...board, needsYou: cards }} shown=${shown} merging=${merging} focusKey=${focusKey} results=${results} onAct=${act} />`}</main>
    </div>
    ${help ? html`<${Shortcuts} onClose=${() => setHelp(false)} />` : ""}
    ${ask ? html`<${Confirm} confirm=${ask.confirm} onAnswer=${ask.resolve} />` : ""}
    ${toast ? html`<${Toast} text=${toast.text} onUndo=${toast.token ? () => undo(toast.token) : null} />` : ""}`;
};

render(html`<${App} />`, document.getElementById("app"));
