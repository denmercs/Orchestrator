import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { factoryDir, sliceDir } from "./factory-layout";
import { missionRepo } from "./factory-repo";
import { frontmatter } from "./harness-layout";
const readText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
const normalizeTest = (test: string) => test.replace(/\\/g, "/").replace(/:\d+:\d+(?= ›|$)/, "").replace(/\s+/g, " ").trim();

export type FullSuiteReport = {
  failing?: string[];
  new?: string[];
  flaky?: string[];
  tagged?: { test: string; tags: string[] }[];
  hung_specs?: string[];
  ran_at?: string;
};

/** `Sun 23:00` in `America/Chicago` (or mission `e2e_full_tz`). */
export function weeklyFullDue(weekly: string, tz: string, now: Date, lastWeekKey: string | undefined): boolean {
  const m = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat)\s+(\d{1,2}):(\d{2})$/.exec(weekly.trim());
  if (!m) return false;
  const wantDay = m[1];
  const wantH = Number(m[2]);
  const wantM = Number(m[3]);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz || "America/Chicago",
    weekday: "short",
    hour: "numeric",
    minute: "numeric",
    hour12: false,
    year: "numeric",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const day = get("weekday").slice(0, 3);
  const hour = Number(get("hour"));
  const minute = Number(get("minute"));
  const year = get("year");
  const weekKey = `${year}-W${isoWeek(now, tz)}`;
  if (lastWeekKey === weekKey) return false;
  if (day !== wantDay) return false;
  return hour * 60 + minute >= wantH * 60 + wantM;
}

function isoWeek(now: Date, tz: string): string {
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  const d = new Date(`${fmt}T12:00:00Z`);
  const onejan = new Date(d.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((d.getTime() - onejan.getTime()) / 86400000 + onejan.getUTCDay() + 1) / 7);
  return String(week).padStart(2, "0");
}

// The two slice ids a full run opens: `<prefix>-e2e-…`, prefix from the mission's `e2e_full_slice_prefix` (default: its id).
export function fullSuiteSlices(root: string, mission: string): { newFailures: string; backlog: string } {
  const file = join(factoryDir(root), "missions", mission, "mission.md");
  const prefix = (frontmatter(readText(file)).e2e_full_slice_prefix ?? "").trim() || mission;
  return { newFailures: `${prefix}-e2e-full-new-failures`, backlog: `${prefix}-e2e-baseline-backlog` };
}

const baselineFile = (root: string, mission: string) => join(factoryDir(root), "missions", mission, "e2e-nightly.json");

export function readMainBaseline(root: string, mission: string): string[] {
  try {
    const j = JSON.parse(readText(baselineFile(root, mission))) as { failing?: string[] };
    return (j.failing ?? []).map(normalizeTest);
  } catch {
    return [];
  }
}

function groupBySpec(tests: string[]): Record<string, string[]> {
  const groups: Record<string, string[]> = {};
  for (const t of tests) {
    const spec = t.split(" › ")[0]?.trim() || "unknown";
    groups[spec] ??= [];
    groups[spec].push(t);
  }
  return groups;
}

export function applyFullSuiteReport(root: string, mission: string, sha: string, report: FullSuiteReport, summary: string): string {
  const file = baselineFile(root, mission);
  let prev: Record<string, unknown> = {};
  try {
    prev = JSON.parse(readText(file)) as Record<string, unknown>;
  } catch {}
  const failing = (report.failing ?? []).map(normalizeTest);
  const fresh = (report.new ?? failing.filter((t) => !readMainBaseline(root, mission).includes(t))).map(normalizeTest);
  writeFileSync(
    file,
    JSON.stringify({ ...prev, state: "done", sha, failing, summary, last_full_at: report.ran_at ?? new Date().toISOString(), flaky: report.flaky ?? [] }, null, 2),
    "utf8",
  );

  const reportPath = join(factoryDir(root), "missions", mission, "logs", `e2e-full-${sha.slice(0, 8)}-report.json`);
  mkdirSync(join(reportPath, ".."), { recursive: true });
  writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");

  if (fresh.length) ensureNewFailuresSlice(root, mission, sha, fresh, report);
  const baselineOnly = failing.filter((t) => !fresh.includes(t));
  if (baselineOnly.length) ensureBaselineBacklogSlice(root, mission, baselineOnly);

  return fresh.length
    ? `Scheduled full suite on main (${sha.slice(0, 8)}): ${summary}. New failures (${fresh.length}) → slice ${fullSuiteSlices(root, mission).newFailures} (cap 3 rounds, targeted reruns only).`
    : `Scheduled full suite on main (${sha.slice(0, 8)}): ${summary}. No new failures vs baseline.`;
}

function ensureNewFailuresSlice(root: string, mission: string, sha: string, fresh: string[], report: FullSuiteReport) {
  const ids = fullSuiteSlices(root, mission);
  const dir = sliceDir(root, mission, ids.newFailures);
  mkdirSync(dir, { recursive: true });
  const groups = groupBySpec(fresh);
  const specBody = [
    `# ${ids.newFailures}`,
    "",
    "One fix slice for **all new** full-suite failures (grouped by spec). **Do not** rerun the full ~114 suite in fix rounds — only failing tests/specs until green.",
    "",
    "After all targeted tests pass: run **confirmation** = touched spec files + `e2e/smoke.list`, then PR and **auto-merge when CI green**.",
    "",
    "## New failures by root spec",
    ...Object.entries(groups).flatMap(([spec, tests]) => [`### ${spec}`, ...tests.map((t) => `- ${t}`), ""]),
    "",
    report.hung_specs?.length ? `Hung specs (watchdog): ${report.hung_specs.join(", ")}` : "",
  ].join("\n");
  writeFileSync(join(dir, "spec.md"), specBody, "utf8");
  writeFileSync(join(dir, "proof.md"), `full-suite @ ${sha.slice(0, 8)}\n`, "utf8");
  const statePath = join(dir, "state.md");
  const repo = missionRepo(root, mission);
  writeFileSync(
    statePath,
    `---
kind: infra
phase: build
run: on
round_cap: 3
attempt_cap: 3
${repo ? `repo: ${repo}\n` : ""}e2e_fix_mode: targeted-only
e2e_confirm: smoke-plus-touched
auto_merge: ci-green
full_suite_sha: ${sha}
e2e_fix_specs: ${[...new Set(fresh.map((t) => t.split(" › ")[0]))].join(",")}
---
`,
    "utf8",
  );
}

function ensureBaselineBacklogSlice(root: string, mission: string, baseline: string[]) {
  const ids = fullSuiteSlices(root, mission);
  const dir = sliceDir(root, mission, ids.backlog);
  mkdirSync(dir, { recursive: true });
  const specBody = [
    `# ${ids.backlog}`,
    "",
    "Low-priority backlog: failures that already existed on the main baseline. **Not** mixed into story or new-failure fix work.",
    "",
    ...baseline.map((t) => `- ${t}`),
  ].join("\n");
  writeFileSync(join(dir, "spec.md"), specBody, "utf8");
  if (!existsSync(join(dir, "state.md"))) {
    const repo = missionRepo(root, mission);
    writeFileSync(
      join(dir, "state.md"),
      `---
kind: infra
phase: backlog
run: off
priority: low
round_cap: 3
${repo ? `repo: ${repo}\n` : ""}---
`,
      "utf8",
    );
  }
  writeFileSync(join(dir, "proof.md"), `baseline count ${baseline.length}\n`, "utf8");
}