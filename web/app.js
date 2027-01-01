// The Control Room page: render only. Every sentence, label and ordering comes from the server's board.
import { html, render, useEffect, useMemo, useRef, useState } from "./vendor/htm-preact-standalone.module.js";
import { Landed } from "./sections/landed.js";
import { Activity, SEEN_KEY, unseenCount } from "./sections/activity.js";
import { Story, storyHref } from "./sections/story.js";
import { Coverage } from "./sections/coverage.js";
import { CiChip, VerifyChip } from "./sections/verify.js";
import { boardHref, CompatLine, EmptyRepo, pickedRepo, RepoSelect, scopeBoard, shownRepo } from "./sections/repos.js";

// Every request goes under the page's own token: the first path segment, whatever deep link the page was opened at.
const BASE = `/${location.pathname.split("/")[1]}/`;

const NOT_CONNECTED = "Not connected — open the Control Room from Paseo";

// The Story page's address is /<token>/story/<id>?repo=&initiative=; anything else is the board.
const storyRoute = () => {
  const [, , area, id] = location.pathname.split("/");
  const query = new URLSearchParams(location.search);
  return area === "story" && id ? { id: decodeURIComponent(id), repo: query.get("repo") ?? "", initiative: query.get("initiative") ?? "" } : null;
};

// The Coverage page's address is /<token>/coverage?repo=&initiative=&story=&path=; with no repo it shows the first repo's checkout.
const coverageRoute = () => {
  const [, , area] = location.pathname.split("/");
  if (area !== "coverage") return null;
  const query = new URLSearchParams(location.search);
  return { repo: query.get("repo") ?? "", initiative: query.get("initiative") ?? "", story: query.get("story") ?? "", path: query.get("path") || null };
};

const STATE_MARK = { done: "✓", active: "▶", held: "⚑", todo: "" };

const SHORTCUTS = [
  ["/", "Search"],
  ["g n", "Go to Needs you"],
  ["g r", "Go to Running"],
  ["g c", "Go to Coverage"],
  ["n / N", "Next / previous changed and untested line in Coverage"],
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
      <strong>${card.kindLabel}${card.story ? html` · <a href=${storyHref(BASE, card.story.repo, card.story.initiative, card.story.storyId)}>${card.story.storyId}</a> ${card.story.title}` : ""}</strong>
      <span class="meta">${card.story ? `${card.story.phase} · ` : ""}${card.cause ? `${card.cause} · ` : ""}${age(card.since)}</span>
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

// A factory-owned run shows under its mission when its slice is listed there; otherwise it stays a pipeline row.
const pipelineRuns = (board) => board.running.filter((r) => !r.underMission);

const Running = ({ board, focusKey, onRun, onLog }) => {
  const pipeline = pipelineRuns(board);
  return html`
  <section aria-label="Running">
    <h2>Running</h2>
    <${ParallelStepper} loop=${board.loop} onRun=${onRun} />
    <h3>Story pipeline</h3>
    ${pipeline.length === 0 ? html`<p class="empty">No story-pipeline run is live.</p>` : pipeline.map((r) => html`
      <article class=${focusKey === runKey(r) ? "card focused" : "card"} aria-label=${`Running ${r.story.storyId}`} tabindex="-1" data-key=${runKey(r)} key=${runKey(r)}>
        <header>
          <strong><a href=${storyHref(BASE, r.story.repo, r.story.initiative, r.story.storyId)}>${r.story.storyId}</a> ${r.story.title}</strong>
          <span class="meta">${r.step} · round ${r.round}</span>
        </header>
        <p>${r.owner === "external" ? html`<span class="chip">external</span> ` : ""}${r.owner === "factory" ? html`<span class="chip">factory</span> ` : ""}${r.quiet ? html`<span class="chip quiet">quiet</span> ` : ""}${r.pr === null ? "" : html`<${CiChip} ci=${r.ci} /> <${VerifyChip} label=${r.verifyLabel} state=${r.verify} /> `}${r.startedAt ? `started ${age(r.startedAt)} ago` : ""}${r.startedAt && r.lastActivityAt ? " · " : ""}${r.lastActivityAt ? `last activity ${age(r.lastActivityAt)} ago` : ""}${r.pausedUntil ? ` · paused until ${clock(r.pausedUntil)}` : ""}${r.pauseAfterStep ? ` · pauses after ${r.step[0].toUpperCase()}${r.step.slice(1)}` : ""}</p>
        <div class="actions"><button class="btn" disabled=${!board.connected} title=${board.connected ? "" : NOT_CONNECTED} onClick=${() => onLog(r.story)}>View log</button>${r.step === "pr" || r.step === "merge" ? "" : html`<button class="btn" onClick=${() => onRun({ action: "pause-after-step", input: { repo: r.story.repo, initiative: r.story.initiative, storyId: r.story.storyId, on: !r.pauseAfterStep } })}>${r.pauseAfterStep ? "Don't pause" : "Pause after this step"}</button>`}</div>
      </article>`)}
    <h3>Factory <span class="meta">(harness repo)</span></h3>
    ${board.factory.length === 0 ? html`<p class="empty">No factory slice is running.</p>` : board.factory.map((m) => html`
      <article class="card" aria-label=${`Factory ${m.id}`} key=${m.id}>
        <header><strong>${m.id}</strong><span class="meta">${m.outcome}</span></header>
        ${m.slices.map((s) => html`<p key=${s.id}>${s.id} · phase ${s.phase} · ${s.seat}</p>`)}
      </article>`)}
  </section>`;
};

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
        ${confirm.kind === "merge" ? html`<p>PR #${confirm.pr} · head ${confirm.headSha.slice(0, 7)} · CI ${confirm.ci}</p>${confirm.verify ? html`<p>${confirm.verify}</p>` : ""}<p>This can't be undone from here.</p>` : ""}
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

// The View agent log text, or the reason it can't be read.
const AgentLog = ({ log, onClose }) => html`
  <div class="overlay" onClick=${onClose}>
    <div class="dialog" role="dialog" aria-label="Agent log" onClick=${(e) => e.stopPropagation()}>
      <h2>Agent log · ${log.storyId}</h2>
      <pre class="detail">${log.text ?? log.disabled}</pre>
      <div class="actions"><button class="btn" onClick=${onClose}>Close</button></div>
    </div>
  </div>`;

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
  const [fullBoard, setBoard] = useState(null);
  // The repo the person picked (kept in the address), and the server's default held from the first board so a
  // later poll never switches the repo under them.
  const [picked, setPicked] = useState(pickedRepo);
  const [heldDefault, setHeldDefault] = useState(null);
  const repo = shownRepo(fullBoard?.picker, picked, heldDefault);
  useEffect(() => { if (heldDefault === null && fullBoard?.picker?.defaultRepo) setHeldDefault(fullBoard.picker.defaultRepo); }, [fullBoard]);
  const board = useMemo(() => (fullBoard?.picker ? scopeBoard(fullBoard, repo) : fullBoard), [fullBoard, repo]);
  const repoOption = fullBoard?.picker?.repos.find((r) => r.root === repo) ?? null;
  const [section, setSection] = useState(() => (coverageRoute() ? "coverage" : new URLSearchParams(location.search).get("section") === "landed" ? "landed" : "needs-you"));
  // The Coverage page: which repo, story and file the address names, and the stops of n / N in the open file.
  const [cov, setCov] = useState(coverageRoute);
  const covJumps = useRef({});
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
  // Opening a rail section leaves the Story page for the board.
  const go = (id) => {
    if (route) { history.pushState(null, "", boardHref(BASE, picked)); setRoute(null); setStoryView(null); }
    if (id !== "coverage" && section === "coverage") history.pushState(null, "", boardHref(BASE, picked));
    if (id === "coverage") {
      const next = coverageRoute() ?? { repo: board?.initiatives[0]?.repo ?? "", initiative: "", story: "", path: null };
      history.pushState(null, "", `${BASE}coverage?${new URLSearchParams({ repo: next.repo })}`);
      setCov({ ...next, path: null });
    }
    setSection(id);
  };
  // Choosing a file keeps the address in step, so the page can be shared or reloaded.
  const pickPath = (path) => {
    const next = { ...cov, path };
    const query = new URLSearchParams({ repo: next.repo, ...(next.initiative ? { initiative: next.initiative } : {}), ...(next.story ? { story: next.story } : {}), path });
    history.replaceState(null, "", `${BASE}coverage?${query}`);
    setCov(next);
  };
  // The `g` of a two-key shortcut waits here, so a board update between the keys does not drop it.
  const pendingG = useRef(false);
  const [lost, setLost] = useState(false);
  // The Activity log (newest first) and when it was last open; the rail counts what is newer than that.
  const [activity, setActivity] = useState([]);
  // The Landed rows, the search text (the top bar) and the phase folder chosen in the rail.
  const [landed, setLanded] = useState([]);
  const [query, setQuery] = useState("");
  const [landedPhase, setLandedPhase] = useState(null);
  const [targets, setTargets] = useState(null);
  // The Story page: which story the address names, and what the server said about it.
  const [route, setRoute] = useState(storyRoute);
  // Back from the Story page (or forward to it) follows the address.
  useEffect(() => {
    const onPop = () => { const next = storyRoute(); setRoute(next); if (!next) setStoryView(null); const named = pickedRepo(); if (named) setPicked(named); };
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);
  const [storyView, setStoryView] = useState(null);
  const [log, setLog] = useState(null);
  const [seen, setSeen] = useState(() => { try { return localStorage.getItem(SEEN_KEY); } catch { return null; } });

  // Refetched with each board update, so a new entry shows in the count without a reload.
  useEffect(() => {
    if (!board) return;
    fetch(`${BASE}api/activity`).then((r) => (r.ok ? r.json() : [])).then(setActivity).catch(() => {});
  }, [board]);

  // Landed re-reads on a slow timer, not on every board update: each read runs git per merged row.
  const [landedTick, setLandedTick] = useState(0);
  useEffect(() => {
    if (section !== "landed") return;
    const timer = setInterval(() => setLandedTick((n) => n + 1), 60000);
    return () => clearInterval(timer);
  }, [section]);
  // Landed is read on the server (search and phase filter included); refetched as the board or the filters change.
  useEffect(() => {
    if (!board || section !== "landed") return;
    let stale = false;
    const params = new URLSearchParams();
    if (landedPhase) params.set("phase", landedPhase);
    if (query) params.set("q", query);
    fetch(`${BASE}api/landed?${params}`).then((r) => (r.ok ? r.json() : [])).then((rows) => { if (!stale) setLanded(rows); }).catch(() => {});
    return () => { stale = true; };
  }, [!!board, section, query, landedPhase, landedTick]);

  // The shown repo's targets beside actuals, above the Landed list; read on the same slow timer.
  useEffect(() => {
    if (!board || section !== "landed" || !repo) return;
    let stale = false;
    fetch(`${BASE}api/targets?${new URLSearchParams({ repo })}`).then((r) => (r.ok ? r.json() : null)).then((view) => { if (!stale) setTargets(view); }).catch(() => {});
    return () => { stale = true; };
  }, [!!board, section, repo, landedTick]);

  // Refetched with each board update, so the card and the trail follow the story.
  useEffect(() => {
    if (!board || !route) return;
    let stale = false;
    const params = new URLSearchParams({ repo: route.repo, initiative: route.initiative });
    fetch(`${BASE}api/story/${encodeURIComponent(route.id)}?${params}`).then((r) => (r.ok ? r.json() : { notFound: "This story could not be loaded." })).then((v) => { if (!stale) setStoryView(v); }).catch(() => {});
    return () => { stale = true; };
  }, [board, route]);

  // The log is read by story; the server finds the story's own agent.
  const openLog = async (ref) => {
    const params = new URLSearchParams({ repo: ref.repo, initiative: ref.initiative, story: ref.storyId });
    let answer;
    try {
      const response = await fetch(`${BASE}api/agent-log?${params}`);
      answer = response.ok ? await response.json() : { text: null, disabled: "The Control Room refused the request." };
    } catch {
      answer = { text: null, disabled: "The Control Room could not be reached." };
    }
    setLog({ storyId: ref.storyId, ...answer });
  };

  const copyTrace = (trace) => {
    Promise.resolve(navigator.clipboard?.writeText(trace)).then(() => say("Copied the trace"), () => say("Could not copy the trace."));
  };

  const copyCommit = (commit) => {
    Promise.resolve(navigator.clipboard?.writeText(commit)).then(() => say(`Copied ${commit.slice(0, 7)}`), () => say("Could not copy the commit."));
  };

  // While Activity is open everything in it is seen: stamp the visit.
  useEffect(() => {
    if (section !== "activity") return;
    const now = new Date().toISOString();
    try { localStorage.setItem(SEEN_KEY, now); } catch { /* the count just starts over next time */ }
    setSeen(now);
  }, [section, activity]);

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

  // Picking a repo puts it in the address (refresh and bookmarks keep it) and shows its board.
  const pickRepo = (root) => {
    setPicked(root);
    history.pushState(null, "", boardHref(BASE, root));
    setRoute(null);
    setStoryView(null);
    setFocusKey(null);
    if (section === "coverage") setSection("needs-you");
  };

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
    if (button.action === "view-log") return openLog(card.story);
    // Open Verify log is the Story page at its Verify section; no request of its own.
    if (button.action === "open-verify") return location.assign(`${storyHref(BASE, card.story.repo, card.story.initiative, card.story.storyId)}#verify`);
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
  const items = board ? (route || section === "activity" || section === "landed" || section === "coverage" ? [] : section === "running" ? pipelineRuns(board).map(runKey) : cards.map((c) => c.key)) : [];
  keys.current = (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const typing = event.target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName);
    if (event.key === "Escape") {
      if (log) setLog(null);
      else if (help) setHelp(false);
      else if (typing) event.target.blur();
      return;
    }
    if (typing) return;
    const pending = pendingG.current;
    pendingG.current = false;
    if (pending && event.key === "n") return go("needs-you");
    if (pending && event.key === "r") return go("running");
    if (pending && event.key === "c") return go("coverage");
    if ((event.key === "n" || event.key === "N") && section === "coverage" && !route) {
      // The server says where n and N go from the focused line; the page only moves focus.
      const jump = covJumps.current[document.activeElement?.dataset?.line ?? "start"] ?? covJumps.current.start;
      const target = event.key === "n" ? jump?.next : jump?.prev;
      if (target != null) document.querySelector(`[data-line="${target}"]`)?.focus();
      return;
    }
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
    if (event.key === "Enter" && section === "needs-you" && !route) {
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
    <button aria-current=${section === id ? "page" : undefined} onClick=${() => go(id)}>
      <span>${label}</span><span>${n}</span>
    </button>`;
  return html`
    <div class="topbar">
      <h1>Orchestrator</h1>
      ${fullBoard.picker && fullBoard.picker.repos.length > 0 ? html`<${RepoSelect} picker=${fullBoard.picker} repo=${repo} needsYou=${fullBoard.needsYou} onPick=${pickRepo} />` : ""}
      ${repoOption ? html`<${CompatLine} option=${repoOption} onRecheck=${async (root) => {
        const result = await post({ action: "recheck-compat", input: { repo: root } });
        say(result.ok ? result.note ?? "Re-checked." : result.error ?? "The re-check failed.");
      }} />` : ""}
      ${pill ? html`<span class=${`pill ${pill.tone}`} role="status" aria-label="Plugin live status" title=${pill.title}>${pill.text}</span>` : ""}
      <span>Loop: ${board.loop.paused ? "paused" : "running"}</span>
      <button class="btn" aria-expanded=${menu} onClick=${() => setMenu((m) => !m)}>Loop</button>
      <input ref=${search} type="search" role="searchbox" aria-label="Search" value=${query} onInput=${(e) => setQuery(e.target.value)} placeholder="Search ( / )" />
    </div>
    ${menu ? html`<${LoopMenu} board=${board} onRun=${run} autoConfirm=${{ ...board.autoConfirm, ...flipped }} onChange=${setAuto} onFetch=${fetchPlugin} />` : ""}
    ${lost ? html`<p class="banner" role="status">Reconnecting…</p>` : ""}
    ${board.loop.usagePausedUntil ? html`<${UsageBanner} loop=${board.loop} onResume=${resumeAll} />` : ""}
    ${board.connected ? "" : html`<p class="banner" role="status">Not connected — open from Paseo</p>`}
    <div class="layout">
      <nav class="rail" aria-label="Sections">
        ${nav("needs-you", "Needs you", board.needsYou.length)}
        ${nav("running", "Running", board.running.length)}
        ${nav("activity", "Activity", unseenCount(activity, seen))}
        ${nav("landed", "Landed", "")}
        ${nav("coverage", "Coverage", "")}
        <h2>Phases</h2>
        ${board.phases.map((p) => html`
          <div class="phase" key=${`${p.repo}/${p.initiative}/${p.id}`}>
            <button class="chip" aria-label=${`Landed in phase ${p.id}`} aria-pressed=${landedPhase === p.dir} onClick=${() => { setLandedPhase(landedPhase === p.dir ? null : p.dir); go("landed"); }}>${p.id} ${STATE_MARK[p.state]}</button><span>${p.state === "active" ? `${p.merged}/${p.total}` : p.state === "held" ? "held" : ""}</span>
            <${PhaseToggle} p=${p} onRun=${run} />
          </div>`)}
      </nav>
      <main>${!route && repoOption && !repoOption.hasInitiatives ? html`<${EmptyRepo} key=${repoOption.root} option=${repoOption} base=${BASE} connected=${board.connected} notConnected=${NOT_CONNECTED} onDone=${(r) => say(r.agentId ? "The architect started in Paseo." : "Planned; the architect did not start.")} />` : route ? html`<${Story} view=${storyView} repo=${route.repo} initiative=${route.initiative} base=${BASE} onCopyTrace=${copyTrace} card=${storyView?.card ? html`<${Card} card=${storyView.card} focused=${false} result=${results[storyView.card.key]} showFindings=${shown.has(storyView.card.key)} notLive=${board.live?.notLive} merging=${merging.has(storyView.card.key)} onAct=${(b) => act(storyView.card, b)} />` : null} />` : section === "coverage" ? html`<${Coverage} base=${BASE} route=${cov} onPath=${pickPath} onTargets=${(j) => { covJumps.current = j; }} />` : section === "landed" ? html`<${Landed} rows=${landed} base=${BASE} onCopy=${copyCommit} targets=${targets} />` : section === "activity" ? html`<${Activity} entries=${activity} initiatives=${board.initiatives} base=${BASE} />` : section === "running" ? html`<${Running} board=${board} focusKey=${focusKey} onRun=${run} onLog=${openLog} />` : html`<${NeedsYou} board=${{ ...board, needsYou: cards }} shown=${shown} merging=${merging} focusKey=${focusKey} results=${results} onAct=${act} />`}</main>
    </div>
    ${log ? html`<${AgentLog} log=${log} onClose=${() => setLog(null)} />` : ""}
    ${help ? html`<${Shortcuts} onClose=${() => setHelp(false)} />` : ""}
    ${ask ? html`<${Confirm} confirm=${ask.confirm} onAnswer=${ask.resolve} />` : ""}
    ${toast ? html`<${Toast} text=${toast.text} onUndo=${toast.token ? () => undo(toast.token) : null} />` : ""}`;
};

render(html`<${App} />`, document.getElementById("app"));
