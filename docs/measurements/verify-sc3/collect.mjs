// Collector for the Verify SC-3 measurement: reads this machine's story files, activity logs, verify records and gh once,
// and writes snapshot.json (ids, PR, merge time, counts and flags only). The report is rendered from that file.
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const CI_START = "2026-11-21T02:41:45Z";
export const VERIFY_AT = "2026-12-11T20:25:10Z";

const time = (iso) => Date.parse(iso ?? "");

// Failed runs of the CI workflow created inside the PR's open window (edges included). Cancelled and skipped runs do not count.
export function failedCiRuns(runs, pr) {
  return runs.filter((r) => r.conclusion === "failure" && time(r.createdAt) >= time(pr.createdAt) && time(r.createdAt) <= time(pr.mergedAt)).length;
}

// activity.jsonl entries → { "initiative/story": { fixCiStarted, verifyFailed } }. Entries with no story are ignored.
export function activityCounts(entries) {
  const out = {};
  for (const e of entries) {
    const fix = typeof e.text === "string" && e.text.startsWith("Fix CI started");
    const verify = typeof e.text === "string" && e.text.startsWith("Verify failed on");
    if (!e.story || !e.initiative || (!fix && !verify)) continue;
    const rowKey = `${e.initiative}/${e.story}`;
    let row = out[rowKey];
    if (row == null) {
      row = { fixCiStarted: 0, verifyFailed: 0 };
      out[rowKey] = row;
    }
    if (fix) row.fixCiStarted++;
    else row.verifyFailed++;
  }
  return out;
}

const count = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

// The only shape that is committed: no titles, no paths.
export function snapshotRow({ initiative, fm, pr, failedCi, counts, verifyRecord }) {
  const rounds = fm.review_rounds === undefined || fm.review_rounds === "" ? null : Number(fm.review_rounds);
  return {
    initiative,
    id: fm.id,
    pr: pr.number,
    mergedAt: pr.mergedAt,
    failedCi,
    fixCiStarted: counts?.fixCiStarted ?? 0,
    fixAttempts: count(fm.fix_attempts),
    reviewRounds: Number.isFinite(rounds) ? rounds : null,
    verifyFailed: counts?.verifyFailed ?? 0,
    verifyRan: ["yes", "true"].includes(String(fm.merged_verified).toLowerCase()) || verifyRecord,
  };
}

// Loaded here, not at the top: the agent-memory report pulls in the whole shared/ tree, which the pure parts above do not need.
async function main() {
  const { run, readEntries, storyFiles } = await import("../../telemetry/agent-memory/report.mjs");
  const here = dirname(fileURLToPath(import.meta.url));
  const repo = resolve(run("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: here }).trim(), "..");
  const cutoff = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const gh = (args) => JSON.parse(run("gh", args, { cwd: repo }));
  let rows;
  try {
    const merged = gh(["pr", "list", "--state", "merged", "--limit", "1000", "--json", "number,mergedAt"]);
    const activity = [];
    const base = join(repo, ".harness", "initiatives");
    for (const init of readdirSync(base)) if (existsSync(join(base, init, "activity.jsonl"))) activity.push(...readEntries(join(base, init, "activity.jsonl")));
    const counts = activityCounts(activity);
    rows = [];
    for (const f of storyFiles(repo)) {
      const listed = merged.find((p) => String(p.number) === f.fm.pr);
      if (!listed || time(listed.mergedAt) < time(CI_START) || time(listed.mergedAt) > time(cutoff)) continue;
      const pr = gh(["pr", "view", String(listed.number), "--json", "number,headRefName,createdAt,mergedAt"]);
      const runs = gh(["run", "list", "--workflow", "CI", "--branch", pr.headRefName, "--limit", "200", "--json", "conclusion,createdAt,headSha"]);
      rows.push(snapshotRow({
        initiative: f.initiative, fm: f.fm, pr, failedCi: failedCiRuns(runs, pr),
        counts: counts[`${f.initiative}/${f.fm.id}`], verifyRecord: existsSync(join(base, f.initiative, "verify", `${f.fm.id}.json`)),
      }));
    }
  } catch (err) {
    console.error(`gh failed, nothing written: ${err.stderr || err.message}`);
    process.exit(1);
  }
  rows.sort((a, b) => time(a.mergedAt) - time(b.mergedAt) || (a.initiative + a.id < b.initiative + b.id ? -1 : 1));
  writeFileSync(join(here, "snapshot.json"), `${JSON.stringify({ ciStart: CI_START, verifyAt: VERIFY_AT, cutoff, stories: rows }, null, 2)}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
