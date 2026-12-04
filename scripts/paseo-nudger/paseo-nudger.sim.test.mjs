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

test("finished-idle: finished scout, next slice workable, idle 15 min -> alert + manager nudge", () => {
  const w = world();
  slice(w, "scout", finishedScout, 15);
  slice(w, "next", nextSlice, 15);
  const r = run(w);
  const got = kinds(r).includes("finished-idle");
  note("finished-idle", "scout audit-done, next slice workable, nothing running 15 min", got, true);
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

test("dedupe: first stall alert sends immediately; repeat inside 30 min is held; after 30 min it re-sends", () => {
  const w = world();
  slice(w, "busy", { kind: "ship", phase: "build", run: "on", phase_since: new Date(Date.now() - 15 * MIN).toISOString() }, 15);
  const a = run(w);
  assert.match(a.out, /SIMULATED outbound send/);
  note("outbound first occurrence", "first stall alert", /SIMULATED outbound send/.test(a.out), true);
  const b = run(w);
  assert.match(b.out, /outbound alert deduped/);
  assert.equal(b.alerts.length, 2, "local record still written each tick");
  note("outbound repeat inside 30 min", "same stall one tick later", !/outbound alert deduped/.test(b.out), false);
  const stateFile = join(w.logDir, "outbound-alerts.json");
  const st = JSON.parse(readFileSync(stateFile, "utf8"));
  for (const k of Object.keys(st)) st[k] = Date.now() - 31 * MIN;
  writeFileSync(stateFile, JSON.stringify(st));
  const c = run(w);
  const resent = (c.out.match(/SIMULATED outbound send/g) || []).length === 1;
  note("outbound repeat after 30 min", "same stall 31 min later", resent, true);
  assert.ok(resent, c.out);
  cleanup(w);
});

test.after(() => {
  console.log("\nPROOF TABLE (detector | simulated stall | alert produced | expected)");
  for (const p of proof) console.log("  " + p.detector.padEnd(34) + " | " + p.stall.padEnd(62) + " | " + p["alert produced"].padEnd(3) + " | " + p.expected);
});