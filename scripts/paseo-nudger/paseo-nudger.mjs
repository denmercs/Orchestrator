#!/usr/bin/env node
// size-ceiling: 1520
/**
 * Portable Paseo factory nudger (Windows and macOS).
 * Polls the local Paseo daemon; keeps configured factory managers alive;
 * auto-approves slice-scoped safe permissions; enforces the attempt cap.
 *
 * Path resolution (first existing file wins):
 *   1. --config <file>
 *   2. env PASEO_NUDGER_CONFIG
 *   3. <this-dir>/config.json
 *   4. <this-dir>/config.<platform>.json   (win32 | darwin)
 *   5. ~/.local/bin/paseo-factory-managers.json (legacy local overlay)
 *
 * Nudge prompts come from <this-dir>/managers.json, merged with any
 * `managers` entries in the config file (agent ids are machine-local).
 *
 * Usage:
 *   node paseo-nudger.mjs --dry-run
 *   node paseo-nudger.mjs --once [--quiet]
 *   node paseo-nudger.mjs --loop [--quiet]
 */

import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..", "..");
const argvList = process.argv.slice(2);
const args = new Set(argvList.filter((a) => a.startsWith("--")));
const configFlag = argvList.indexOf("--config");
const configFlagPath = configFlag >= 0 ? argvList[configFlag + 1] : "";
const fakeAgentsFlag = argvList.indexOf("--fake-agents");
const fakeAgentsFile = fakeAgentsFlag >= 0 ? argvList[fakeAgentsFlag + 1] : "";
// --simulate: test mode. Never talks to Paseo, gh, or the network; reads agents from --fake-agents,
// writes state only under the configured (temp) logDir, and logs "SIMULATED outbound send" instead of posting.
const simulate = args.has("--simulate");
const checkHeartbeatOnly = args.has("--check-heartbeat");
const dryRun = simulate || args.has("--dry-run") || (!args.has("--once") && !args.has("--loop") && !checkHeartbeatOnly);
const loop = args.has("--loop");
const quiet = args.has("--quiet");
const plat = process.platform;
const POLL_MS = 2 * 60 * 1000;
const REPO_MANAGERS_FILE = join(SCRIPT_DIR, "managers.json");

let CONFIG_FILE = "";
let LOG_DIR = "";
let LOG_FILE = "";
let REA_WATCH_STATE = "";
let REA_POST_LOG = "";
let REA_DIGEST = "";
let SLICE_ROOTS = [];
let PASEO_EXE = "";
let NODE_RUNNER = "";
let CLI_ENTRY = "";
let ATTEMPT_CAP = 6;
let REVIEW_FAIL_CAP = 2;
let ATTEMPT_CAP_MISSIONS = ["quickpress-rea"];
let RELEASE_DIR = "";
let ATTEMPT_CAP_ALERT_STATE = "";
let LATEST_ALERT_FILE = "";
let ALERTS_FILE = "";
let KEEPALIVE_STATE = "";
let MERGED_MANAGERS = [];
let FACTORY_HOME = "";
let BOT_WEBHOOK = "";
let NTFY_TOPIC = "";
let NTFY_SERVER = "https://ntfy.sh";
let STALL_MS = 10 * 60 * 1000;
let NO_SEAT_NUDGE_MS = 5 * 60 * 1000;
let IDLE_MS = 10 * 60 * 1000;
let HEARTBEAT_MAX_MS = 6 * 60 * 1000;
let HEARTBEAT_FILE = "";
let NUDGE_STATE = "";
const NUDGE_THROTTLE_MS = 10 * 60 * 1000;
let OUTBOUND_ALERT_STATE = "";
let SEAT_SEEN_STATE = "";
let OUTBOUND_DEDUPE_MS = 30 * 60 * 1000;
// The supervisor (Grok bot) between the manager and Den: { name, webhook, id, paseoAgent, escalateMinutes }.
// `webhook`: the Grok bot app's URL (machine overlay only, it is a credential); `id` rides along as `botId`.
// `paseoAgent`: a Paseo session id instead, reached with `paseo send`. Neither: alerts go straight to Den.
let SUPERVISOR = null;
let SUPERVISOR_ESCALATE_MS = 30 * 60 * 1000;
let SUPERVISOR_STATE = "";
let FOLLOWUP_STATE = "";
let QUIET_STATE = "";
let QUIET_DECISION = null;
let TICK_AGENTS = [];
let FOLLOWUP_STALE_MS = 3 * 24 * 60 * 60 * 1000;
// Webhook: assumed reachable until a send fails. Paseo: set each tick from `paseo ls` (closed is fine; a send wakes it).
let SUPERVISOR_PRESENT = false;
// With a live supervisor, only these go straight to Den's phone too: the watcher itself failing, a missing manager or
// supervisor, and stuck slices nobody answered.
const DIRECT_KINDS = new Set(["watcher-stalled", "watcher-gap", "manager-missing", "manager-flapping", "supervisor-missing", "supervisor-send-failed", "stuck-unanswered", "stuck-refused"]);
const SUPERVISOR_RULES =
  "You are the Grok bot, the factory supervisor between the factory manager and Den. Keep Den posted in one or two plain sentences. " +
  "For a slice with hold: stuck, the stuck.md report is included. If stuck_reason is stalls and the slice has no supervisor_retries yet, you may get the setup fixed (preview site, Brave CDP :9444, a waiting permission prompt, a seat running the wrong steps) and tell the mission manager to write resolve: retry, resolved_by: supervisor and run: on in that slice's state.md; the plugin allows that once. " +
  "Otherwise do not retry: tell Den what is stuck, what is proven and his choices (retry, split, human capture, park), and tell the manager to write escalated: human in that slice's state.md. " +
  "For setup-blocked (the preview site or browser port does not answer), get the setup fixed through the manager; the slice resumes by itself once it answers, and no round was spent. " +
  "Never ask for a hold to be cleared, product code edited, or a PR opened or merged; never echo credentials.";

function readJsonSafe(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}

function defaultPaseoPaths() {
  if (plat === "darwin") {
    const res = "/Applications/Paseo.app/Contents/Resources";
    return {
      paseoExe: process.env.PASEO_EXE || "/Applications/Paseo.app/Contents/MacOS/Paseo",
      nodeRunner: join(res, "app.asar.unpacked/dist/daemon/node-entrypoint-runner.js"),
      cliEntry: join(res, "app.asar/node_modules/@getpaseo/cli/dist/index.js"),
    };
  }
  const pf = process.env["ProgramFiles(x86)"] || "C:/Program Files (x86)";
  const root = join(pf, "Paseo");
  return {
    paseoExe: process.env.PASEO_EXE || join(root, "Paseo.exe"),
    nodeRunner: join(root, "resources/app.asar.unpacked/dist/daemon/node-entrypoint-runner.js"),
    cliEntry: join(root, "resources/app.asar/node_modules/@getpaseo/cli/dist/index.js"),
  };
}

function defaultLogDir() {
  if (plat === "darwin") return join(homedir(), "Library", "Logs", "paseo-nudge");
  return join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "paseo-nudge");
}

function defaultFactoryHome() {
  if (existsSync(join(REPO_ROOT, "scripts", "paseo-nudger", "paseo-nudger.mjs"))) return REPO_ROOT;
  return join(homedir(), "Desktop", "Projects", "Orchestrator");
}

function defaultSliceRoots(factoryHome) {
  const home = homedir();
  return [
    join(home, "Studio", "wiscodes-QuickPress"),
    join(home, "Studio", "QuickPress-wave1-mapper"),
    join(home, ".paseo", "worktrees"),
    join(home, ".paseo", "worktrees", "qp-main-e2e"),
    factoryHome,
  ].map((p) => normalize(resolve(p)));
}

function resolveConfigPath() {
  const candidates = [
    configFlagPath,
    process.env.PASEO_NUDGER_CONFIG,
    join(SCRIPT_DIR, "config.json"),
    join(SCRIPT_DIR, "config." + plat + ".json"),
    join(homedir(), ".local", "bin", "paseo-factory-managers.json"),
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p)) || "";
}

function mergeManagers(repoManagers, overlayManagers) {
  const base = Array.isArray(repoManagers) ? repoManagers.map((m) => ({ ...m })) : [];
  const over = Array.isArray(overlayManagers) ? overlayManagers : [];
  for (const item of over) {
    const idx = base.findIndex((m) => m.mission === item.mission);
    // Repo nudgePrompt wins so every machine gets the same standing orders; a machine can
    // still force its own text with nudgePromptOverride.
    if (idx >= 0) base[idx] = { ...base[idx], ...item, nudgePrompt: item.nudgePromptOverride || base[idx].nudgePrompt || item.nudgePrompt };
    else base.push({ ...item });
  }
  return base;
}

function expandHome(p) {
  if (typeof p !== "string") return p;
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(homedir(), p.slice(2));
  return p;
}

function applyConfig() {
  const paseo = defaultPaseoPaths();
  const fallbackHome = defaultFactoryHome();
  CONFIG_FILE = resolveConfigPath();
  const fileCfg = CONFIG_FILE ? (readJsonSafe(CONFIG_FILE) || {}) : {};
  const repoMgr = existsSync(REPO_MANAGERS_FILE) ? (readJsonSafe(REPO_MANAGERS_FILE) || {}) : {};
  FACTORY_HOME = expandHome(fileCfg.factoryHome || repoMgr.factoryHome) || fallbackHome;
  LOG_DIR = expandHome(fileCfg.logDir) || defaultLogDir();
  LOG_FILE = join(LOG_DIR, "nudger.log");
  REA_WATCH_STATE = join(LOG_DIR, "factory-rea-watch.state.json");
  REA_POST_LOG = join(LOG_DIR, "factory-rea-post.log");
  REA_DIGEST = join(FACTORY_HOME, ".harness", "factory", "digest.md");
  SLICE_ROOTS = (fileCfg.sliceRoots && fileCfg.sliceRoots.length ? fileCfg.sliceRoots : defaultSliceRoots(FACTORY_HOME)).map((p) => normalize(resolve(expandHome(p))));
  PASEO_EXE = expandHome(fileCfg.paseoExe) || paseo.paseoExe;
  NODE_RUNNER = expandHome(fileCfg.nodeRunner) || paseo.nodeRunner;
  CLI_ENTRY = expandHome(fileCfg.cliEntry) || paseo.cliEntry;
  ATTEMPT_CAP = Number.parseInt(fileCfg.attemptCap ?? repoMgr.attemptCap ?? 6, 10) || 6;
  REVIEW_FAIL_CAP = Number.parseInt(fileCfg.reviewFailCap ?? repoMgr.reviewFailCap ?? 2, 10) || 2;
  ATTEMPT_CAP_MISSIONS = fileCfg.attemptCapMissions || repoMgr.attemptCapMissions || ["quickpress-rea"];
  RELEASE_DIR = join(LOG_DIR, "attempt-cap-released");
  ATTEMPT_CAP_ALERT_STATE = join(LOG_DIR, "attempt-cap.alerts.json");
  LATEST_ALERT_FILE = join(LOG_DIR, "latest-alert.json");
  ALERTS_FILE = join(LOG_DIR, "alerts.jsonl");
  KEEPALIVE_STATE = join(LOG_DIR, "keepalive.state.json");
  MERGED_MANAGERS = mergeManagers(repoMgr.managers, fileCfg.managers);
  BOT_WEBHOOK = String(fileCfg.botWebhook || repoMgr.botWebhook || process.env.PASEO_BOT_WEBHOOK || "").trim();
  NTFY_TOPIC = String(fileCfg.ntfyTopic || repoMgr.ntfyTopic || process.env.PASEO_NTFY_TOPIC || "").trim();
  NTFY_SERVER = String(fileCfg.ntfyServer || repoMgr.ntfyServer || process.env.PASEO_NTFY_SERVER || "https://ntfy.sh").trim().replace(/\/$/, "");
  const mins = (v, d) => (Number.parseFloat(v) > 0 ? Number.parseFloat(v) : d) * 60 * 1000;
  STALL_MS = mins(fileCfg.stallMinutes ?? repoMgr.stallMinutes, 10);
  NO_SEAT_NUDGE_MS = mins(fileCfg.sliceNoSeatNudgeMinutes ?? repoMgr.sliceNoSeatNudgeMinutes ?? fileCfg.stallMinutes, 5);
  IDLE_MS = mins(fileCfg.finishedIdleMinutes ?? repoMgr.finishedIdleMinutes, 10);
  HEARTBEAT_MAX_MS = mins(fileCfg.heartbeatMaxMinutes ?? repoMgr.heartbeatMaxMinutes, 6);
  OUTBOUND_DEDUPE_MS = mins(fileCfg.dedupeMinutes ?? repoMgr.dedupeMinutes, 30);
  HEARTBEAT_FILE = join(LOG_DIR, "heartbeat.json");
  NUDGE_STATE = join(LOG_DIR, "manager-nudge.state.json");
  OUTBOUND_ALERT_STATE = join(LOG_DIR, "outbound-alerts.json");
  SEAT_SEEN_STATE = join(LOG_DIR, "seat-seen.json");
  SUPERVISOR_STATE = join(LOG_DIR, "supervisor-stuck.json");
  FOLLOWUP_STATE = join(LOG_DIR, "followups.json");
  // Quiet filter (Den, 2026-12-15): dedupe state for webhook alerts lives next to the script; simulations keep it in their temp logDir.
  QUIET_STATE = simulate ? join(LOG_DIR, "quiet-dedupe.json") : join(SCRIPT_DIR, "quiet-dedupe.json");
  FOLLOWUP_STALE_MS = (Number.parseFloat(fileCfg.followUpStaleDays ?? repoMgr.followUpStaleDays) > 0 ? Number.parseFloat(fileCfg.followUpStaleDays ?? repoMgr.followUpStaleDays) : 3) * 24 * 60 * 60 * 1000;
  const sup = { ...(repoMgr.supervisor || {}), ...(fileCfg.supervisor || {}) };
  SUPERVISOR = sup.webhook ? { ...sup, via: "webhook" } : sup.paseoAgent ? { ...sup, via: "paseo" } : null;
  SUPERVISOR_ESCALATE_MS = mins(sup.escalateMinutes, 30);
  mkdirSync(LOG_DIR, { recursive: true });
}

applyConfig();

function loadManagers() {
  // Entries without a machine-local agent id are templates only.
  return MERGED_MANAGERS.filter((m) => m && m.id);
}

function loadConfig() {
  return { factoryHome: FACTORY_HOME, managers: MERGED_MANAGERS };
}

const DESTRUCTIVE = [
  /\brm\s+-rf\b/i,
  /\bdel\s+\/s\b/i,
  /\bformat\s+[a-z]:/i,
  /\bgit\s+push\b.*--force/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bdrop\s+database\b/i,
  /\btruncate\b/i,
  /\brmdir\s+\/s\b/i,
];

const SAFE_READ_PATTERNS = [
  /\bread\b/i,
  /\bls\b/i,
  /\bcat\b/i,
  /\bget-?\s*content\b/i,
  /\btest\b/i,
  /\byarn\b/i,
  /\bnpm\b/i,
  /\bcomposer\b/i,
  /\bnode\b/i,
  /\bphp\b/i,
  /\bgit\s+status\b/i,
  /\bgit\s+diff\b/i,
  /\bgit\s+log\b/i,
  /\bgh\s+pr\b/i,
  /\bmkdir\b/i,
];

function log(level, msg, extra) {
  const line = `${new Date().toISOString()} [${level}] ${msg}${extra ? " " + JSON.stringify(extra) : ""}\n`;
  appendFileSync(LOG_FILE, line, "utf8");
  if (quiet && level !== "ERROR" && level !== "ALERT") return;
  if (level === "ERROR" || level === "ALERT") {
    console.error(line.trim());
  } else if (dryRun || level === "INFO") {
    console.log(line.trim());
  }
}

// Local alert sink: JSON line in alerts.jsonl + latest-alert.json.
// Outbound (only if configured; never invent an endpoint): ntfy topic and/or botWebhook.
// Dedupe: first occurrence always sends. Same kind+slice+message is not resent within dedupeMinutes (default 10).
function shouldSendOutbound(key) {
  let st = {};
  try { st = JSON.parse(readFileSync(OUTBOUND_ALERT_STATE, "utf8")); } catch {}
  const last = st[key] || 0;
  const now = Date.now();
  if (last && now - last < OUTBOUND_DEDUPE_MS) return false;
  st[key] = now;
  try { writeFileSync(OUTBOUND_ALERT_STATE, JSON.stringify(st, null, 2) + "\n", "utf8"); } catch {}
  return true;
}

function postJson(url, body, key) {
  const bin = plat === "win32" ? "curl.exe" : "curl";
  // -f: an HTTP error status counts as a failed send.
  const auth = key ? ["-H", "Authorization: Bearer " + key] : [];
  const r = spawnSync(bin, ["-sf", "-m", "10", "-X", "POST", "-H", "content-type: application/json", ...auth, "-d", body, url], { encoding: "utf8", windowsHide: true, timeout: 15000 });
  if (r.status !== 0) log("ERROR", "outbound post failed", { urlHost: (() => { try { return new URL(url).host; } catch { return "invalid"; } })(), status: r.status, err: String(r.stderr || r.error || "").slice(0, 200) });
  return r.status === 0;
}

function postNtfy(title, message) {
  if (!NTFY_TOPIC) return;
  const url = NTFY_SERVER + "/" + encodeURIComponent(NTFY_TOPIC);
  const bin = plat === "win32" ? "curl.exe" : "curl";
  const r = spawnSync(bin, ["-s", "-m", "10", "-X", "POST", "-H", "Title: " + title, "-H", "Tags: warning,factory", "-H", "Priority: default", "-d", message, url], { encoding: "utf8", windowsHide: true, timeout: 15000 });
  if (r.status !== 0) log("ERROR", "ntfy post failed", { status: r.status, err: String(r.stderr || r.error || "").slice(0, 200) });
}


// ---- Quiet filter (2026-12-15) ----------------------------------------------------------------
// Den: the watcher should only wake the supervisor webhook when work is genuinely stuck or needs him.
// Rules: no bot/Dependabot PRs; no skip-debt; followup-stale only for follow-ups that are actually meant to run;
// held-slice reminders never when escalated: human, otherwise at most once per 24h; the blocked/needs-Den digest
// only when it lists a NEW slice; stall/finished-idle only after 20 min with no seat and no manager activity, and
// never while the manager was active in the last 10 min; every other (kind, slice/PR, reason) at most once until
// its state changes. Manager-side nudges (paseo send to the manager) are unchanged.
const QUIET_STALL_MS = 20 * 60 * 1000;
const QUIET_MANAGER_RECENT_MS = 10 * 60 * 1000;
const QUIET_HELD_REMINDER_MS = 24 * 60 * 60 * 1000;
const QUIET_DAY_MS = 24 * 60 * 60 * 1000;

function loadQuiet() {
  let q = null;
  try { q = JSON.parse(readFileSync(QUIET_STATE, "utf8")); } catch {}
  if (!q || typeof q !== "object") {
    // First run: seed from the old 30-minute outbound dedupe file so alerts already delivered are not re-sent.
    q = { sent: {}, digestItems: null, seeded: false };
    try {
      const old = JSON.parse(readFileSync(OUTBOUND_ALERT_STATE, "utf8"));
      for (const [k, t] of Object.entries(old)) q.sent[k] = { at: Number(t) || 0, seeded: true };
    } catch {}
    q.seeded = true;
  }
  q.sent ||= {};
  return q;
}
function saveQuiet(q) {
  if (dryRun && !simulate) return;
  try { writeFileSync(QUIET_STATE, JSON.stringify(q, null, 2) + "\n", "utf8"); } catch {}
}

function quietSliceFields(mission, slice) {
  if (!slice) return null;
  const missions = mission ? [mission] : listCapMissions(loadConfig().factoryHome);
  for (const mid of missions) {
    const f = join(loadConfig().factoryHome, ".harness", "factory", "missions", mid, "slices", slice, "state.md");
    if (!existsSync(f)) continue;
    try { return parseSliceFrontmatter(f).fields; } catch { return null; }
  }
  return null;
}
const qval = (v) => { const t = String(v ?? "").trim().toLowerCase(); return t === "null" || t === "~" ? "" : t; };
function quietIsHeld(f) {
  if (!f) return false;
  return !!qval(f.hold) || qval(f.run) === "off" || qval(f.escalated) === "human" || qval(f.capture) === "human";
}
function quietEscalatedHuman(f) {
  return !!f && qval(f.escalated) === "human";
}

// Newest activity of the mission's manager: paseo ls updatedAt / lastUserMessageAt, plus the agent file mtime.
function quietManagerIdleMs(mission) {
  const list = Array.isArray(TICK_AGENTS) ? TICK_AGENTS : [];
  const spec = loadManagers().find((m) => m.mission === mission);
  let mgr = spec ? resolveManagerAgent(list, spec) : null;
  if (!mgr) mgr = list.find((a) => String(a.name || a.title || "").startsWith(managerAgentPrefix(mission))) || null;
  if (!mgr) return { idleMs: Infinity, running: false, found: false };
  const running = /^(running|thinking|active)$/i.test(String(mgr.status || ""));
  let last = Math.max(Date.parse(mgr.updatedAt || "") || 0, Date.parse(mgr.lastActivityAt || "") || 0, Date.parse(mgr.lastUserMessageAt || "") || 0);
  try { const f = findAgentJson(mgr.id); if (f) last = Math.max(last, statSync(f).mtimeMs); } catch {}
  if (running) return { idleMs: 0, running: true, found: true };
  return { idleMs: last ? Date.now() - last : Infinity, running: false, found: true };
}
// Returns "" when a stall/finished-idle alert may go out, otherwise why it is held back.
function quietStallGate(mission, idleMs) {
  if (idleMs < QUIET_STALL_MS) return "under 20 min";
  const m = quietManagerIdleMs(mission);
  if (m.running) return "manager running";
  if (m.idleMs < QUIET_MANAGER_RECENT_MS) return "manager active in last 10 min";
  if (m.idleMs < QUIET_STALL_MS) return "manager active within 20 min";
  return "";
}

function quietSliceFromMessage(msg) {
  const m = String(msg || "").match(/quickpress-rea\/([A-Za-z0-9._-]+)/) || String(msg || "").match(/\b([a-z0-9]+(?:-[a-z0-9]+)+)\b/);
  return m ? m[1] : "";
}
function quietPrFromMessage(msg) {
  const m = String(msg || "").match(/#(\d+)/);
  return m ? m[1] : "";
}
function isBotPr(pr) {
  const login = String(pr?.author?.login || "").toLowerCase();
  const title = String(pr?.title || "").trim();
  return pr?.author?.is_bot === true || login === "dependabot" || login === "dependabot[bot]" || login.startsWith("app/") || /^npm(-dev)?\(deps(-dev)?\)\s*:/i.test(title);
}

// Decide whether an alert may leave the machine. Returns { send, why, key, slice, pr, summary }.
function quietDecide(kind, message, extra, q) {
  extra = extra || {};
  const first = String(message || "").split(/\r?\n/)[0].trim();
  let slice = extra.slice && extra.slice !== extra.mission ? extra.slice : "";
  if (!slice && kind !== "notify") slice = quietSliceFromMessage(first);
  const pr = kind === "notify" ? quietPrFromMessage(first) : "";
  const mission = extra.mission || "quickpress-rea";
  const f = slice ? quietSliceFields(extra.mission, slice) : null;
  let reason = "";
  const dk = String(extra.dedupeKey || "");
  const out = (send, why, key) => ({ send, why, key: key || [kind, pr ? "#" + pr : slice || extra.mission || "", reason].join("|"), slice, pr, summary: first.slice(0, 200) });

  if (kind === "notify") {
    if (/^QuickPress PR ready/i.test(first)) {
      if (/\bdependabot\b/i.test(first) || /^QuickPress PR ready:\s*#\d+\s+npm(-dev)?\(deps(-dev)?\)\s*:/i.test(first) || extra.botPr) return out(false, "bot/Dependabot PR");
      reason = "pr-ready";
      return quietOnce(q, out(true, "", ["notify", "pr", "#" + pr, "ready"].join("|")));
    }
    if (/Cannot reach local Paseo daemon/i.test(first)) {
      reason = "daemon-unreachable";
      return quietEvery(q, out(true, "", "notify|daemon||unreachable"), QUIET_DAY_MS, "daemon-unreachable reminder under 24h");
    }
    reason = first.slice(0, 60);
    return quietOnce(q, out(true, ""));
  }
  if (kind === "skip-debt") {
    // Lines look like "mission/slice (for parent, phase x, run y): N skipped". Keep the digest only if some
    // follow-up (and its parent) is not held / run: off / parked.
    const items = String(message || "").split(/\r?\n/).slice(1).map((l) => l.match(/^\s*([^\s/]+)\/([^\s(]+)\s+\(for\s+([^,)]+)/)).filter(Boolean);
    const active = items.filter(([, mid, sid, parent]) => {
      const f = quietSliceFields(mid, sid);
      const pf = quietSliceFields(mid, parent.trim());
      return f && !quietIsHeld(f) && !quietIsHeld(pf) && qval(f.archived) !== "on";
    });
    if (!active.length) return out(false, "skip-debt: every open follow-up (or its parent) is held/run off/parked");
    reason = "daily:" + active.map(([, , sid]) => sid).sort().join(",");
    return quietEvery(q, out(true, "", ["skip-debt", "", "", reason].join("|")), QUIET_DAY_MS, "skip-debt reminder under 24h");
  }
  if (kind === "followup-stale") {
    const parent = f ? quietSliceFields(extra.mission, qval(f.follow_up_of)) : null;
    if (!f || quietIsHeld(f) || quietIsHeld(parent) || qval(f.archived) === "on") return out(false, "follow-up or its parent is held/run off/parked");
    reason = "stale";
    return quietOnce(q, out(true, "", dk || undefined));
  }
  if (kind === "factory-needs-attention") {
    const ids = [...(extra.blocked || []), ...(extra.needsYou || [])].map((l) => String(l).split(":")[0].trim()).filter(Boolean);
    const prev = new Set(Array.isArray(q.digestItems) ? q.digestItems : quietSeedDigest());
    const fresh = ids.filter((id) => !prev.has(id));
    q.digestSeen = ids;
    if (!fresh.length) return out(false, "digest has no new blocked/needs-Den slice");
    const real = fresh.filter((id) => { const sid = id.split("/").pop(); const sf = quietSliceFields(null, sid); return !quietEscalatedHuman(sf); });
    if (!real.length) return out(false, "new digest items are already escalated: human");
    return out(true, "", ["factory-needs-attention", real.sort().join(","), "", "digest"].join("|"));
  }
  if (kind === "stall" || kind === "finished-idle") {
    const idleMs = (Number(extra.minutes) || 0) * 60000;
    const gate = quietStallGate(mission, idleMs);
    if (gate) return out(false, gate);
    reason = kind === "stall" ? "no-seat:" + (extra.phase || "") : "idle:" + [...(extra.workable || []), ...(extra.mergePending || [])].sort().join(",");
    return quietOnce(q, out(true, "", [kind, slice || mission, "", reason].join("|")));
  }
  if (kind === "stuck-unanswered") {
    if (quietEscalatedHuman(f)) return out(false, "held slice escalated: human");
    reason = "unanswered";
    return quietEvery(q, out(true, "", [kind, slice, "", "unanswered"].join("|")), QUIET_HELD_REMINDER_MS, "held-slice reminder under 24h");
  }
  if (kind === "stuck") {
    reason = (f && qval(f.stuck_reason)) || (first.match(/stuck \(([^)]+)\)/) || [])[1] || "";
    if (/turned back on/.test(first)) reason += ":reapplied";
    return quietOnce(q, out(true, "", dk ? dk : [kind, slice, "", reason].join("|")));
  }
  reason = dk ? dk.split("|").slice(1).join("|") : "";
  return quietOnce(q, out(true, "", dk || undefined));
}
function quietOnce(q, d) {
  if (q.sent[d.key]) return { ...d, send: false, why: "already sent; state unchanged" };
  return d;
}
function quietEvery(q, d, ms, why) {
  const rec = q.sent[d.key];
  if (rec && Date.now() - rec.at < ms) return { ...d, send: false, why };
  return d;
}
function quietSeedDigest() {
  try {
    const prev = JSON.parse(readFileSync(REA_WATCH_STATE, "utf8"));
    return [...(prev.blocked || []), ...(prev.needsYou || [])].map((l) => String(l).split(":")[0].trim()).filter(Boolean);
  } catch { return []; }
}
// Forget stall/idle records once the condition has cleared, so a later new occurrence can alert again.
function quietReleaseCleared(q) {
  const home = loadConfig().factoryHome;
  for (const key of Object.keys(q.sent)) {
    const [kind, subject] = key.split("|");
    if (kind === "stall") {
      const sid = subject.split("/").pop();
      const f = quietSliceFields(subject.includes("/") ? subject.split("/")[0] : null, sid);
      if (!f || qval(f.run) !== "on" || sliceHasLiveSeat(TICK_AGENTS, sid, f.agent)) delete q.sent[key];
    } else if (kind === "finished-idle") {
      const slices = readMissionSlices(home, subject);
      const anyRun = slices.some((sl) => sl.fields.run === "on" && sl.fields.hold !== "attempt-cap" && sl.fields.hold !== "stuck");
      if (anyRun) delete q.sent[key];
    }
  }
}

function alertBot(kind, message, extra) {
  const rec = { at: new Date().toISOString(), kind, message, ...(extra || {}) };
  const persist = !dryRun || simulate;
  if (persist) {
    try { appendFileSync(ALERTS_FILE, JSON.stringify(rec) + "\n", "utf8"); writeFileSync(LATEST_ALERT_FILE, JSON.stringify(rec, null, 2) + "\n", "utf8"); } catch {}
  }
  log("ALERT", kind + ": " + message, extra);
  const slice = extra && (extra.slice || extra.mission) || "";
  const quiet = loadQuiet();
  quietReleaseCleared(quiet);
  const decision = quietDecide(kind, message, extra, quiet);
  if (kind === "factory-needs-attention" && Array.isArray(quiet.digestSeen)) quiet.digestItems = quiet.digestSeen;
  if (!decision.send) {
    log("INFO", "quiet: alert suppressed", { kind, why: decision.why, key: decision.key.slice(0, 160) });
    saveQuiet(quiet);
    return;
  }
  quiet.sent[decision.key] = { at: Date.now(), kind };
  saveQuiet(quiet);
  if (dryRun && !simulate) log("INFO", "WOULD SEND webhook alert", { kind, slice: decision.slice, pr: decision.pr, summary: decision.summary });
  if (dryRun && !simulate) return;
  // Stable key (kind + slice) so a growing "N minutes" message does not defeat dedupe.
  // First occurrence always sends; repeats of the same flagged condition wait OUTBOUND_DEDUPE_MS.
  const key = extra && extra.dedupeKey ? extra.dedupeKey : [kind, slice, extra && extra.dedupeKey === undefined && !["stall", "finished-idle", "watcher-stalled", "watcher-gap"].includes(kind) ? message : ""].join("|");
  if (!shouldSendOutbound(key)) {
    log("INFO", "outbound alert deduped", { kind, key: key.slice(0, 160) });
    return;
  }
  const title = "QuickPress factory";
  const text = message + (slice ? " (" + slice + ")" : "");
  const viaSupervisor = !!(SUPERVISOR && SUPERVISOR_PRESENT);
  if (viaSupervisor) sendSupervisor(kind, decision.summary, decision);
  // With a reachable supervisor, Den's phone only gets the kinds that mean the chain itself broke.
  if (viaSupervisor && !DIRECT_KINDS.has(kind)) return;
  if (simulate) {
    log("INFO", "SIMULATED outbound send", { kind, key: key.slice(0, 160), ntfy: !!NTFY_TOPIC, webhook: !!BOT_WEBHOOK, text: text.slice(0, 200) });
    return;
  }
  try { if (NTFY_TOPIC) postNtfy(title, text); } catch (e) { log("ERROR", "ntfy send error", { error: String(e).slice(0, 200) }); }
  // The supervisor's own webhook already got this alert (or just failed); don't post it there twice.
  const sameAsSupervisor = SUPERVISOR && SUPERVISOR.via === "webhook" && SUPERVISOR.webhook === BOT_WEBHOOK;
  try { if (BOT_WEBHOOK && !sameAsSupervisor) postJson(BOT_WEBHOOK, JSON.stringify({ at: rec.at, source: "factory-watcher", kind, actionable: true, slice: decision.slice || "", pr: decision.pr || "", summary: decision.summary, message: decision.summary })); } catch (e) { log("ERROR", "webhook send error", { error: String(e).slice(0, 200) }); }
  if (!NTFY_TOPIC && !BOT_WEBHOOK) log("INFO", "alert stored locally only (no ntfyTopic or botWebhook configured)");
}

// One alert to the supervisor: a JSON POST to the Grok bot app's webhook, or a `paseo send` to a Paseo session (which
// wakes it if closed). Its rules ride along so it always knows its job.
function sendSupervisor(kind, text, decision) {
  decision = decision || { slice: "", pr: "", summary: String(text || "").split(/\r?\n/)[0] };
  const prompt = "[factory watcher] " + kind + ": " + text + "\n\n" + SUPERVISOR_RULES;
  if (simulate) {
    log("INFO", "SIMULATED supervisor send", { kind, via: SUPERVISOR.via, text: text.slice(0, 200) });
    return;
  }
  try {
    if (SUPERVISOR.via === "webhook") {
      // Small payload: one-line summary + slice/PR + kind. The stuck.md report stays on disk for the supervisor to read.
      const body = { at: new Date().toISOString(), source: "factory-watcher", kind, actionable: true, slice: decision.slice || "", pr: decision.pr || "", summary: decision.summary, message: decision.summary, ...(SUPERVISOR.id ? { botId: SUPERVISOR.id } : {}) };
      if (!postJson(SUPERVISOR.webhook, JSON.stringify(body), String(SUPERVISOR.webhookKey || process.env.PASEO_SUPERVISOR_WEBHOOK_KEY || "").trim())) throw new Error("webhook post failed");
    } else {
      paseo(["send", SUPERVISOR.paseoAgent, prompt, "--no-wait"]);
    }
    log("INFO", "sent supervisor", { kind, via: SUPERVISOR.via });
  } catch (e) {
    log("ERROR", "supervisor send failed", { kind, error: String(e).slice(0, 200) });
    if (kind !== "supervisor-send-failed") {
      SUPERVISOR_PRESENT = false;
      alertBot("supervisor-send-failed", "Could not reach the supervisor (" + (SUPERVISOR.name || "Grok bot") + "): " + text, { dedupeKey: "supervisor-send-failed|" + kind });
    }
  }
}

function loadSupervisorState() {
  try { return JSON.parse(readFileSync(SUPERVISOR_STATE, "utf8")); } catch { return {}; }
}

// Stuck slices up the chain: each new hold (keyed by stuck_at) goes to the supervisor with its stuck.md (or straight to Den
// without one). Still held with no answer (no resolve, no escalated) after escalateMinutes: Den's phone directly. A retry
// the plugin refused (escalated: refused) goes to Den directly too.
function superviseStuck(agents) {
  const cfg = loadConfig();
  const factoryHome = cfg.factoryHome;
  SUPERVISOR_PRESENT = !!SUPERVISOR && (SUPERVISOR.via === "webhook" || (Array.isArray(agents) ? agents : []).some((a) => a.id === SUPERVISOR.paseoAgent && !a.archivedAt));
  if (SUPERVISOR && !SUPERVISOR_PRESENT) alertBot("supervisor-missing", "Supervisor " + (SUPERVISOR.name || "Grok bot") + " is missing or archived; stuck slices go straight to Den.", { dedupeKey: "supervisor-missing" });
  const st = loadSupervisorState();
  const now = Date.now();
  const live = new Set();
  for (const missionId of listCapMissions(factoryHome)) {
    for (const sl of readMissionSlices(factoryHome, missionId)) {
      const f = sl.fields;
      if (f.hold !== "stuck") continue;
      const key = missionId + "/" + sl.id + "@" + (f.stuck_at || "unknown");
      live.add(key);
      const rec = st[key] || {};
      if (!rec.sentAt) {
        const stuckFile = join(factoryHome, ".harness", "factory", "missions", missionId, "slices", sl.id, "stuck.md");
        let report = "";
        try { report = readFileSync(stuckFile, "utf8").slice(0, 3000); } catch {}
        alertBot("stuck", missionId + "/" + sl.id + " is held as stuck (" + (f.stuck_reason || "?") + "). stuck.md:\n" + (report || "(missing)"), { mission: missionId, slice: sl.id, dedupeKey: "stuck|" + key });
        rec.sentAt = now;
      }
      if (f.escalated === "refused" && !rec.refusedAt) {
        alertBot("stuck-refused", missionId + "/" + sl.id + ": the supervisor's retry was refused; it needs you. See stuck.md.", { mission: missionId, slice: sl.id, dedupeKey: "stuck-refused|" + key });
        rec.refusedAt = now;
      }
      const answered = f.resolve === "retry" || !!f.escalated;
      if (!answered && !rec.unansweredAt && now - rec.sentAt >= SUPERVISOR_ESCALATE_MS) {
        alertBot("stuck-unanswered", missionId + "/" + sl.id + " has been stuck (" + (f.stuck_reason || "?") + ") for " + Math.round((now - rec.sentAt) / 60000) + " minutes with no answer. See stuck.md.", { mission: missionId, slice: sl.id, dedupeKey: "stuck-unanswered|" + key });
        rec.unansweredAt = now;
      }
      st[key] = rec;
    }
  }
  for (const key of Object.keys(st)) if (!live.has(key)) delete st[key];
  // A plain dry run sends nothing, so it records nothing either.
  if (dryRun && !simulate) return;
  try { writeFileSync(SUPERVISOR_STATE, JSON.stringify(st, null, 2) + "\n", "utf8"); } catch {}
}

// The product repo a mission works in (`repo:` in mission.md), or "" when unset or missing.
function missionRepo(factoryHome, missionId) {
  try {
    const repo = expandHome(parseSliceFrontmatter(join(factoryHome, ".harness", "factory", "missions", missionId, "mission.md")).fields.repo || "");
    return repo && existsSync(repo) ? repo : "";
  } catch { return ""; }
}

// Tests a ship-proven PR skipped for a follow-up: every `TODO(<follow-up>)` on the repo's default branch, as "file:line".
const fetchedRepos = new Set();
function skippedTests(repo, followUp) {
  if (!repo || !followUp) return [];
  const git = (a) => spawnSync("git", ["-C", repo, ...a], { encoding: "utf8", windowsHide: true, timeout: 30_000 });
  if (!simulate && !fetchedRepos.has(repo)) { fetchedRepos.add(repo); git(["fetch", "-q", "origin"]); }
  const ref = git(["rev-parse", "--verify", "-q", "origin/HEAD"]).status === 0 ? "origin/HEAD" : "HEAD";
  const r = git(["grep", "-n", "-F", "TODO(" + followUp + ")", ref, "--"]);
  if (r.status !== 0) return [];
  return String(r.stdout || "").split(/\r?\n/).filter(Boolean).map((l) => {
    const rest = l.startsWith(ref + ":") ? l.slice(ref.length + 1) : l;
    const [file, line] = rest.split(":");
    return file + ":" + line;
  });
}

function loadFollowUpState() {
  try { return { digestAt: 0, merged: {}, stale: {}, setup: {}, ...JSON.parse(readFileSync(FOLLOWUP_STATE, "utf8")) }; } catch { return { digestAt: 0, merged: {}, stale: {}, setup: {} }; }
}

// The plugin's setup check holds a slice (`setup_hold`) when the preview site or browser port does not answer: no seat
// starts and no round is spent. The supervisor hears once per hold (keyed by `setup_since`) so it can get the setup fixed.
function setupHoldAlerts(st) {
  const factoryHome = loadConfig().factoryHome;
  st.setup ||= {};
  const live = new Set();
  for (const missionId of listCapMissions(factoryHome)) {
    for (const sl of readMissionSlices(factoryHome, missionId)) {
      const f = sl.fields;
      if (!f.setup_hold) continue;
      const key = missionId + "/" + sl.id + "@" + (f.setup_since || "unknown");
      live.add(key);
      if (st.setup[key]) continue;
      alertBot("setup-blocked", missionId + "/" + sl.id + " is waiting on its setup, not its code: " + f.setup_hold + ". No seat starts and no round is spent until it answers; get the preview site or browser debugging port fixed.", { mission: missionId, slice: sl.id, dedupeKey: "setup-blocked|" + key });
      st.setup[key] = Date.now();
    }
  }
  for (const key of Object.keys(st.setup)) if (!live.has(key)) delete st.setup[key];
}

const followUpOpen = (f) => !f.merged && f.phase !== "done";

// Ship-proven bookkeeping, so skipped tests don't become forgotten debt:
// - merge summary: once per ship-proven slice when it merges (PR, skipped tests, follow-up and its status);
// - skip-debt digest: once a day, every open follow-up with its skipped tests;
// - followup-stale: an open follow-up whose state.md has not changed for followUpStaleDays (3).
// All go through alertBot, so they reach the Grok bot (or Den without one).
function trackShipProven() {
  const factoryHome = loadConfig().factoryHome;
  const st = loadFollowUpState();
  const now = Date.now();
  const debt = [];
  for (const missionId of listCapMissions(factoryHome)) {
    const slices = readMissionSlices(factoryHome, missionId);
    const byId = new Map(slices.map((s) => [s.id, s]));
    let repo;
    const repoOf = () => (repo ??= missionRepo(factoryHome, missionId));
    for (const sl of slices) {
      const f = sl.fields;
      if (f.ship_proven_used === "on" && f.merged && f.follow_up) {
        const key = missionId + "/" + sl.id + "@" + f.merged;
        if (!st.merged[key]) {
          const fu = byId.get(f.follow_up);
          const skips = skippedTests(repoOf(), f.follow_up);
          const fuStatus = fu ? (followUpOpen(fu.fields) ? "open, phase " + (fu.fields.phase || "?") + ", run " + (fu.fields.run || "off") : "done") : "missing";
          alertBot("ship-proven-merged", missionId + "/" + sl.id + " shipped the proven part" + (f.pr ? " in PR " + (/^\d+$/.test(f.pr) ? "#" : "") + f.pr : "") + ". Skipped tests (TODO(" + f.follow_up + ")): " + (skips.length ? skips.join(", ") : "none found") + ". Follow-up " + f.follow_up + ": " + fuStatus + ".", { mission: missionId, slice: sl.id, dedupeKey: "ship-proven-merged|" + key });
          st.merged[key] = now;
        }
      }
      if (f.follow_up_of && followUpOpen(f)) {
        debt.push({ missionId, sl, skips: skippedTests(repoOf(), sl.id) });
        const key = missionId + "/" + sl.id + "@" + Math.round(sl.mtimeMs);
        if (now - sl.mtimeMs >= FOLLOWUP_STALE_MS && !st.stale[key]) {
          alertBot("followup-stale", "Follow-up " + missionId + "/" + sl.id + " (for " + f.follow_up_of + ") has not moved for " + Math.floor((now - sl.mtimeMs) / 86_400_000) + " days; its skipped tests are still in the product. Run it, or decide to drop them.", { mission: missionId, slice: sl.id, dedupeKey: "followup-stale|" + key });
          st.stale[key] = now;
        }
      }
    }
  }
  if (debt.length && now - (st.digestAt || 0) >= 24 * 60 * 60 * 1000) {
    const lines = debt.map((d) => d.missionId + "/" + d.sl.id + " (for " + d.sl.fields.follow_up_of + ", phase " + (d.sl.fields.phase || "?") + ", run " + (d.sl.fields.run || "off") + "): " + d.skips.length + " skipped" + (d.skips.length ? " - " + d.skips.join(", ") : ""));
    const total = debt.reduce((n, d) => n + d.skips.length, 0);
    alertBot("skip-debt", "Skip debt: " + total + " skipped test(s) across " + debt.length + " open follow-up(s).\n" + lines.join("\n"), { dedupeKey: "skip-debt|" + new Date(now).toISOString().slice(0, 10) });
    st.digestAt = now;
  }
  setupHoldAlerts(st);
  if (dryRun && !simulate) return;
  try { writeFileSync(FOLLOWUP_STATE, JSON.stringify(st, null, 2) + "\n", "utf8"); } catch {}
}

function notify(title, body) {
  if (dryRun) {
    log("INFO", `NOTIFY(dry-run): ${title} — ${body}`);
    return;
  }
  alertBot("notify", `${title}: ${body}`);
}

function paseo(argsList) {
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1", PASEO_NODE_ENV: "production" };
  const r = spawnSync(
    PASEO_EXE,
    ["--disable-warning=DEP0040", NODE_RUNNER, "node-script", CLI_ENTRY, ...argsList, "--json"],
    { env, encoding: "utf8", timeout: 60_000, windowsHide: true }
  );
  if (r.error) throw r.error;
  const stdout = (r.stdout || "").trim();
  const stderr = (r.stderr || "").trim();
  if (r.status !== 0 && !stdout.startsWith("[") && !stdout.startsWith("{")) {
    throw new Error(`paseo ${argsList.join(" ")} exit ${r.status}: ${stderr || stdout}`);
  }
  try {
    return stdout ? JSON.parse(stdout) : null;
  } catch {
    return { raw: stdout, stderr };
  }
}

function pathUnderSliceRoots(p) {
  if (!p) return false;
  const n = normalize(resolve(p.replace(/\\/g, "/")));
  return SLICE_ROOTS.some((root) => n === root || n.startsWith(root + "/") || n.startsWith(root + "\\"));
}

function isSafePermission(agent, permit) {
  const desc = String(permit.description || permit.summary || permit.tool || permit.kind || "");
  const cwd = agent?.cwd || permit.cwd || "";
  if (!pathUnderSliceRoots(cwd)) {
    return { safe: false, reason: "cwd-outside-slice" };
  }
  if (DESTRUCTIVE.some((re) => re.test(desc))) {
    return { safe: false, reason: "destructive-pattern" };
  }
  const paths = permit.paths || permit.files || [];
  if (Array.isArray(paths) && paths.some((fp) => !pathUnderSliceRoots(fp))) {
    return { safe: false, reason: "path-outside-slice" };
  }
  if (SAFE_READ_PATTERNS.some((re) => re.test(desc))) {
    return { safe: true, reason: "allowlisted-pattern" };
  }
  if (/write|edit|patch|create/i.test(desc) && pathUnderSliceRoots(cwd)) {
    return { safe: true, reason: "write-in-slice" };
  }
  return { safe: false, reason: "unclassified" };
}

function ghPrsReady() {
  const r = spawnSync(
    "gh",
    ["pr", "list", "--repo", "wiscodes-wordpress/QuickPress", "--state", "open", "--json", "number,title,reviewDecision,author"],
    { encoding: "utf8", timeout: 30_000, windowsHide: true }
  );
  if (r.status !== 0) return [];
  try {
    const rows = JSON.parse(r.stdout || "[]");
    // Bot PRs (Dependabot, app/*) are never "ready" for the factory. /\bready\b/ so "dom-ready" no longer matches.
    return rows.filter((pr) => !isBotPr(pr) && (pr.reviewDecision === "APPROVED" || /\bready\b/i.test(pr.title)));
  } catch {
    return [];
  }
}

function findAgentJson(id) {
  const root = join(homedir(), ".paseo", "agents");
  try {
    for (const d of readdirSync(root, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const f = join(root, d.name, id + ".json");
      if (existsSync(f)) return f;
    }
  } catch {}
  return null;
}

// A reopen can strip providerOptions.auto_accept and resumeOnStartup from the agent file; put them back (never touches model/labels).
function ensureManagerSettings(id) {
  const f = findAgentJson(id);
  if (!f) return false;
  try {
    const j = JSON.parse(readFileSync(f, "utf8").replace(/^\uFEFF/, ""));
    j.config = j.config || {};
    const po = j.config.providerOptions || {};
    if (po.auto_accept === true && j.resumeOnStartup === true) return false;
    j.config.providerOptions = { ...po, auto_accept: true };
    j.resumeOnStartup = true;
    writeFileSync(f, JSON.stringify(j, null, 2) + "\n", "utf8");
    log("INFO", "restored manager auto_accept/resumeOnStartup", { id });
    return true;
  } catch (e) {
    log("ERROR", "ensureManagerSettings failed", { id, error: String(e) });
    return false;
  }
}

function readKeepalive() {
  try { return JSON.parse(readFileSync(KEEPALIVE_STATE, "utf8")); } catch { return {}; }
}

/** Config id is machine-local and goes stale; fall back to the live Paseo agent name. */
function managerAgentPrefix(mission) {
  return `Factory manager (${mission})`;
}

function resolveManagerAgent(agents, spec) {
  if (!spec || !Array.isArray(agents)) return null;
  if (spec.id) {
    const byId = agents.find((a) => a.id === spec.id);
    if (byId) return byId;
  }
  const prefix = managerAgentPrefix(spec.mission);
  return agents.find((a) => String(a.name || a.title || "").startsWith(prefix)) ?? null;
}

function nudgeManager(agents, spec) {
  const manager = resolveManagerAgent(agents, spec);
  if (!manager) {
    alertBot("manager-missing", `Manager ${spec.mission} missing or archived; will not spawn a replacement`, { mission: spec.mission, id: spec.id });
    return;
  }
  const sendId = manager.id;
  log("INFO", "manager state", { mission: spec.mission, id: manager.id, status: manager.status, name: manager.name });

  const stalled = manager.status === "error" || manager.status === "failed";
  const errored = manager.requiresAttention && manager.attentionReason === "error";
  const closed = manager.status === "closed" && spec.keepAlive === true;
  if (!stalled && !errored && !closed) return;

  // Stay-alive: a closed manager gets a send (which wakes it), never a reload (reload leaves it closed and strips settings).
  // Throttled to one wake per 3 minutes; more than 6 wakes in an hour is a flapping alert.
  const now = Date.now();
  const st = readKeepalive();
  const rec = st[sendId] || { last: 0, wakes: [] };
  rec.wakes = (rec.wakes || []).filter((t) => now - t < 3600_000);
  if (closed && now - rec.last < 180_000) return;

  const prompt =
    (closed
      ? "Factory tick: stay running as the factory manager for " + spec.mission + "; do not end the session while a slice is runnable or a seat is working. "
      : "") + (spec.nudgePrompt || `Factory tick: mission ${spec.mission}; report blockers only.`);
  if (dryRun) {
    log("INFO", "would nudge manager via paseo send", { mission: spec.mission, status: manager.status, closed });
    return;
  }
  try {
    if (closed) ensureManagerSettings(sendId);
    paseo(["send", sendId, prompt, "--no-wait"]);
    if (closed) {
      spawnSync(process.execPath, ["-e", "setTimeout(()=>{},9000)"], { windowsHide: true });
      ensureManagerSettings(sendId);
      rec.last = now;
      rec.wakes.push(now);
      st[sendId] = rec;
      writeFileSync(KEEPALIVE_STATE, JSON.stringify(st), "utf8");
      log("INFO", "woke closed manager with stay-alive send", { mission: spec.mission, wakesLastHour: rec.wakes.length });
      if (rec.wakes.length > 6) alertBot("manager-flapping", `Manager ${spec.mission} closed ${rec.wakes.length} times in the last hour`, { id: sendId });
    } else {
      log("INFO", "nudged manager", { mission: spec.mission });
    }
  } catch (e) {
    alertBot("manager-nudge-failed", `Failed to nudge ${spec.mission}: ${String(e).slice(0, 300)}`, { id: sendId });
  }
}

// Plugin must be running; a failed/stopped plugin stops every factory tick. Reload only that plugin (no update).
function checkPlugin() {
  try {
    const rows = paseo(["plugin", "ls"]);
    const pl = Array.isArray(rows) ? rows.find((r) => r.id === "orchestrator") : null;
    if (!pl) return;
    if (pl.status === "running") return;
    if (dryRun) { log("INFO", "would reload orchestrator plugin", { status: pl.status }); return; }
    paseo(["plugin", "reload", "orchestrator"]);
    alertBot("plugin-reloaded", `Orchestrator plugin was ${pl.status}; reloaded it`, {});
  } catch (e) {
    log("ERROR", "plugin check failed", { error: String(e).slice(0, 300) });
  }
}

function parseReaDigest(text) {
  const running = [];
  const blocked = [];
  const needsYou = [];
  let section = "";
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("## Running")) section = "running";
    else if (line.startsWith("## Blocked")) section = "blocked";
    else if (line.startsWith("## Needs you")) section = "needs";
    else if (line.startsWith("## ")) section = "";
    else if (section === "running" && line.startsWith("- ")) running.push(line.slice(2).trim());
    else if (section === "blocked" && line.startsWith("- ") && !/^\(none\)/i.test(line.slice(2)))
      blocked.push(line.slice(2).trim());
    else if (section === "needs" && line.startsWith("- ") && !/^\(none\)/i.test(line.slice(2)))
      needsYou.push(line.slice(2).trim());
  }
  return { running, blocked, needsYou };
}

function watchQuickpressRea() {
  if (!existsSync(REA_DIGEST)) return;
  const digest = readFileSync(REA_DIGEST, "utf8");
  const snapshot = parseReaDigest(digest);
  const key = JSON.stringify(snapshot);
  let prev = "";
  if (existsSync(REA_WATCH_STATE)) prev = readFileSync(REA_WATCH_STATE, "utf8").trim();
  const line = `${new Date().toISOString()} running=${snapshot.running.join(";") || "—"} blocked=${snapshot.blocked.join(";") || "—"} needs=${snapshot.needsYou.join(";") || "—"}`;
  const dry = dryRun && !simulate;
  if (key === prev && !dry) return;
  if (!dry) {
    appendFileSync(REA_POST_LOG, line + "\n", "utf8");
    writeFileSync(REA_WATCH_STATE, key, "utf8");
  }
  log("INFO", "quickpress-rea digest changed", snapshot);
  if (snapshot.blocked.length || snapshot.needsYou.length) alertBot("factory-needs-attention", "factory digest: blocked or needs Den", snapshot);
}

function parseSliceFrontmatter(file) {
  const raw = readFileSync(file, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const m = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  const fm = m ? m[1] : "";
  const body = m ? m[2] : raw;
  const fields = {};
  for (const line of fm.split("\n")) {
    const i = line.indexOf(":");
    if (i < 0) continue;
    fields[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return { raw, fm, body, fields };
}

function writeSliceFrontmatter(file, patch) {
  const { fm, body } = parseSliceFrontmatter(file);
  let next = fm;
  for (const [key, val] of Object.entries(patch)) {
    const re = new RegExp("^" + key + ":.*$", "m");
    if (re.test(next)) next = next.replace(re, key + ": " + val);
    else next = next.replace(/\s*$/, "") + "\n" + key + ": " + val;
  }
  const out = "---\n" + next.replace(/\s*$/, "") + "\n---\n" + (body.startsWith("\n") ? body.slice(1) : body);
  if (out.includes("\r")) throw new Error("refusing to write CR to " + file);
  writeFileSync(file, out, "utf8");
}

function sliceIsReleased(sliceId) {
  return existsSync(join(RELEASE_DIR, sliceId));
}

function sliceAttemptCap(sliceId, defaultCap) {
  const fallback = defaultCap || ATTEMPT_CAP;
  const f = join(LOG_DIR, "attempt-cap-overrides", sliceId);
  if (!existsSync(f)) return fallback;
  const n = Number.parseInt(readFileSync(f, "utf8").trim(), 10);
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}

// Count consecutive Grok/content review failures from the end of proof.md.
// A later clean review resets the streak. A new builder attempt does not.
function countConsecutiveReviewFails(proofFile) {
  if (!existsSync(proofFile)) return 0;
  const lines = readFileSync(proofFile, "utf8").split(/\r?\n/);
  let fails = 0;
  let inFail = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (/review[- ]?pass(ed)?|review is clean|pack review clean|rea_pack:\s*pass/i.test(line) && !/review-failed/i.test(line)) {
      break;
    }
    if (/review-failed|Grok round\s+\d+[\s\S]{0,80}blocker/i.test(line)) {
      if (!inFail) {
        fails += 1;
        inFail = true;
      }
      continue;
    }
    if (/^# proof:|build-done|test-done|builder attempt\s+\d+/i.test(line)) inFail = false;
  }
  return fails;
}

function sliceSeatMatches(agent, sliceId) {
  const name = String(agent?.name || agent?.title || "");
  const labels = agent?.labels || {};
  const labelText = typeof labels === "object" ? Object.values(labels).join(" ") : String(labels);
  return name.includes(sliceId) || labelText.includes(sliceId);
}

function stopSliceSeats(agents, sliceId, stateAgent) {
  const stopped = [];
  const seen = new Set();
  const list = Array.isArray(agents) ? agents : [];
  for (const agent of list) {
    const id = agent?.id;
    if (!id || seen.has(id)) continue;
    const status = String(agent.status || "");
    if (status === "closed" || status === "archived") continue;
    const isManager = /Factory manager/i.test(String(agent.name || agent.title || ""));
    const isSulti = String(agent.name || "") === "Sulti" || String(id).startsWith("8e94e90a");
    if (isManager || isSulti) continue;
    const current = stateAgent && (id === stateAgent || id.startsWith(stateAgent) || stateAgent.startsWith(id));
    if (!current && !sliceSeatMatches(agent, sliceId)) continue;
    if (dryRun) {
      log("INFO", "would stop slice seat", { sliceId, id: id.slice(0, 8), status });
      stopped.push(id);
      seen.add(id);
      continue;
    }
    try {
      paseo(["stop", id]);
      log("INFO", "stopped slice seat", { sliceId, id: id.slice(0, 8), status });
      stopped.push(id);
    } catch (e) {
      log("ERROR", "failed to stop slice seat", { sliceId, id: id.slice(0, 8), error: String(e).slice(0, 200) });
    }
    seen.add(id);
  }
  return stopped;
}

function shouldAlertCap(sliceId, reason) {
  let st = {};
  try { st = JSON.parse(readFileSync(ATTEMPT_CAP_ALERT_STATE, "utf8")); } catch {}
  const rec = st[sliceId] || {};
  const now = Date.now();
  const key = reason;
  if (rec[key] && now - rec[key] < OUTBOUND_DEDUPE_MS) return false;
  rec[key] = now;
  st[sliceId] = rec;
  try { writeFileSync(ATTEMPT_CAP_ALERT_STATE, JSON.stringify(st, null, 2) + "\n", "utf8"); } catch {}
  return true;
}

// Hard cap for quickpress-rea: attempt >= 6, or more than 2 consecutive Grok review
// failures with no clean pack review since. Sets run: off + hold: attempt-cap (LF) and
// stops live seats. Re-applies if the manager turns run back on, unless Den/the bot
// created LOG_DIR/attempt-cap-released/<slice-id>.
function missionCapSettings(factoryHome, missionId) {
  const file = join(factoryHome, ".harness", "factory", "missions", missionId, "mission.md");
  const out = { attemptCap: ATTEMPT_CAP, reviewFailCap: REVIEW_FAIL_CAP, disabled: false, roundCap: false };
  if (!existsSync(file)) return out;
  let fields = {};
  try { fields = parseSliceFrontmatter(file).fields; } catch { return out; }
  // With round_cap set the plugin counts real rounds and seat restarts itself (hold: stuck), so the raw
  // `attempt` count (every seat started, restarts included) is no longer used as a cap here.
  const rc = Number.parseInt(String(fields.round_cap || "").trim(), 10);
  if (Number.isFinite(rc) && rc >= 1) out.roundCap = true;
  const raw = String(fields.attempt_cap || "").trim().toLowerCase();
  if (raw === "off" || raw === "0" || raw === "false") return { ...out, disabled: true };
  if (raw) {
    const n = Number.parseInt(raw, 10);
    if (Number.isFinite(n) && n >= 1) out.attemptCap = n;
  }
  const rf = Number.parseInt(String(fields.review_fail_cap || "").trim(), 10);
  if (Number.isFinite(rf) && rf >= 1) out.reviewFailCap = rf;
  return out;
}

function listCapMissions(factoryHome) {
  const missionsRoot = join(factoryHome, ".harness", "factory", "missions");
  if (ATTEMPT_CAP_MISSIONS.includes("*")) {
    try {
      return readdirSync(missionsRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch { return ["quickpress-rea"]; }
  }
  return ATTEMPT_CAP_MISSIONS.slice();
}

// Hard cap: attempt >= cap, or more than reviewFailCap consecutive Grok review
// failures with no clean pack review since. Sets run: off + hold: attempt-cap (LF) and
// stops live seats. Re-applies if the manager turns run back on, unless Den/the bot
// created LOG_DIR/attempt-cap-released/<slice-id>.
function enforceAttemptCap(agents) {
  const cfg = loadConfig();
  const factoryHome = cfg.factoryHome;
  for (const missionId of listCapMissions(factoryHome)) {
    const caps = missionCapSettings(factoryHome, missionId);
    if (caps.disabled) continue;
    const slicesDir = join(factoryHome, ".harness", "factory", "missions", missionId, "slices");
    if (!existsSync(slicesDir)) {
      log("INFO", "attempt-cap: no slices dir", { missionId, slicesDir });
      continue;
    }
    let entries = [];
    try { entries = readdirSync(slicesDir, { withFileTypes: true }); } catch (e) {
      log("ERROR", "attempt-cap: cannot list slices", { missionId, error: String(e) });
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const sliceId = ent.name;
      const stateFile = join(slicesDir, sliceId, "state.md");
      if (!existsSync(stateFile)) continue;
      let fields;
      try { fields = parseSliceFrontmatter(stateFile).fields; } catch (e) {
        log("ERROR", "attempt-cap: bad state.md", { missionId, sliceId, error: String(e).slice(0, 200) });
        continue;
      }
      if (sliceIsReleased(sliceId)) {
        if (fields.hold === "attempt-cap") log("INFO", "attempt-cap released; not re-applying", { missionId, sliceId });
        continue;
      }
      const attempt = Number.parseInt(fields.attempt, 10) || 0;
      // Infra retries (a seat lost to a provider or network error) are not the slice's fault: they never count
      // toward the cap, even if a plugin version bumps `attempt` for them.
      const infraRetries = Number.parseInt(fields.infra_retries, 10) || 0;
      const countedAttempts = Math.max(0, attempt - infraRetries);
      const runOn = fields.run === "on";
      // The plugin's infra hold is a provider outage, not a stuck slice: it releases itself after 30 minutes.
      if (fields.hold === "infra") continue;
      // The plugin's stuck hold: keep it off and stop its seats if the manager turns it back on. Den releases it
      // with `resolve: retry` in state.md, which the plugin clears on its next pass.
      if (fields.hold === "stuck") {
        if (!runOn || fields.resolve === "retry") continue;
        if (dryRun) {
          log("INFO", "would re-apply stuck hold", { mission: missionId, slice: sliceId });
          continue;
        }
        try {
          writeSliceFrontmatter(stateFile, { run: "off" });
          const stopped = stopSliceSeats(agents, sliceId, fields.agent);
          log("INFO", "re-applied stuck hold", { mission: missionId, slice: sliceId, stopped: stopped.map((id) => id.slice(0, 8)) });
          if (shouldAlertCap(sliceId, "stuck-reapply")) {
            alertBot("stuck", missionId + "/" + sliceId + " is held as stuck (" + (fields.stuck_reason || "?") + ") and was turned back on; set run: off again. See stuck.md.", { mission: missionId, slice: sliceId });
          }
        } catch (e) {
          log("ERROR", "stuck re-apply failed", { missionId, sliceId, error: String(e).slice(0, 300) });
        }
        continue;
      }
      const held = fields.hold === "attempt-cap";
      const reviewFails = countConsecutiveReviewFails(join(slicesDir, sliceId, "proof.md"));
      const cap = sliceAttemptCap(sliceId, caps.attemptCap);
      const overAttempts = !caps.roundCap && countedAttempts >= cap;
      const overReviews = reviewFails > caps.reviewFailCap;
      // Only act on slices that are currently run: on. Finished/archived slices keep their history.
      if (!runOn) continue;
      const reason = held ? "reapply" : overAttempts ? "attempt-cap" : overReviews ? "review-fail-cap" : "none";
      if (reason === "none") continue;
      const extra = { mission: missionId, slice: sliceId, attempt, infraRetries, countedAttempts, reviewFails, head: fields.head || "", phase: fields.phase || "", reason, cap, reviewFailCap: caps.reviewFailCap };
      if (dryRun) {
        log("INFO", "would apply attempt-cap (" + reason + ")", extra);
        if (runOn) stopSliceSeats(agents, sliceId, fields.agent);
        continue;
      }
      try {
        writeSliceFrontmatter(stateFile, { run: "off", hold: "attempt-cap" });
        const stopped = stopSliceSeats(agents, sliceId, fields.agent);
        log("INFO", "applied attempt-cap", { ...extra, stopped: stopped.map((id) => id.slice(0, 8)) });
        if (shouldAlertCap(sliceId, reason)) {
          alertBot(
            "attempt-cap",
            missionId + "/" + sliceId + " held: " + reason + " (attempt " + attempt + (infraRetries ? ", " + infraRetries + " infra retries not counted" : "") + ", consecutive review fails " + reviewFails + ")",
            { ...extra, stopped: stopped.map((id) => id.slice(0, 8)) },
          );
        }
      } catch (e) {
        log("ERROR", "attempt-cap apply failed", { missionId, sliceId, error: String(e).slice(0, 300) });
      }
    }
  }
}

function loadSeatSeen() {
  try { return JSON.parse(readFileSync(SEAT_SEEN_STATE, "utf8")); } catch { return {}; }
}

function saveSeatSeen(st) {
  try { writeFileSync(SEAT_SEEN_STATE, JSON.stringify(st, null, 2) + "\n", "utf8"); } catch {}
}

function sliceHasLiveSeat(agents, sliceId, stateAgent) {
  const list = Array.isArray(agents) ? agents : [];
  for (const agent of list) {
    const id = agent?.id;
    if (!id) continue;
    const status = String(agent.status || "");
    if (!/^(running|thinking|active)$/i.test(status)) continue;
    const isManager = /Factory manager/i.test(String(agent.name || agent.title || ""));
    const isSulti = String(agent.name || "") === "Sulti" || String(id).startsWith("8e94e90a");
    if (isManager || isSulti) continue;
    const current = stateAgent && (id === stateAgent || id.startsWith(stateAgent) || stateAgent.startsWith(id));
    if (current || sliceSeatMatches(agent, sliceId)) return true;
  }
  return false;
}

function readMissionSlices(factoryHome, missionId) {
  const slicesDir = join(factoryHome, ".harness", "factory", "missions", missionId, "slices");
  const out = [];
  if (!existsSync(slicesDir)) return out;
  let entries = [];
  try { entries = readdirSync(slicesDir, { withFileTypes: true }); } catch { return out; }
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name.startsWith("_")) continue;
    const stateFile = join(slicesDir, ent.name, "state.md");
    if (!existsSync(stateFile)) continue;
    try {
      const fields = parseSliceFrontmatter(stateFile).fields;
      out.push({ id: ent.name, fields, mtimeMs: statSync(stateFile).mtimeMs });
    } catch {}
  }
  return out;
}

// Finished = merged, phase done, audit-done / rea-scout-done verdict, or ready review/ci.
function sliceFinished(f) {
  return !!(f.merged || f.phase === "done" || /(audit-done|rea-scout-done)/.test(f.verdict || "") || /^(review|ci)$/.test(f.ready || ""));
}

// Merged-pending: a ship slice that is ready but not merged, not archived, with no hold.
function sliceMergePending(f) {
  return f.kind === "ship" && f.ready === "ci" && !f.merged && !f.archived && !f.hold;
}

function slicePlanGateWaiting(f) {
  const steered = String(f.steered || "");
  if (steered === "plan" || steered.startsWith("plan@")) return true;
  const storyPath = expandHome(String(f.story || "").trim());
  if (storyPath && existsSync(storyPath)) {
    try {
      if (parseSliceFrontmatter(storyPath).fields.status === "awaiting-approval") return true;
    } catch { /* ignore unreadable story */ }
  }
  return false;
}

function sliceWorkable(f, byId) {
  if (slicePlanGateWaiting(f)) return false;
  if (f.archived === "on" || (f.duplicate_of || "").trim()) return false;
  if (f.capture === "human") return false;
  if (sliceFinished(f) || f.hold || f.run === "on") return false;
  const deps = String(f.depends || "").split(",").map((d) => d.trim()).filter(Boolean);
  return deps.every((d) => byId[d] && sliceFinished(byId[d].fields));
}

function loadNudgeState() {
  try { return JSON.parse(readFileSync(NUDGE_STATE, "utf8")); } catch { return {}; }
}

// Ask the mission manager to continue. Throttled to one continue-nudge per mission and reason per 10 minutes.
function nudgeManagerContinue(agents, missionId, reason, detail) {
  const spec = loadManagers().find((m) => m.mission === missionId);
  if (!spec) {
    log("INFO", "no manager configured to nudge", { missionId, reason });
    return false;
  }
  const manager = resolveManagerAgent(Array.isArray(agents) ? agents : [], spec);
  if (!manager) return false;
  const sendId = manager.id;
  const st = loadNudgeState();
  const key = missionId + "|" + reason;
  const now = Date.now();
  if (st[key] && now - st[key] < NUDGE_THROTTLE_MS) {
    log("INFO", "manager continue-nudge throttled", { missionId, reason });
    return false;
  }
  const prompt = "[system] Factory watcher: " + reason + ". " + detail + " Continue per the staged-rounds process: pick the next workable slice (or fix round), stage what is proven, and keep the attempt cap. Do not open a PR for any slice with hold: no-pr. Report blockers only.";
  st[key] = now;
  if (dryRun) {
    log("INFO", "would nudge manager (continue)", { missionId, reason, managerStatus: manager.status, detail: detail.slice(0, 200) });
    if (simulate) { try { writeFileSync(NUDGE_STATE, JSON.stringify(st, null, 2) + "\n", "utf8"); } catch {} }
    return true;
  }
  try {
    paseo(["send", sendId, prompt, "--no-wait"]);
    writeFileSync(NUDGE_STATE, JSON.stringify(st, null, 2) + "\n", "utf8");
    log("INFO", "nudged manager (continue)", { missionId, reason });
    return true;
  } catch (e) {
    log("ERROR", "manager continue-nudge failed", { missionId, reason, error: String(e).slice(0, 200) });
    return false;
  }
}

// Detector 2: run: on with no live seat — nudge the manager at NO_SEAT_NUDGE_MS (default 5m); alert the supervisor chain at STALL_MS (default 10m) if still stuck.
function enforceStalls(agents) {
  const cfg = loadConfig();
  const factoryHome = cfg.factoryHome;
  const seen = loadSeatSeen();
  const now = Date.now();
  for (const missionId of listCapMissions(factoryHome)) {
    for (const sl of readMissionSlices(factoryHome, missionId)) {
      const f = sl.fields;
      const key = missionId + "/" + sl.id;
      if (f.run !== "on") { delete seen[key]; delete seen[key + "|nudged"]; continue; }
      // A setup hold has its own alert (setup-blocked); it is not a stalled seat. An infra hold is a provider outage the
      // plugin releases itself: no stall alert, no manager nudge, no supervisor escalation.
      if (f.hold === "attempt-cap" || f.hold === "stuck" || f.hold === "infra" || f.setup_hold) continue;
      if (slicePlanGateWaiting(f)) { seen[key] = now; continue; }
      if (f.e2e_state === "running" && f.e2e_pid && processAlive(Number(f.e2e_pid))) { seen[key] = now; continue; }
      if (sliceHasLiveSeat(agents, sl.id, f.agent)) { seen[key] = now; continue; }
      // Last sign of life: latest of last live seat seen, phase_since, and the state file's own mtime.
      const last = Math.max(seen[key] || 0, Date.parse(f.phase_since || "") || 0, sl.mtimeMs);
      if (!last) { seen[key] = now; continue; }
      const idleMs = now - last;
      const minutes = Math.round(idleMs / 60000);
      const nudgeKey = key + "|nudged";
      if (idleMs >= NO_SEAT_NUDGE_MS && !seen[nudgeKey]) {
        nudgeManagerContinue(
          agents,
          missionId,
          "slice " + sl.id + " is run: on with no running seat for " + minutes + " minutes",
          "Check its seat, respawn or fix, or stage and move on.",
        );
        seen[nudgeKey] = now;
      }
      if (idleMs < STALL_MS) continue;
      if (f.e2e_state === "running" && f.e2e_pid && !processAlive(Number(f.e2e_pid))) {
        nudgeManagerContinue(
          agents,
          missionId,
          "slice " + sl.id + " e2e-local runner died (pid " + f.e2e_pid + ")",
          "Restart the full browser suite on the PR head or let the factory tick pick it up.",
        );
      }
      alertBot(
        "stall",
        key + " is run: on but has had no running seat for " + minutes + " minutes (phase " + (f.phase || "?") + ")",
        { mission: missionId, slice: sl.id, phase: f.phase || "", minutes, lastSeen: new Date(last).toISOString() },
      );
      if (!seen[nudgeKey]) {
        nudgeManagerContinue(agents, missionId, "slice " + sl.id + " is run: on with no running seat for " + minutes + " minutes", "Check its seat, respawn or fix, or stage and move on.");
        seen[nudgeKey] = now;
      }
    }
  }
  saveSeatSeen(seen);
}

function processAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error && error.code) === "EPERM";
  }
}

// Detector 1: nothing is running, there is workable (or merge-pending) work, and it has been idle for IDLE_MS (default 10 minutes).
// Idle age is the newest state.md change in the mission. Held slices (attempt-cap, no-pr, etc.) are never "workable".
function enforceFinishedIdle(agents) {
  const cfg = loadConfig();
  const factoryHome = cfg.factoryHome;
  const now = Date.now();
  for (const missionId of listCapMissions(factoryHome)) {
    const slices = readMissionSlices(factoryHome, missionId);
    if (!slices.length) continue;
    if (slices.some((sl) => sl.fields.run === "on" && sl.fields.hold !== "attempt-cap" && sl.fields.hold !== "stuck")) continue;
    const byId = Object.fromEntries(slices.map((sl) => [sl.id, sl]));
    const workable = slices.filter((sl) => sliceWorkable(sl.fields, byId));
    const mergePending = slices.filter((sl) => sliceMergePending(sl.fields));
    if (!workable.length && !mergePending.length) continue;
    const newest = Math.max(...slices.map((sl) => sl.mtimeMs));
    const idleMs = now - newest;
    if (idleMs < IDLE_MS) continue;
    const minutes = Math.round(idleMs / 60000);
    const names = workable.map((sl) => sl.id).concat(mergePending.map((sl) => sl.id + " (merge pending)"));
    alertBot(
      "finished-idle",
      missionId + " has been idle " + minutes + " minutes with workable slices not running: " + names.join(", "),
      { mission: missionId, slice: missionId, minutes, workable: workable.map((sl) => sl.id), mergePending: mergePending.map((sl) => sl.id), dedupeKey: "finished-idle|" + missionId },
    );
    nudgeManagerContinue(agents, missionId, "factory idle " + minutes + " minutes", "Workable: " + names.join(", ") + ".");
  }
}

// Detector 3a: write a heartbeat every tick. 3b: next tick, alert if the previous heartbeat is stale (watcher gap).
function writeHeartbeat(stage) {
  if (dryRun && !simulate) return;
  try { writeFileSync(HEARTBEAT_FILE, JSON.stringify({ at: new Date().toISOString(), epochMs: Date.now(), stage, pid: process.pid }, null, 2) + "\n", "utf8"); } catch {}
}

function readHeartbeatAgeMs() {
  try {
    const hb = JSON.parse(readFileSync(HEARTBEAT_FILE, "utf8"));
    const t = Number(hb.epochMs) || Date.parse(hb.at || "");
    return Number.isFinite(t) ? Date.now() - t : null;
  } catch { return null; }
}

function checkHeartbeatGap(kind) {
  const age = readHeartbeatAgeMs();
  if (age === null) {
    if (kind === "watcher-stalled") alertBot("watcher-stalled", "nudger heartbeat file is missing or unreadable", { dedupeKey: "watcher-stalled", slice: "nudger" });
    return;
  }
  if (age > HEARTBEAT_MAX_MS) {
    const minutes = Math.round(age / 60000);
    alertBot(kind, kind === "watcher-stalled" ? "nudger heartbeat is " + minutes + " minutes old; the watcher is not ticking" : "nudger heartbeat gap of " + minutes + " minutes before this tick (PC asleep, offline, or watcher down)", { minutes, dedupeKey: kind, slice: "nudger" });
  }
}

async function tick() {
  log("INFO", `tick start dryRun=${dryRun} simulate=${simulate} quiet=${quiet}`);
  // Gap check first (previous heartbeat), then stamp this tick before any daemon call.
  checkHeartbeatGap("watcher-gap");
  writeHeartbeat("start");

  let agents;
  try {
    agents = simulate
      ? JSON.parse(readFileSync(fakeAgentsFile, "utf8"))
      : paseo(["ls"]);
  } catch (e) {
    log("ERROR", "paseo ls failed", { error: String(e) });
    notify("Paseo nudger", "Cannot reach local Paseo daemon");
    return;
  }
  if (!Array.isArray(agents)) agents = [];
  TICK_AGENTS = agents;
  try { const q = loadQuiet(); if (q.sent["notify|daemon||unreachable"]) { delete q.sent["notify|daemon||unreachable"]; saveQuiet(q); } } catch {}

  superviseStuck(agents);
  trackShipProven();
  enforceAttemptCap(agents);
  enforceStalls(agents);
  enforceFinishedIdle(agents);

  for (const spec of loadManagers()) {
    nudgeManager(agents, spec);
  }

  if (simulate) {
    writeHeartbeat("end");
    log("INFO", "tick end");
    return;
  }

  let permits;
  try {
    permits = paseo(["permit", "ls"]);
  } catch (e) {
    log("ERROR", "permit ls failed", { error: String(e) });
    permits = [];
  }
  if (!Array.isArray(permits)) permits = [];

  for (const permit of permits) {
    const agentId = permit.agentId || permit.agent;
    const agent = agents.find((a) => a.id === agentId);
    const check = isSafePermission(agent, permit);
    const reqId = permit.id || permit.requestId;
    log("INFO", "permission", { agentId, reqId, check });
    if (!check.safe) continue;
    if (dryRun) {
      log("INFO", "would allow permission", { agentId, reqId, reason: check.reason });
    } else {
      try {
        paseo(["permit", "allow", agentId, reqId]);
        log("INFO", "allowed permission", { agentId, reqId });
      } catch (e) {
        log("ERROR", "permit allow failed", { agentId, reqId, error: String(e) });
      }
    }
  }

  try {
    const prs = ghPrsReady();
    for (const pr of prs) {
      log("ALERT", "PR ready for merge", { number: pr.number, title: pr.title });
      notify("QuickPress PR ready", `#${pr.number} ${pr.title}`);
    }
  } catch {
    log("INFO", "gh pr check skipped");
  }

  watchQuickpressRea();

  writeHeartbeat("end");
  log("INFO", "tick end");
}

if (checkHeartbeatOnly) {
  // Tiny independent check (second Task Scheduler task): no daemon, no gh.
  checkHeartbeatGap("watcher-stalled");
  log("INFO", "heartbeat check done", { ageMinutes: (() => { const a = readHeartbeatAgeMs(); return a === null ? null : Math.round(a / 60000); })() });
} else if (loop && !dryRun) {
  log("INFO", "loop mode — 2 minute interval");
  for (;;) {
    await tick();
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
} else {
  await tick();
  if (dryRun) {
    log("INFO", "dry-run complete — no scheduler registered");
  }
}
