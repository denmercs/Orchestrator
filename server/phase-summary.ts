import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { storyShape, type Shape } from "../shared/story-shape";
import { basename, join } from "node:path";
import { recordDecisionIn } from "./decision-log";
import { attentionFor, type AttentionItem } from "../shared/attention";
import { activityFile, readActivity } from "./activity-log";
import { attentionStory } from "./attention-sources";
import { TELEMETRY_FILE, readTelemetry, storyCost } from "./context-telemetry";
import { readCoverageSnapshot } from "./coverage-snapshot";
import { readStoryFiles } from "./harness-layout";
import { isMerged, phaseAccepted, phaseDirs, phaseMeta, type Initiative, type StoryFile } from "./initiative-loop/common";
import { phaseLabel } from "../shared/orchestration";
import { SC6_LINE, loopOverhead, overLine, overheadShares, type OverheadShares } from "./loop-overhead";
import { SC7_BASELINE } from "./net-lines";
import { gh as defaultGh } from "./pr-checks";
import { storyRecordDir } from "./story-record";
import { readVerifyRuns } from "./verify-store";

// A phase's Summary: built from files already on disk, no agent. `renderPhaseSummary` is the pure part (inputs → markdown).

export type SummaryStory = { id: string; title: string; shape?: Shape; pr?: { number: number; url?: string } };
export type GapRow = { id: string; name: string; status: string };
/** Gap rows one PR changed, or why they could not be read. */
export type StoryGapRows = { rows: GapRow[]; story: string; pr: number };
export type SpendSummary = { spent: number; cap: number; stories: number; noCost: string[]; noCap: string[] };
/** Net source lines per merged story (null: none recorded) and the net of every merged story up to and including this phase. */
export type NetSummary = { stories: { id: string; net: number | null; factory?: true }[]; running: number };
export type PhaseSummaryInput = {
  /** Date text, e.g. "2026-12-14". */
  written: string;
  stories: SummaryStory[];
  gapRows: StoryGapRows[];
  /** Set when `gh` could not be read: the gap register part says so instead of "none changed". */
  gapsUnavailable?: boolean;
  spend: SpendSummary;
  net: NetSummary;
  /** Loop-caused share of the phase's spend and wall time (null: nothing recorded). */
  overhead: OverheadShares;
  attention: AttentionItem[];
};

const money = (n: number) => `$${n.toFixed(2)}`;
const signed = (n: number) => (n < 0 ? `-${(-n).toLocaleString("en-US")}` : `+${n.toLocaleString("en-US")}`);
const list = (ids: string[]) => ids.join(", ");

export function summaryShipped(stories: SummaryStory[]): string[] {
  if (stories.length === 0) return ["- No merged stories."];
  return stories.map((s) => {
    const pr = s.pr ? (s.pr.url ? `[PR #${s.pr.number}](${s.pr.url})` : `PR #${s.pr.number}`) : "no PR recorded";
    return `- ${s.id} — ${s.title}${s.shape ? ` (${s.shape})` : ""}: ${pr}`;
  });
}

export function summaryGaps(input: Pick<PhaseSummaryInput, "gapRows" | "gapsUnavailable">): string[] {
  const lines = input.gapRows.flatMap((g) => g.rows.map((r) => `- ${r.id} ${r.name}: ${r.status} (${g.story}, PR #${g.pr})`));
  if (lines.length > 0) return lines;
  return [input.gapsUnavailable ? "Gap register changes unavailable: the PR diffs could not be read." : "No gap register rows changed."];
}

export function summarySpend(spend: SpendSummary): string {
  const capped = spend.stories - spend.noCap.length;
  const parts = [`${money(spend.spent)} of ${money(spend.cap)} across ${capped} ${capped === 1 ? "story's cap" : "stories' caps"}.`];
  if (spend.noCost.length > 0) parts.push(`No cost recorded for ${list(spend.noCost)}.`);
  if (spend.noCap.length > 0) parts.push(`No cap set for ${list(spend.noCap)}.`);
  return parts.join(" ");
}

export function summaryNetLines(net: NetSummary): string[] {
  const total = net.stories.reduce((n, s) => n + (s.net ?? 0), 0);
  return [
    ...net.stories.map((s) => `- ${s.id}: ${s.net === null ? "not recorded" : signed(s.net)}${s.factory ? " (factory)" : ""}`),
    `Phase total: ${signed(total)}.`,
    `Running total: ${(SC7_BASELINE + net.running).toLocaleString("en-US")} lines (${SC7_BASELINE.toLocaleString("en-US")} baseline ${signed(net.running).replace(/^([+-])/, "$1 ")} from this initiative's stories).`,
  ];
}

const percent = (share: number) => `${Math.round(share * 100)}%`;
const share = (value: number | null) => (value === null ? "not recorded" : percent(value));

export function summaryOverhead(overhead: OverheadShares): string {
  return `Spend ${share(overhead.spend)}, wall time ${share(overhead.wall)} (SC-6 line ${percent(SC6_LINE)}).`;
}

export function summaryAttention(input: Pick<PhaseSummaryInput, "attention" | "overhead">): string[] {
  const lines = input.attention.map((i) => `- ${i.story.id} — ${i.reason}`);
  if (overLine(input.overhead)) lines.push(`- Loop overhead ${percent(Math.max(input.overhead.spend ?? 0, input.overhead.wall ?? 0))} is over the SC-6 line (${percent(SC6_LINE)})`);
  return lines.length === 0 ? ["Nothing needs a look."] : lines;
}

/** The phase's `## Summary` section: a heading, a written line, then Shipped, Gap register, Spend, Net lines, Loop overhead, Attention. */
export function renderPhaseSummary(input: PhaseSummaryInput): string {
  return [
    "## Summary",
    "",
    `Written ${input.written} from the story records and telemetry.`,
    "",
    "### Shipped",
    ...summaryShipped(input.stories),
    "",
    "### Gap register",
    ...summaryGaps(input),
    "",
    "### Spend",
    summarySpend(input.spend),
    "",
    "### Net lines",
    ...summaryNetLines(input.net),
    "",
    "### Loop overhead",
    summaryOverhead(input.overhead),
    "",
    "### Attention",
    ...summaryAttention(input),
    "",
  ].join("\n");
}

const GAP_FILE = "docs/agent-loop-gaps.md";

/** The gap register rows a PR diff added: id (cell 1), capability name (cell 3), status (cell 4). Other files and removed lines are ignored. */
export function gapRowsChanged(diff: string): GapRow[] {
  const rows: GapRow[] = [];
  let inGapFile = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) inGapFile = line.endsWith(` b/${GAP_FILE}`);
    if (!inGapFile || !line.startsWith("+") || line.startsWith("+++")) continue;
    const cells = line.slice(1).split("|").slice(1, -1).map((c) => c.trim());
    const [id, , name, status] = cells;
    if (!id || !name || !status || id === "ID" || /^-+$/.test(id)) continue;
    rows.push({ id, name, status });
  }
  return rows;
}

export type SummaryDeps = {
  home?: string;
  telemetryFile?: string;
  now?: Date;
  gh?: (args: string[], cwd: string) => Promise<string>;
};

// The PR a story merged as: its record.json `ci` link, else the frontmatter `pr`. A pruned or unlinked record falls back.
function prOf(init: Initiative, id: string, meta: Record<string, string>, home?: string): SummaryStory["pr"] {
  try {
    const file = join(storyRecordDir(init.root, init.slug, id, home), "record.json");
    const ci = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { ci?: { pr?: unknown; url?: unknown } }).ci : undefined;
    if (ci && typeof ci.pr === "number") return { number: ci.pr, url: typeof ci.url === "string" ? ci.url : undefined };
  } catch {
    // An unreadable record is the same as a missing one.
  }
  const number = Number(meta.pr);
  return meta.pr && Number.isFinite(number) ? { number } : undefined;
}

export const recordedNet = (s: StoryFile) => (/^-?\d+$/.test(String(s.meta.net_lines ?? "")) ? Number(s.meta.net_lines) : null);

/** The merged stories' recorded net lines, and the running net over every merged story of this phase and the ones before it. */
function netOf(init: Initiative, phaseDir: string, merged: StoryFile[]): NetSummary {
  const dirs = phaseDirs(init);
  const at = dirs.indexOf(phaseDir);
  const upTo = at < 0 ? [phaseDir] : dirs.slice(0, at + 1);
  const running = upTo.reduce((sum, dir) => sum + readStoryFiles(dir).filter(isMerged).reduce((n, s) => n + (recordedNet(s) ?? 0), 0), 0);
  return { stories: merged.map((s) => ({ id: s.id, net: recordedNet(s), ...(s.meta.net_from === "factory" ? { factory: true as const } : {}) })), running };
}

/** Everything a phase's Summary says, read from files already on disk and `gh`; nothing here starts an agent. */
export async function gatherPhaseSummary(init: Initiative, phaseDir: string, deps: SummaryDeps = {}): Promise<PhaseSummaryInput> {
  const gh = deps.gh ?? defaultGh;
  const all = readStoryFiles(phaseDir);
  const merged = all.filter(isMerged);
  const stories = merged.map((s) => ({ id: s.id, title: s.meta.title || s.id, shape: storyShape(s.meta), pr: prOf(init, s.id, s.meta, deps.home) }));

  let gapsUnavailable = false;
  const gapRows: StoryGapRows[] = [];
  // The diffs are independent, so they run together; the order of `stories` is kept.
  const diffs = await Promise.all(
    stories.map(async (story) => {
      if (!story.pr) return null;
      try {
        return { story: story.id, pr: story.pr.number, rows: gapRowsChanged(await gh(["pr", "diff", String(story.pr.number)], init.root)) };
      } catch {
        gapsUnavailable = true;
        return null;
      }
    }),
  );
  for (const d of diffs) if (d && d.rows.length > 0) gapRows.push(d);

  const telemetry = await readTelemetry(deps.telemetryFile ?? TELEMETRY_FILE).catch(() => []);
  const spend: SpendSummary = { spent: 0, cap: 0, stories: merged.length, noCost: [], noCap: [] };
  for (const s of merged) {
    const cost = storyCost(telemetry, { initiative: init.slug, story: s.id, phase: basename(phaseDir) });
    if (cost === null) spend.noCost.push(s.id);
    else spend.spent += cost;
    const cap = Number(s.meta.cost_cap_usd);
    if (!s.meta.cost_cap_usd || !Number.isFinite(cap)) spend.noCap.push(s.id);
    else spend.cap += cap;
  }

  // All time, over every story of the phase (a blocked one wastes attempts too).
  const ids = new Set(all.map((s) => s.id));
  const overhead = overheadShares(loopOverhead(telemetry, (r) => r.initiative === init.slug && !!r.story && ids.has(r.story)));

  const activity = readActivity([activityFile(init.dir)]);
  const attention = attentionFor(
    all.map((s) => attentionStory(init.root, init.slug, s.id, s.meta, activity.filter((e) => e.story === s.id), readVerifyRuns(init.dir, s.id)[0], readCoverageSnapshot(init.dir, s.id))),
    0,
  );
  const written = (deps.now ?? new Date()).toISOString().slice(0, 10);
  return { written, stories, gapRows, gapsUnavailable, spend, net: netOf(init, phaseDir, merged), overhead, attention };
}

const SUMMARY_SECTION = /^##[ \t]+Summary[ \t]*\r?\n[\s\S]*?(?=^##[ \t]|(?![\s\S]))/m;

/** `text` with its `## Summary` section replaced by `section` (in place), or appended when there is none. Never two. */
export function replaceSummary(text: string, section: string): string {
  const body = section.trimEnd();
  if (SUMMARY_SECTION.test(text)) return `${text.replace(SUMMARY_SECTION, () => `${body}\n\n`).trimEnd()}\n`;
  return `${text.trimEnd()}\n\n${body}\n`;
}

export type WriteDeps = SummaryDeps & { gather?: typeof gatherPhaseSummary };

/** Writes the phase's `## Summary` into phase.md and returns what it said, or null on failure. */
async function writeSummary(init: Initiative, phaseDir: string, deps: WriteDeps): Promise<PhaseSummaryInput | null> {
  try {
    const input = await (deps.gather ?? gatherPhaseSummary)(init, phaseDir, deps);
    const file = join(phaseDir, "phase.md");
    writeFileSync(file, replaceSummary(readFileSync(file, "utf8"), renderPhaseSummary(input)), "utf8");
    return input;
  } catch (error) {
    recordDecisionIn(init.dir, null, {
      kind: "acceptance",
      text: `Could not write the phase summary for ${basename(phaseDir)}`,
      by: "loop",
      why: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** Writes the phase's `## Summary` into phase.md. Never throws: a failure is one `acceptance` decision line and the verdict stands. */
export async function writePhaseSummary(init: Initiative, phaseDir: string, deps: WriteDeps = {}): Promise<boolean> {
  return (await writeSummary(init, phaseDir, deps)) !== null;
}

/** The initiative's `## Summary`: a totals line, then each phase's parts under a level-3 heading with bold labels. */
export function renderInitiativeSummary(phases: { label: string; title: string; input: PhaseSummaryInput }[], written: string): string {
  const stories = phases.reduce((n, p) => n + p.input.stories.length, 0);
  const spent = phases.reduce((n, p) => n + p.input.spend.spent, 0);
  const cap = phases.reduce((n, p) => n + p.input.spend.cap, 0);
  const lines = ["## Summary", "", `Written ${written} from the story records and telemetry.`, "", `${phases.length} phases, ${stories} stories shipped, ${money(spent)} of ${money(cap)} in caps.`, ""];
  for (const { label, title, input } of phases) {
    lines.push(`### ${label}${title ? ` — ${title}` : ""}`, "", "**Shipped**", ...summaryShipped(input.stories), "", "**Gap register**", ...summaryGaps(input), "", "**Spend**", summarySpend(input.spend), "", "**Net lines**", ...summaryNetLines(input.net), "", "**Loop overhead**", summaryOverhead(input.overhead), "", "**Attention**", ...summaryAttention(input), "");
  }
  return lines.join("\n");
}

/** After a pass: the phase's Summary, and the initiative's too when every phase is accepted. Never throws. */
export async function summarizeAfterPass(init: Initiative, phaseDir: string, deps: WriteDeps = {}): Promise<void> {
  const own = await writeSummary(init, phaseDir, deps);
  try {
    const dirs = phaseDirs(init);
    if (dirs.length === 0 || !dirs.every((d) => phaseAccepted(d))) return;
    const gather = deps.gather ?? gatherPhaseSummary;
    const phases = [];
    for (const dir of dirs) {
      const meta = phaseMeta(dir);
      phases.push({ label: phaseLabel(meta.phase ?? basename(dir).split("-")[0]), title: meta.title ?? "", input: dir === phaseDir && own ? own : await gather(init, dir, deps) });
    }
    const file = join(init.dir, "initiative.md");
    const written = (deps.now ?? new Date()).toISOString().slice(0, 10);
    writeFileSync(file, replaceSummary(readFileSync(file, "utf8"), renderInitiativeSummary(phases, written)), "utf8");
  } catch (error) {
    recordDecisionIn(init.dir, null, {
      kind: "acceptance",
      text: "Could not write the initiative summary",
      by: "loop",
      why: error instanceof Error ? error.message : String(error),
    });
  }
}
