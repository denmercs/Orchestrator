// Simulated-state proof for the nudger's stall detectors.
// Every scenario builds a throwaway factory (temp dir), runs `paseo-nudger.mjs --simulate` (dry run:
// no Paseo daemon, no gh, no network), and reads the alerts and log it produced. Live slices are never touched.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, utimesSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const NUDGER = join(here, "paseo-nudger.mjs");
const MIN = 60_000;
const proof = [];

function world(extraCfg = {}) {
  const root = mkdtempSync(join(tmpdir(), "nudger-sim-"));
  const logDir = join(root, "logs");
  const cfg = join(root, "config.json");
  writeFileSync(cfg, JSON.stringify({
    factoryHome: root, logDir, attemptCapMissions: ["m1"], ntfyTopic: "sim-topic",
    managers: [{ mission: "m1", id: "mgr-1", keepAlive: true }],
    ...extraCfg,
  }));
  mkdirSync(logDir, { recursive: true });
  const agentsFile = join(root, "agents.json");
  setAgents({ root, agentsFile }, [{ id: "mgr-1", name: "Factory manager m1", status: "idle" }]);
  return { root, logDir, cfg, agentsFile };
}
function setAgents(w, list) { writeFileSync(w.agentsFile, JSON.stringify(list)); }
// Quiet stall gate: manager must be idle ≥20 min with no activity in the last 10 min.
function idleManager(w, ageMin = 25, extra = []) {
  const updatedAt = new Date(Date.now() - ageMin * MIN).toISOString();
  setAgents(w, [{ id: "mgr-1", name: "Factory manager m1", status: "idle", updatedAt }, ...extra]);
}
function slice(w, id, fm, ageMin) {
  const dir = join(w.root, ".harness", "factory", "missions", "m1", "slices", id);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "state.md");
  writeFileSync(file, "---\n" + Object.entries(fm).map(([k, v]) => k + ": " + v).join("\n") + "\n---\n");
  const t = new Date(Date.now() - ageMin * MIN);
  utimesSync(file, t, t);
}
function heartbeat(w, ageMin) {
  writeFileSync(join(w.logDir, "heartbeat.json"), JSON.stringify({ at: "x", epochMs: Date.now() - ageMin * MIN }));
}
function run(w, extra = []) {
  const r = spawnSync(process.execPath, [NUDGER, "--simulate", "--once", "--config", w.cfg, "--fake-agents", w.agentsFile, ...extra], { encoding: "utf8" });
  const out = (r.stdout || "") + (r.stderr || "");
  const alertsFile = join(w.logDir, "alerts.jsonl");
  const alerts = existsSync(alertsFile) ? readFileSync(alertsFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { out, alerts, status: r.status };
}
const kinds = (r) => r.alerts.map((a) => a.kind);
const note = (detector, stall, got, expected) => proof.push({ detector, stall, "alert produced": got ? "yes" : "no", expected: expected ? "yes" : "no" });
const cleanup = (w) => rmSync(w.root, { recursive: true, force: true });

const finishedScout = { kind: "scout", phase: "done", run: "off", verdict: "audit-done", ready: "ci", archived: "on" };
const nextSlice = { kind: "ship", phase: "spec", run: "off", depends: "scout" };

test("finished-idle: finished scout, next slice workable, idle 21 min -> alert + manager nudge + outbound", () => {
  const w = world();
  slice(w, "scout", finishedScout, 21);
  slice(w, "next", nextSlice, 21);
  idleManager(w);
  const r = run(w);
  const got = kinds(r).includes("finished-idle");
  note("finished-idle", "scout audit-done, next slice workable, nothing running 21 min", got, true);
  assert.ok(got, r.out);
  assert.match(r.out, /would nudge manager \(continue\)/);
  assert.match(r.out, /SIMULATED outbound send/);
  cleanup(w);
});

test("finished-idle: idle only 3 min -> no alert", () => {
  const w = world();
  slice(w, "scout", finishedScout, 3);
  slice(w, "next", nextSlice, 3);
  const r = run(w);
  note("finished-idle (negative)", "same state but idle 3 min", kinds(r).includes("finished-idle"), false);
  assert.ok(!kinds(r).includes("finished-idle"), r.out);
  cleanup(w);
});

test("finished-idle: capture human deferred slice -> no alert", () => {
  const w = world();
  slice(w, "scout", finishedScout, 30);
  slice(w, "human-fu", { ...nextSlice, capture: "human", hold: "gate" }, 30);
  const r = run(w);
  note("finished-idle (negative)", "capture: human + hold: gate, idle 30 min", kinds(r).includes("finished-idle"), false);
  assert.ok(!kinds(r).includes("finished-idle"), r.out);
  cleanup(w);
});

test("finished-idle: next slice on hold: no-pr -> no alert (held work is not workable)", () => {
  const w = world();
  slice(w, "scout", finishedScout, 30);
  slice(w, "next", { ...nextSlice, hold: "no-pr" }, 30);
  const r = run(w);
  note("finished-idle (negative)", "next slice hold: no-pr, idle 30 min", kinds(r).includes("finished-idle"), false);
  assert.ok(!kinds(r).includes("finished-idle"), r.out);
  cleanup(w);
});

test("finished-idle: run: off mid-flight (review-failed, no hold) 20 min -> alert", () => {
  const w = world();
  slice(w, "parked", { kind: "scout", phase: "review", run: "off", verdict: "review-failed" }, 20);
  const r = run(w);
  const got = kinds(r).includes("finished-idle");
  note("finished-idle", "slice parked run: off after review-failed, no hold, 20 min", got, true);
  assert.ok(got, r.out);
  cleanup(w);
});

test("finished-idle: ship slice ready ci, not merged, no hold (merged-pending) 20 min -> alert", () => {
  const w = world();
  slice(w, "ship", { kind: "ship", phase: "ship", run: "off", ready: "ci" }, 20);
  const r = run(w);
  const got = kinds(r).includes("finished-idle");
  note("finished-idle", "ship slice ready: ci, merge pending, 20 min", got, true);
  assert.ok(got, r.out);
  cleanup(w);
});

test("stall: run: on with no running seat for 15 min -> alert + manager nudge", () => {
  const w = world();
  slice(w, "busy", { kind: "ship", phase: "build", run: "on", phase_since: new Date(Date.now() - 15 * MIN).toISOString() }, 15);
  const r = run(w);
  const got = kinds(r).includes("stall");
  note("no-seat stall (10 min)", "run: on, no running seat, 15 min", got, true);
  assert.ok(got, r.out);
  assert.match(r.out, /would nudge manager \(continue\)/);
  cleanup(w);
});

test("stall: 5 min with no seat -> no alert; live running seat -> no alert", () => {
  const w = world();
  slice(w, "busy", { kind: "ship", phase: "build", run: "on", phase_since: new Date(Date.now() - 5 * MIN).toISOString() }, 5);
  assert.ok(!kinds(run(w)).includes("stall"));
  note("no-seat stall (negative)", "run: on, no seat, only 5 min", false, false);
  const w2 = world();
  slice(w2, "busy", { kind: "ship", phase: "build", run: "on", agent: "seat-9", phase_since: new Date(Date.now() - 40 * MIN).toISOString() }, 40);
  setAgents(w2, [{ id: "mgr-1", name: "Factory manager m1", status: "idle" }, { id: "seat-9", name: "busy builder", status: "running" }]);
  const r2 = run(w2);
  note("no-seat stall (negative)", "run: on, seat running (stale file 40 min)", kinds(r2).includes("stall"), false);
  assert.ok(!kinds(r2).includes("stall"), r2.out);
  cleanup(w); cleanup(w2);
});

test("heartbeat: tick writes heartbeat.json; stale heartbeat (8 min) -> --check-heartbeat alerts; fresh -> silent; missing -> alerts", () => {
  const w = world();
  const t1 = run(w);
  assert.ok(existsSync(join(w.logDir, "heartbeat.json")), t1.out);
  note("heartbeat written each tick", "normal tick", true, true);

  heartbeat(w, 8);
  const stale = run(w, ["--check-heartbeat"]);
  const gotStale = kinds(stale).includes("watcher-stalled");
  note("heartbeat check (6 min)", "heartbeat 8 min old", gotStale, true);
  assert.ok(gotStale, stale.out);

  const w2 = world();
  heartbeat(w2, 1);
  const fresh = run(w2, ["--check-heartbeat"]);
  note("heartbeat check (negative)", "heartbeat 1 min old", kinds(fresh).includes("watcher-stalled"), false);
  assert.ok(!kinds(fresh).includes("watcher-stalled"), fresh.out);

  const w3 = world();
  const missing = run(w3, ["--check-heartbeat"]);
  note("heartbeat check", "heartbeat file missing", kinds(missing).includes("watcher-stalled"), true);
  assert.ok(kinds(missing).includes("watcher-stalled"), missing.out);

  const w4 = world();
  heartbeat(w4, 9);
  const gap = run(w4);
  note("heartbeat gap on next tick", "previous tick 9 min ago (PC slept/offline)", kinds(gap).includes("watcher-gap"), true);
  assert.ok(kinds(gap).includes("watcher-gap"), gap.out);
  [w, w2, w3, w4].forEach(cleanup);
});

test("manager closed -> woken", () => {
  const w = world();
  setAgents(w, [{ id: "mgr-1", name: "Factory manager m1", status: "closed" }]);
  const r = run(w);
  const got = /would nudge manager via paseo send/.test(r.out) && /"closed":true/.test(r.out);
  note("manager closed", "keepAlive manager status closed", got, true);
  assert.ok(got, r.out);
  cleanup(w);
});

test("dedupe: stall outbound sends once; quiet holds repeat until state changes", () => {
  const w = world();
  const since = new Date(Date.now() - 21 * MIN).toISOString();
  slice(w, "busy", { kind: "ship", phase: "build", run: "on", phase_since: since }, 21);
  idleManager(w);
  const a = run(w);
  assert.match(a.out, /SIMULATED outbound send/);
  note("outbound first occurrence", "first stall alert after 20 min gate", /SIMULATED outbound send/.test(a.out), true);
  const b = run(w);
  assert.match(b.out, /quiet: alert suppressed.*already sent/);
  assert.equal(b.alerts.length, 2, "local record still written each tick");
  note("quiet repeat same state", "same stall one tick later", /quiet: alert suppressed/.test(b.out), true);
  slice(w, "busy", { kind: "ship", phase: "build", run: "off", phase_since: since }, 21);
  const qf = join(w.logDir, "quiet-dedupe.json");
  const quietMid = JSON.parse(readFileSync(qf, "utf8"));
  for (const key of Object.keys(quietMid.sent)) {
    if (key.startsWith("stall|busy|")) delete quietMid.sent[key];
  }
  writeFileSync(qf, JSON.stringify(quietMid));
  writeFileSync(join(w.logDir, "outbound-alerts.json"), "{}");
  slice(w, "busy", { kind: "ship", phase: "test", run: "on", phase_since: since }, 21);
  idleManager(w);
  const c = run(w);
  const resent = (c.out.match(/SIMULATED outbound send/g) || []).length === 1;
  note("outbound after state change", "stall cleared then run on again", resent, true);
  assert.ok(resent, c.out);
  cleanup(w);
});

function mission(w, fm) {
  const file = join(w.root, ".harness", "factory", "missions", "m1", "mission.md");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "---\n" + Object.entries(fm).map(([k, v]) => k + ": " + v).join("\n") + "\n---\nOutcome.\n");
}

test("stuck: a held slice the manager turned back on is switched off again, and is not reported as a stall", () => {
  const w = world();
  slice(w, "held", { kind: "ship", phase: "build", run: "on", hold: "stuck", stuck_reason: "rounds" }, 15);
  const r = run(w);
  assert.match(r.out, /would re-apply stuck hold/);
  assert.ok(!kinds(r).includes("stall"), r.out);
  note("stuck re-apply", "hold: stuck turned back on by the manager", /would re-apply stuck hold/.test(r.out), true);
  cleanup(w);
});

test("stuck: resolve: retry from the human is left for the plugin to release", () => {
  const w = world();
  slice(w, "held", { kind: "ship", phase: "build", run: "on", hold: "stuck", resolve: "retry" }, 1);
  const r = run(w);
  assert.doesNotMatch(r.out, /would re-apply stuck hold/);
  cleanup(w);
});

test("round_cap: a mission that caps rounds no longer holds on the raw attempt count", () => {
  const capped = world();
  mission(capped, { round_cap: 3 });
  slice(capped, "busy", { kind: "ship", phase: "build", run: "on", attempt: 9 }, 1);
  assert.doesNotMatch(run(capped).out, /would apply attempt-cap/);
  cleanup(capped);
  const legacy = world();
  slice(legacy, "busy", { kind: "ship", phase: "build", run: "on", attempt: 9 }, 1);
  assert.match(run(legacy).out, /would apply attempt-cap \(attempt-cap\)/);
  cleanup(legacy);
});

test("infra retries: attempt 8 with 3 infra retries is under a cap of 6; attempt 7 with none is capped", () => {
  const infra = world();
  slice(infra, "busy", { kind: "ship", phase: "build", run: "on", attempt: 8, infra_retries: 3 }, 1);
  const r = run(infra);
  assert.doesNotMatch(r.out, /would apply attempt-cap/, r.out);
  note("attempt cap (negative)", "attempt 8, infra_retries 3, cap 6", /would apply attempt-cap/.test(r.out), false);
  cleanup(infra);
  const plain = world();
  slice(plain, "busy", { kind: "ship", phase: "build", run: "on", attempt: 7, infra_retries: 0 }, 1);
  const r2 = run(plain);
  assert.match(r2.out, /would apply attempt-cap \(attempt-cap\)/, r2.out);
  note("attempt cap", "attempt 7, infra_retries 0, cap 6", /would apply attempt-cap/.test(r2.out), true);
  cleanup(plain);
});

test("infra hold: a provider outage gets no stall alert, no manager nudge and no supervisor escalation", () => {
  const w = world({ supervisor: { name: "Grok bot", id: "bot-app-1", webhook: "https://example.invalid/hook" } });
  const since = new Date(Date.now() - 20 * MIN).toISOString();
  slice(w, "s", { kind: "ship", phase: "build", run: "on", attempt: 9, hold: "infra", infra_retries: 5, infra_hold_at: since, phase_since: since }, 20);
  const r = run(w);
  assert.ok(!kinds(r).includes("stall"), r.out);
  assert.ok(!kinds(r).includes("stuck"), r.out);
  assert.doesNotMatch(r.out, /would nudge manager \(continue\)/);
  assert.doesNotMatch(r.out, /SIMULATED supervisor send/);
  assert.doesNotMatch(r.out, /would apply attempt-cap/);
  note("no-seat stall (negative)", "hold: infra (provider outage), no seat 20 min", kinds(r).includes("stall"), false);
  cleanup(w);
});

// A Paseo-session supervisor (paseoAgent); the webhook-app supervisor is covered further down.
const grok = { paseoAgent: "grok-1", name: "Grok bot" };
const withGrok = (w) => setAgents(w, [{ id: "mgr-1", name: "Factory manager m1", status: "idle" }, { id: "grok-1", name: "Grok bot", status: "idle" }]);
function stuckSlice(w, extra = {}) {
  slice(w, "held", { kind: "ship", phase: "build", run: "off", hold: "stuck", stuck_reason: "stalls", stuck_at: "2026-12-03T10:00:00.000Z", ...extra }, 1);
  writeFileSync(join(w.root, ".harness", "factory", "missions", "m1", "slices", "held", "stuck.md"), "# Stuck: held\n\n- Reason: stalls: 2 seat restarts\n");
}

test("supervisor: a new stuck slice goes to the Grok bot with stuck.md, not straight to Den's phone", () => {
  const w = world({ supervisor: grok });
  withGrok(w);
  stuckSlice(w);
  const r = run(w);
  assert.match(r.out, /SIMULATED supervisor send.*"kind":"stuck"/);
  assert.match(r.out, /Reason: stalls/);
  assert.doesNotMatch(r.out, /SIMULATED outbound send.*"kind":"stuck"/);
  note("supervisor stuck", "new hold: stuck, Grok bot present", /SIMULATED supervisor send/.test(r.out), true);
  const again = run(w);
  assert.doesNotMatch(again.out, /SIMULATED supervisor send.*"kind":"stuck"/, "sent once per hold");
  cleanup(w);
});

test("supervisor: a stall alert reaches the Grok bot instead of the phone", () => {
  const w = world({ supervisor: grok });
  idleManager(w, 25, [{ id: "grok-1", name: "Grok bot", status: "idle" }]);
  slice(w, "busy", { kind: "ship", phase: "build", run: "on", phase_since: new Date(Date.now() - 21 * MIN).toISOString() }, 21);
  const r = run(w);
  assert.match(r.out, /SIMULATED supervisor send.*"kind":"stall"/);
  assert.doesNotMatch(r.out, /SIMULATED outbound send.*"kind":"stall"/);
  cleanup(w);
});

test("supervisor: a missing Grok bot sends the stuck slice straight to Den", () => {
  const w = world({ supervisor: grok });
  stuckSlice(w);
  const r = run(w);
  assert.match(r.out, /SIMULATED outbound send.*"kind":"supervisor-missing"/);
  assert.match(r.out, /SIMULATED outbound send.*"kind":"stuck"/);
  assert.doesNotMatch(r.out, /SIMULATED supervisor send/);
  cleanup(w);
});

test("supervisor: stuck with no answer past escalateMinutes pings Den directly; an answer stops it", () => {
  const w = world({ supervisor: { ...grok, escalateMinutes: 30 } });
  withGrok(w);
  stuckSlice(w);
  run(w);
  const stateFile = join(w.logDir, "supervisor-stuck.json");
  const st = JSON.parse(readFileSync(stateFile, "utf8"));
  for (const k of Object.keys(st)) st[k].sentAt = Date.now() - 31 * MIN;
  writeFileSync(stateFile, JSON.stringify(st));
  const late = run(w);
  assert.match(late.out, /SIMULATED outbound send.*"kind":"stuck-unanswered"/);
  note("stuck unanswered", "Grok bot silent 31 min on a stuck slice", /stuck-unanswered/.test(late.out), true);
  cleanup(w);

  const answered = world({ supervisor: grok });
  withGrok(answered);
  stuckSlice(answered, { escalated: "human" });
  run(answered);
  const file = join(answered.logDir, "supervisor-stuck.json");
  const st2 = JSON.parse(readFileSync(file, "utf8"));
  for (const k of Object.keys(st2)) st2[k].sentAt = Date.now() - 31 * MIN;
  writeFileSync(file, JSON.stringify(st2));
  assert.doesNotMatch(run(answered).out, /stuck-unanswered/);
  cleanup(answered);
});

test("supervisor: a retry the plugin refused goes straight to Den", () => {
  const w = world({ supervisor: grok });
  withGrok(w);
  stuckSlice(w, { stuck_reason: "rounds", escalated: "refused" });
  const r = run(w);
  assert.match(r.out, /SIMULATED outbound send.*"kind":"stuck-refused"/);
  cleanup(w);
});

test("supervisor: a slice whose stuck hold was released is skipped: no stuck, unanswered or refused alert, and its record is dropped", () => {
  const w = world({ supervisor: { ...grok, escalateMinutes: 30 } });
  withGrok(w);
  stuckSlice(w);
  const first = run(w);
  assert.match(first.out, /SIMULATED supervisor send.*"kind":"stuck"/, "held: the supervisor hears");
  const stateFile = join(w.logDir, "supervisor-stuck.json");
  const st = JSON.parse(readFileSync(stateFile, "utf8"));
  for (const k of Object.keys(st)) st[k].sentAt = Date.now() - 31 * MIN;
  writeFileSync(stateFile, JSON.stringify(st));
  // The plugin released the hold (resolve: retry consumed): same stuck_at and reason, but no `hold: stuck`.
  slice(w, "held", { kind: "ship", phase: "build", run: "on", stuck_reason: "stalls", stuck_at: "2026-12-03T10:00:00.000Z", escalated: "refused", resolved_by: "supervisor" }, 1);
  const after = run(w);
  assert.doesNotMatch(after.out, /"kind":"stuck(-unanswered|-refused)?"/, "a released slice gets no supervisor alert");
  assert.deepEqual(JSON.parse(readFileSync(stateFile, "utf8")), {}, "its record is dropped");
  note("stuck released", "hold: stuck removed after a retry", /"kind":"stuck/.test(after.out), false);
  cleanup(w);
});

test("supervisor webhook: the Grok bot app gets stuck slices and alerts by webhook; no Paseo session is needed", () => {
  const w = world({ supervisor: { name: "Grok bot", id: "bot-app-1", webhook: "https://example.invalid/hook" } });
  stuckSlice(w);
  slice(w, "busy", { kind: "ship", phase: "build", run: "on", phase_since: new Date(Date.now() - 21 * MIN).toISOString() }, 21);
  idleManager(w, 25, [{ id: "bot-app-1", name: "Grok bot", status: "idle" }]);
  const r = run(w);
  assert.match(r.out, /SIMULATED supervisor send.*"kind":"stuck".*"via":"webhook"/);
  assert.match(r.out, /SIMULATED supervisor send.*"kind":"stall".*"via":"webhook"/);
  assert.doesNotMatch(r.out, /supervisor-missing/);
  assert.doesNotMatch(r.out, /SIMULATED outbound send.*"kind":"(stuck|stall)"/);
  note("supervisor webhook", "Grok bot app by webhook gets stuck + stall", /"via":"webhook"/.test(r.out), true);
  cleanup(w);
});

test("supervisor webhook: an id with no webhook is not a supervisor yet, so alerts go straight to Den", () => {
  const w = world({ supervisor: { name: "Grok bot", id: "bot-app-1" } });
  stuckSlice(w);
  const r = run(w);
  assert.doesNotMatch(r.out, /SIMULATED supervisor send/);
  assert.match(r.out, /SIMULATED outbound send.*"kind":"stuck"/);
  cleanup(w);
});

// A product repo with one test skipped for the follow-up `s-e2e`, and mission.md pointing at it.
function productRepo(w) {
  const repo = join(w.root, "product");
  mkdirSync(join(repo, "tests"), { recursive: true });
  writeFileSync(join(repo, "tests", "sticky.spec.js"), "test('a', () => {});\ntest.skip('sticky header', () => {}); // TODO(s-e2e) group position\n");
  const git = (...a) => spawnSync("git", ["-C", repo, ...a], { encoding: "utf8" });
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=sim", "-c", "user.email=sim@example.invalid", "commit", "-qm", "init");
  const missionDir = join(w.root, ".harness", "factory", "missions", "m1");
  mkdirSync(missionDir, { recursive: true });
  writeFileSync(join(missionDir, "mission.md"), "---\nrepo: " + repo.replace(/\\/g, "/") + "\n---\n");
  return repo;
}

test("ship-proven merge summary: one message with the PR, the skipped test and the follow-up", () => {
  const w = world();
  productRepo(w);
  slice(w, "s", { kind: "ship", phase: "done", run: "off", ship_proven_used: "on", follow_up: "s-e2e", pr: "41", merged: "2026-12-03T10:00:00Z" }, 5);
  slice(w, "s-e2e", { kind: "ship", phase: "spec", run: "off", follow_up_of: "s", depends: "scout" }, 5);
  const r = run(w);
  const msg = r.alerts.find((a) => a.kind === "ship-proven-merged");
  assert.ok(msg, r.out);
  assert.match(msg.message, /PR #41/);
  assert.match(msg.message, /tests\/sticky\.spec\.js:2/);
  assert.match(msg.message, /Follow-up s-e2e: open, phase spec/);
  note("ship-proven merged", "ship-proven slice merged with one TODO(s-e2e) skip", !!msg, true);
  const again = run(w);
  assert.equal(again.alerts.filter((a) => a.kind === "ship-proven-merged").length, 1, "sent once only");
  cleanup(w);
});

test("skip debt: a daily digest lists open follow-ups and their skipped tests; a done follow-up drops out", () => {
  const w = world();
  productRepo(w);
  slice(w, "s-e2e", { kind: "ship", phase: "build", run: "on", follow_up_of: "s" }, 5);
  const r = run(w);
  const digest = r.alerts.find((a) => a.kind === "skip-debt");
  assert.ok(digest, r.out);
  assert.match(digest.message, /1 skipped test\(s\) across 1 open follow-up/);
  assert.match(digest.message, /m1\/s-e2e \(for s, phase build/);
  assert.equal(run(w).alerts.filter((a) => a.kind === "skip-debt").length, 1, "once a day");
  assert.ok(!kinds(r).includes("followup-stale"), "fresh follow-up is not stale");
  cleanup(w);

  const done = world();
  productRepo(done);
  slice(done, "s-e2e", { kind: "ship", phase: "done", run: "off", follow_up_of: "s", merged: "2026-12-03T10:00:00Z" }, 5);
  assert.ok(!kinds(run(done)).includes("skip-debt"));
  cleanup(done);
});

test("followup-stale: a follow-up untouched for more than 3 days alerts once", () => {
  const w = world();
  productRepo(w);
  slice(w, "s-e2e", { kind: "ship", phase: "spec", run: "off", follow_up_of: "s" }, 4 * 24 * 60);
  const r = run(w);
  const stale = r.alerts.find((a) => a.kind === "followup-stale");
  assert.ok(stale, r.out);
  assert.match(stale.message, /has not moved for 4 days/);
  note("followup-stale", "follow-up untouched 4 days", !!stale, true);
  assert.equal(run(w).alerts.filter((a) => a.kind === "followup-stale").length, 1, "alerts once");
  cleanup(w);
});

test("skip-debt and followup-stale stay quiet when the follow-up is run: off", () => {
  const w = world({ supervisor: { name: "Grok bot", id: "bot-app-1", webhook: "https://example.invalid/hook" } });
  productRepo(w);
  slice(w, "s-e2e", { kind: "ship", phase: "spec", run: "off", follow_up_of: "s" }, 4 * 24 * 60);
  const r = run(w);
  assert.match(r.out, /quiet: alert suppressed.*skip-debt/);
  assert.match(r.out, /quiet: alert suppressed.*followup-stale/);
  assert.doesNotMatch(r.out, /SIMULATED supervisor send.*"kind":"(skip-debt|followup-stale)"/);
  assert.doesNotMatch(r.out, /SIMULATED outbound send.*"kind":"(skip-debt|followup-stale)"/);
  cleanup(w);
});

test("stall: run on with steered plan@ waits for approval, not a stalled seat", () => {
  const w = world();
  slice(w, "s-plan", { kind: "ship", phase: "build", run: "on", steered: "plan@p-1", agent: "p-1" }, 20);
  const r = run(w);
  note("stall (negative)", "plan gate waiting (steered plan@)", kinds(r).includes("stall"), false);
  assert.ok(!kinds(r).includes("stall"), r.out);
  cleanup(w);
});

test("finished-idle: awaiting-approval story on a slice is not workable", () => {
  const w = world();
  const story = join(w.root, "stories", "s-await", "story.md");
  mkdirSync(dirname(story), { recursive: true });
  writeFileSync(story, "---\nstatus: awaiting-approval\n---\n\n");
  slice(w, "scout", finishedScout, 15);
  slice(w, "s-await", { kind: "ship", phase: "build", run: "off", story, depends: "scout" }, 15);
  const r = run(w);
  const got = kinds(r).includes("finished-idle");
  note("finished-idle (negative)", "workable list skips awaiting-approval story", got, false);
  assert.ok(!got, r.out);
  cleanup(w);
});

test("setup-blocked: a slice the plugin holds on its setup reaches the Grok bot once, and is not called a stall", () => {
  const w = world({ supervisor: { name: "Grok bot", id: "bot-app-1", webhook: "https://example.invalid/hook" } });
  slice(w, "s", { kind: "ship", phase: "test", run: "on", setup_hold: "http://127.0.0.1:8888/: HTTP 500", setup_since: "2026-12-03T10:00:00Z", phase_since: new Date(Date.now() - 20 * MIN).toISOString() }, 20);
  const r = run(w);
  assert.match(r.out, /SIMULATED supervisor send.*"kind":"setup-blocked"/);
  assert.ok(!kinds(r).includes("stall"), "a setup hold is not a stalled seat");
  note("setup-blocked", "plugin setup check holds a slice (preview 500)", kinds(r).includes("setup-blocked"), true);
  assert.equal(run(w).alerts.filter((a) => a.kind === "setup-blocked").length, 1, "once per hold");
  cleanup(w);
});

test.after(() => {
  console.log("\nPROOF TABLE (detector | simulated stall | alert produced | expected)");
  for (const p of proof) console.log("  " + p.detector.padEnd(34) + " | " + p.stall.padEnd(62) + " | " + p["alert produced"].padEnd(3) + " | " + p.expected);
});