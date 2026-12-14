// CI-time report: renders snapshot.json into ../ci-time.md. Pure render, CLI behind the main check.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const round1 = (n) => Math.round(n * 10) / 10;
const sec = (n) => `${round1(n)}s`;
const delta = (a, b) => `${b - a >= 0 ? "+" : "-"}${round1(Math.abs(b - a))}s`;
const table = (head, rows) => [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
// "Run actions/checkout@<40 hex>" → "actions/checkout"; "Run npm test" → "npm test"
const stepName = (n) => n.replace(/^Run /, "").replace(/@[0-9a-f]{40}/, "");

export function render(s) {
  const left = Object.entries(s.trend.leftOut).map(([k, v]) => `${v} ${k === "failure" ? "failed" : k}`).join(" and ");
  const names = [...new Set([...Object.keys(s.stepSplit.old.steps), ...Object.keys(s.stepSplit.new.steps)])];
  const stepRows = [
    ["Queue before the job starts", sec(s.stepSplit.old.queueSeconds), sec(s.stepSplit.new.queueSeconds), delta(s.stepSplit.old.queueSeconds, s.stepSplit.new.queueSeconds)],
    ...names.map((n) => {
      const a = s.stepSplit.old.steps[n] ?? 0;
      const b = s.stepSplit.new.steps[n] ?? 0;
      return [stepName(n), sec(a), sec(b), delta(a, b)];
    }),
  ];
  const parts = [
    "# CI time: where it went",
    `Per-file times are measured on \`${s.measuredOn}\` at test concurrency 2: the ranking carries over to the CI runner, the absolute seconds do not. Baseline \`${s.baselineCommit}\` (last main commit on 2026-12-08 CST, which is 2026-12-09 05:52 UTC, so the UTC-day trend table below already counts about six hours of the Dec 9 growth), head \`${s.headCommit}\`. Suite size: ${s.tests.base} tests at \`${s.baselineCommit}\`, ${s.tests.head} at \`${s.headCommit}\` (skipped and todo tests are counted as tests, so this is a little above the passing count). A file's time is the sum of its top-level tests: module import and setup before the first test are not in it.`,
    "## Run time per day\nSuccessful CI runs only, start to last update, by UTC day. " + (left ? `${left} runs are left out.` : ""),
    table(["Day", "Runs", "Median", "Mean"], s.trend.days.map((d) => [d.day, d.count, sec(d.medianSeconds), sec(d.meanSeconds)])),
    `## Step split\nMedian of each step over the latest ${s.stepSplit.old.runs} successful main runs on ${s.stepSplit.old.day} against the latest ${s.stepSplit.new.runs} on ${s.stepSplit.new.day}, so one slow or fast run does not decide the table. The step split uses main runs only while the trend above counts every successful run (pull-request branches too), so the two differences do not add up exactly.`,
    table(["Step", s.stepSplit.old.day, s.stepSplit.new.day, "Change"], stepRows),
    "## 15 slowest test files",
    table(["#", "File", "Time"], s.slowest.map((f, i) => [i + 1, f.file, sec(f.seconds)])),
    "## Files that added the most time since the baseline",
    table(["File", "Baseline", "Head", "Added"], s.growth.map((f) => [f.file, sec(f.baseSeconds), sec(f.headSeconds), delta(f.baseSeconds, f.headSeconds)])),
    "## Areas",
    table(["Area", "Files", "Baseline", "Head", "Added"], s.areas.map((a) => [a.area, a.files, sec(a.baseSeconds), sec(a.headSeconds), delta(a.baseSeconds, a.headSeconds)])),
    ...(s.justification ? ["## Is the growth justified?\n" + s.justification] : []),
    "## Candidates",
    table(["Candidate", "Expected saving", "Risk", "Decision"], s.candidates.map((c) => [c.name, c.saving, c.risk, c.decision])),
  ];
  if (s.after) {
    const a = s.after;
    parts.push(
      `## After\n${a.runs} successful CI runs on this branch with the change, against the ${a.beforeRuns} runs before.`,
      table(["", "Before", "After", "Change"], [
        ["`npm test` step, median", sec(a.testStepMedian.before), sec(a.testStepMedian.after), delta(a.testStepMedian.before, a.testStepMedian.after)],
        ["Run time, median", sec(a.runMedian.before), sec(a.runMedian.after), delta(a.runMedian.before, a.runMedian.after)],
        ["Tests passed", a.tests.before, a.tests.after, `${a.tests.after - a.tests.before}`],
      ]),
    );
  }
  return `${parts.join("\n\n")}\n`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const here = dirname(fileURLToPath(import.meta.url));
  const snapshot = JSON.parse(readFileSync(join(here, "snapshot.json"), "utf8"));
  writeFileSync(join(here, "..", "ci-time.md"), render(snapshot));
}
