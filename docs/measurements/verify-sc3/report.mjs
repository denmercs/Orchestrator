// Verify SC-3 report: pure split, metrics, Fisher test and render over a committed snapshot. CLI renders snapshot.json → ../verify-sc3.md.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const time = (iso) => Date.parse(iso ?? "");

// Before = merged from the CI workflow's first commit up to and including the Verify PR; after = merged after it, up to the cutoff.
// afterVerified is the after side where Verify actually ran (the plugin was reloaded some hours after the Verify PR merged).
export function splitStories(stories, { ciStart, verifyAt, cutoff }) {
  const inWindow = stories.filter((s) => time(s.mergedAt) >= time(ciStart) && time(s.mergedAt) <= time(cutoff));
  const before = inWindow.filter((s) => time(s.mergedAt) <= time(verifyAt));
  const after = inWindow.filter((s) => time(s.mergedAt) > time(verifyAt));
  return { before, after, afterVerified: after.filter((s) => s.verifyRan) };
}

const mean = (xs) => (xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length);
const share = (n, d) => (d === 0 ? null : n / d);

// Fix CI rounds for one story: the loop starts Fix CI on a failed CI run or on a failed Verify of the PR head, and a human
// can fix a failed run too, so take the largest of the three signals (failed CI runs, `Fix CI started` lines, `fix_attempts`).
export const fixRounds = (s) => Math.max(s.failedCi ?? 0, s.fixCiStarted ?? 0, s.fixAttempts ?? 0);

// side: stories with the three fix signals and reviewRounds (null when unknown).
// First-pass green = review_rounds <= 1 and no Fix CI round; stories with no review_rounds are left out of that rate.
export function summarize(side) {
  const known = side.filter((s) => s.reviewRounds != null);
  const green = known.filter((s) => s.reviewRounds <= 1 && fixRounds(s) === 0).length;
  const withFixRounds = side.filter((s) => fixRounds(s) > 0).length;
  return {
    stories: side.length,
    meanFixRounds: mean(side.map(fixRounds)),
    withFixRounds,
    shareWithFixRounds: share(withFixRounds, side.length),
    firstPassKnown: known.length,
    firstPassGreen: green,
    firstPassUnknown: side.length - known.length,
    shareFirstPassGreen: share(green, known.length),
  };
}

const logFact = (n) => { let t = 0; for (let i = 2; i <= n; i++) t += Math.log(i); return t; };

// Two-sided Fisher exact test on [[a, b], [c, d]]: the summed probability of every table with the same margins that is no likelier than the observed one.
export function fisherTwoSided(a, b, c, d) {
  const n = a + b + c + d;
  if (n === 0) return 1;
  const r1 = a + b, c1 = a + c;
  const logP = (x) => logFact(r1) + logFact(c + d) + logFact(c1) + logFact(b + d) - logFact(n) - logFact(x) - logFact(r1 - x) - logFact(c1 - x) - logFact(n - r1 - c1 + x);
  const observed = logP(a);
  let p = 0;
  for (let x = Math.max(0, r1 + c1 - n); x <= Math.min(r1, c1); x++) if (logP(x) <= observed + 1e-9) p += Math.exp(logP(x));
  return Math.min(1, p);
}

export const MIN_PER_SIDE = 12;
export const ALPHA = 0.05;

// Fisher test on the share of stories with at least one Fix CI round, before vs after.
export function verdict(before, after) {
  const b = summarize(before), a = summarize(after);
  const p = fisherTwoSided(b.withFixRounds, b.stories - b.withFixRounds, a.withFixRounds, a.stories - a.withFixRounds);
  const pText = p < 0.001 ? "p<0.001" : `p=${p.toFixed(3)}`;
  if (b.stories < MIN_PER_SIDE || a.stories < MIN_PER_SIDE) return { p, text: `Too small to say: need at least ${MIN_PER_SIDE} stories per side, have ${b.stories} before and ${a.stories} after (${pText}).` };
  if (p >= ALPHA) return { p, text: `Too small to say: the difference is not significant (${pText}, bar p<${ALPHA}).` };
  const dropped = a.shareWithFixRounds < b.shareWithFixRounds;
  return { p, text: dropped ? `Verify measurably cut Fix CI rounds (${pText}).` : `Fix CI rounds rose after Verify, the opposite of a cut (${pText}).` };
}

export const HAND_WRITTEN = "<!-- hand-written -->";
const pct = (x) => (x == null ? "—" : `${Math.round(100 * x)}%`);
const num = (x) => (x == null ? "—" : (Math.round(x * 100) / 100).toFixed(2));

export function render(snapshot) {
  const { ciStart, verifyAt, cutoff, stories } = snapshot;
  const { before, after, afterVerified } = splitStories(stories, { ciStart, verifyAt, cutoff });
  const rows = [["Before Verify", before], ["After Verify", after], ["After, Verify ran", afterVerified]];
  const sums = rows.map(([, side]) => summarize(side));
  const sum = (side, key) => side.reduce((t, s) => t + (s[key] ?? 0), 0);
  const v = verdict(before, after);
  const vSensitivity = verdict(before, afterVerified);
  const verifyFailedStories = after.filter((s) => s.verifyFailed > 0).length;
  const table = (head, cells) => [`| Side | ${head.join(" | ")} |`, `| --- | ${head.map(() => "---:").join(" | ")} |`, ...rows.map(([name], i) => `| ${name} | ${cells(i).join(" | ")} |`)];
  return [
    "# Verify and Fix CI rounds (SC-3, SC-7)",
    "",
    "Generated by `docs/measurements/verify-sc3/report.mjs` from `snapshot.json`. Do not edit above the marker at the bottom.",
    "",
    "## Date split",
    "",
    `- Window opens: ${ciStart} (the \`CI\` workflow was added; before it there was no CI and so no Fix CI).`,
    `- Verify lands: ${verifyAt} (Verify PR #403 merged; that story counts as before).`,
    `- Window closes: ${cutoff} (fixed cutoff written into the snapshot).`,
    `- Sensitivity split: after-stories where Verify actually ran, because the plugin was reloaded some hours after #403 merged.`,
    "",
    "## Results",
    "",
    ...table(["Stories", "Mean Fix CI rounds per story", "Stories with ≥1 Fix CI round", "First-pass green"], (i) => [
      sums[i].stories, num(sums[i].meanFixRounds), `${sums[i].withFixRounds} (${pct(sums[i].shareWithFixRounds)})`,
      `${sums[i].firstPassGreen} of ${sums[i].firstPassKnown} (${pct(sums[i].shareFirstPassGreen)}), ${sums[i].firstPassUnknown} unknown`,
    ]),
    "",
    "The three signals behind a Fix CI round, summed per side (a story counts the largest of its three):",
    "",
    ...table(["Failed `CI` runs", "`fix_attempts` total", "`Fix CI started` log lines"], (i) => [sum(rows[i][1], "failedCi"), sum(rows[i][1], "fixAttempts"), sum(rows[i][1], "fixCiStarted")]),
    "",
    "## Where failures moved",
    "",
    `Verify runs on the PR head after the PR opens, can fail it before merge, and can start Fix CI itself, so a Fix CI round no longer needs a failed \`CI\` run. After Verify, ${verifyFailedStories} of ${after.length} stories had a \`Verify failed on\` line (${sum(after, "verifyFailed")} in total).`,
    "",
    "## Holdout",
    "",
    "There is no holdout: Verify was never switched off for a share of stories (the agent-memory holdout is Phase 4, not built). This compares before with after only, so it cannot rule out other causes.",
    "",
    "Confounders: a second Review step, Phase 3 recovery work, and a different mix of stories before and after.",
    "",
    "## Test",
    "",
    `Two-sided Fisher exact test on the share of stories with ≥1 Fix CI round, before vs after: ${v.text}`,
    "",
    `Sensitivity (before vs after-with-Verify-ran): ${vSensitivity.text}`,
    "",
    "## How each number was computed",
    "",
    "- Stories: merged stories in `.harness/initiatives/*/phases/*/stories/*.md`, keyed by initiative and id, dated by PR `mergedAt`.",
    "- Fix CI rounds per story: the largest of the story's failed `CI` runs, `Fix CI started` log lines and `fix_attempts`. The loop starts Fix CI on a failed CI run or on a failed Verify of the PR head, so failed runs alone undercount after Verify.",
    "- Failed CI runs: runs of the `CI` workflow with conclusion `failure` on the PR's head branch, created between the PR's `createdAt` and `mergedAt` (`gh run list --workflow CI`). Cancelled and skipped runs, and GitGuardian, do not count.",
    "- First-pass green: `review_rounds` ≤ 1 and no Fix CI round. A story with no `review_rounds` is left out of this rate and shown as unknown.",
    "- `fix_attempts` and `Fix CI started` are two of the three signals: the first is the story file's count, the second counts lines in `activity.jsonl` (kept only from 2026-12-11).",
    "- `Verify failed on` lines come from `activity.jsonl`; Verify ran when the story has `merged_verified` or a verify record.",
    `- Verdict bar: at least ${MIN_PER_SIDE} stories per side and p < ${ALPHA}, else too small to say.`,
    "- Reproduce: `node docs/measurements/verify-sc3/collect.mjs` (owner's machine, needs `gh`) then `node docs/measurements/verify-sc3/report.mjs`.",
    "",
  ].join("\n");
}

// The generated report is rewritten each run; everything from the marker down is kept as is.
export function withHandWritten(generated, existing) {
  const at = existing?.indexOf(HAND_WRITTEN) ?? -1;
  return at < 0 ? `${generated}${HAND_WRITTEN}\n` : `${generated}${existing.slice(at)}`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const here = dirname(fileURLToPath(import.meta.url));
  const out = join(here, "..", "verify-sc3.md");
  const snapshot = JSON.parse(readFileSync(join(here, "snapshot.json"), "utf8"));
  writeFileSync(out, withHandWritten(render(snapshot), existsSync(out) ? readFileSync(out, "utf8") : undefined));
}
