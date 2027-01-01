import { appendFile, mkdir, readFile, rename, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { BlockCause } from "../shared/block-cause";
import type { ContextSummary } from "../shared/context";
import type { ToolTime } from "../shared/claude-transcript";
import type { Explore } from "../shared/exploration";
import { loopOverhead, overheadShares } from "./loop-overhead";

// Context telemetry (see CONTEXT.md, "Telemetry row"): one JSON line per event, read back as
// totals for the dashboard card. `provider` is recorded for analysis only and never branched on.

export const TELEMETRY_FILE = join(homedir(), ".orchestrator", "context-telemetry.jsonl");

// Past this size the file moves to `<name>.1.jsonl` (replacing any older copy) and a new one starts.
export const TELEMETRY_MAX_BYTES = 5 * 1024 * 1024;

function rotatedFile(file: string): string {
  return file.endsWith(".jsonl") ? `${file.slice(0, -".jsonl".length)}.1.jsonl` : `${file}.1`;
}

async function sizeOf(file: string): Promise<number> {
  try {
    return (await stat(file)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
}

export type TelemetryEvent =
  | "turn"
  // A canceled or failed turn end, from S24 on; `turn` is completed turns only.
  | "turn.stopped"
  | "warning"
  | "compact.native"
  | "compact.fresh"
  | "compact.inferred"
  | "ignore"
  | "remind"
  | "skip-auto"
  // A loop step ended (done, blocked, failed or canceled), from A4 on.
  | "step.end"
  // A Verify run whose lint failed, from the lint-in-Verify story on; `lintFiles` is how many changed files it checked.
  | "verify.lint"
  // One opt-in OpenTelemetry export attempt (`ORCHESTRATOR_OTEL_ENDPOINT` set), from OG-S5 on.
  | "otel.export";

export type TelemetryRow = {
  at: string;
  agentId: string;
  provider: string;
  step: string | null;
  used: number | null;
  max: number | null;
  event: TelemetryEvent;
  // On `warning` rows.
  level?: "amber" | "red";
  // On `compact.*` rows: the context before the compact.
  preTokens?: number;
  // Absent on rows written before S6. `model` is null when the agent runs its provider's default.
  model?: string | null;
  // From the `loop-cycle`, `loop-story` and `loop-initiative` labels, which the loop and factory slices set; null otherwise.
  cycle?: number | null;
  story?: string | null;
  // Absent on rows written before S18. Story ids repeat across initiatives, so this tells them apart.
  initiative?: string | null;
  // On `step.end` rows the loop ended with a known cause (a block, or recover's relaunch); absent otherwise.
  cause?: BlockCause;
  // Absent on rows written before the phase key. Story ids repeat across phases, so this tells them apart.
  phase?: string | null;
  // The session's running total cost at this row (do not sum, use `turnCostUsd`); absent before S10, null when
  // the provider reports none.
  costUsd?: number | null;
  // On `turn` rows of a loop step, from S1 on: what the step read before its first code edit, summed
  // over the agent's turns so far. null when the watch lost the count (daemon restart mid-step).
  explore?: Explore | null;
  // On `compact.*` rows the watch started on its own at the red threshold; absent for a pill
  // Compact and for Claude's own compactions.
  trigger?: "auto";
  // On rows of the second Review agent (label `loop-second`); its step stays `review`.
  second?: true;
  // On `compact.fresh` rows where Compact was asked for but the session has no `/compact`, so it
  // started fresh instead.
  fallback?: "fresh";
  // On `turn` and `turn.stopped` rows: Paseo's id for the turn (null when the provider gives none), so duplicates
  // can be found.
  turnId?: string | null;
  // On `turn` and `turn.stopped` rows: this turn's cost, `costUsd` minus the session's `costUsd` at its previous
  // turn end. null when the cost is unknown or the watch first saw the session mid-way. Sum this, never `costUsd`.
  turnCostUsd?: number | null;
  // Which factory mission and role the session works for: its `factory-mission` / `seat` labels, else the factory's
  // own list of manager agents (`factory-agents.json`). null when it is not a factory session.
  mission?: string | null;
  role?: string | null;
  // The session's cumulative token counts as the provider reports them, so a provider that reports no cost (Cursor)
  // can still be priced later. null when the provider reports none.
  tokens?: { input: number | null; cached: number | null; output: number | null } | null;
  // On `step.end` rows: when the step started (the story's `step_started_at`), how long it ran, how it ended, and the
  // reasons it ended badly (empty on done). Absent on older rows; readers treat a missing field as unknown, never zero.
  startedAt?: string;
  durationMs?: number;
  outcome?: "done" | "blocked" | "failed" | "canceled";
  errors?: string[];
  // On `turn` and `turn.stopped` rows: the turn's tool calls and how many of them failed.
  toolCalls?: number;
  toolErrors?: number;
  // On `turn` and `turn.stopped` rows of a Claude or Gemini seat: each paired tool call's name and milliseconds, read
  // from the seat's transcript, with the call's start (`at`, epoch ms) and `error: true` when it failed (both absent on
  // rows written before OG-S5). Absent (never empty) when nothing was read; other providers see `toolMsUnavailable`.
  toolMs?: ToolTime[];
  // On `turn` and `turn.stopped` rows of a non-Claude loop-story seat whose tool times could not be read (no reader for
  // the provider, or its transcript records no call timing): the provider name. Never set alongside `toolMs`.
  toolMsUnavailable?: string;
  // On `turn` and `turn.stopped` rows of a loop step that got a memory brief (label `loop-brief`): how many lines it had.
  brief?: number;
  // On `verify.lint` rows: how many changed files the failed lint run checked.
  lintFiles?: number;
  // On `otel.export` rows: how many spans were sent, whether the collector took them (false on a network error, a
  // non-2xx answer or the timeout), and how many tool spans went over the per-export cap (absent when none).
  spans?: number;
  ok?: boolean;
  dropped?: number;
};

// The factory's own agents that carry no seat labels (its managers), by agent id. The factory tick writes it; the
// context watch reads it to attribute those sessions' turns.
export const FACTORY_AGENTS_FILE = join(homedir(), ".orchestrator", "factory-agents.json");
export type FactoryAgentRole = { role: string; mission: string | null };

// Appends go through one chain so concurrent turn ends never interleave a line.
let writes: Promise<void> = Promise.resolve();

export function recordTelemetry(
  row: TelemetryRow,
  file: string = TELEMETRY_FILE,
  maxBytes: number = TELEMETRY_MAX_BYTES,
): Promise<void> {
  const write = writes.then(async () => {
    const line = `${JSON.stringify(row)}\n`;
    await mkdir(dirname(file), { recursive: true });
    const size = await sizeOf(file);
    if (size > 0 && size + Buffer.byteLength(line) > maxBytes) await rename(file, rotatedFile(file));
    await appendFile(file, line, "utf8");
  });
  writes = write.catch(() => undefined);
  return write;
}

async function readRows(file: string): Promise<TelemetryRow[]> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const rows: TelemetryRow[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line) as TelemetryRow);
    } catch {
      // A torn or hand-edited line is skipped, not fatal.
    }
  }
  return rows;
}

// Every row, oldest first: the rotated file, then the current one.
export async function readTelemetry(file: string = TELEMETRY_FILE): Promise<TelemetryRow[]> {
  return [...(await readRows(rotatedFile(file))), ...(await readRows(file))];
}

export type StoryKey = {
  initiative: string;
  story: string;
  agentId: string;
  step: string | null;
  cycle?: number | null;
};

export type StoryHistory = {
  // 1 + the `compact.fresh` rows for this step (and cycle, when given) since the story last
  // ran a different step, so a second round of a step starts again at 1.
  session: number;
  // The agent's `compact.native` + `compact.inferred` rows.
  compactions: number;
  // The agent's turn `used` values after its last `compact.*` row, oldest first.
  turns: number[];
};

// Rows written before S18 have no initiative and never match a story.
export function storyHistory(rows: TelemetryRow[], key: StoryKey): StoryHistory {
  const story = rows.filter((row) => row.initiative === key.initiative && row.story === key.story);
  let lastOtherStep = -1;
  story.forEach((row, i) => {
    if (row.step != null && row.step !== key.step) lastOtherStep = i;
  });
  const fresh = story
    .slice(lastOtherStep + 1)
    .filter((row) => row.event === "compact.fresh" && row.step === key.step && (key.cycle == null || row.cycle === key.cycle));

  const agent = rows.filter((row) => row.agentId === key.agentId);
  let compactions = 0;
  let turns: number[] = [];
  for (const row of agent) {
    if (row.event.startsWith("compact.")) {
      if (row.event !== "compact.fresh") compactions += 1;
      turns = [];
    } else if (row.event === "turn" && row.used != null) {
      turns.push(row.used);
    }
  }
  return { session: fresh.length + 1, compactions, turns };
}

// Whether a telemetry row belongs to the story the key names (the one rule storyCost and the repo targets share).
export function rowMatchesStory(row: TelemetryRow, key: { initiative: string; story: string; phase?: string }): boolean {
  if (row.initiative !== key.initiative || row.story !== key.story) return false;
  // A row with no phase (written before the phase key) counts for every phase.
  return key.phase === undefined || typeof row.phase !== "string" || row.phase === key.phase;
}

// Σ over the story's agents of each one's last `costUsd` (costs are cumulative per session);
// null when none of its rows has a cost. Rows written before S18 have no initiative and never match.
// `live` replaces that agent's last cost (and counts it when the agent has no rows yet).
export function storyCost(
  rows: TelemetryRow[],
  key: { initiative: string; story: string; phase?: string },
  live?: { agentId: string; costUsd: number },
): number | null {
  const last = new Map<string, number>();
  for (const row of rows) {
    if (!rowMatchesStory(row, key) || typeof row.costUsd !== "number") continue;
    last.set(row.agentId, row.costUsd);
  }
  if (live) last.set(live.agentId, live.costUsd);
  if (last.size === 0) return null;
  let total = 0;
  for (const cost of last.values()) total += cost;
  return total;
}

function startOfLocalDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

// Σ over agents of (last cost at or after `start` − last cost before it, 0 when none), clamped at 0
// per agent. `rows` holds only rows with a cost; costs are cumulative per session.
function spendSince(byAgent: Map<string, { at: string; costUsd: number }[]>, start: string): number {
  let total = 0;
  for (const costs of byAgent.values()) {
    let baseline = 0;
    let last: number | null = null;
    for (const cost of costs) {
      if (cost.at < start) baseline = cost.costUsd;
      else last = cost.costUsd;
    }
    if (last !== null) total += Math.max(0, last - baseline);
  }
  return total;
}

// Totals over rows with `at >= since` (every row when since is null), read from the rotated
// file and the current one so totals survive a rotation. A session counts as over threshold
// when it has a `warning` row. `byStep` covers only `turn` rows with a step, `byStory` only those with a story.
// Spend ignores `since`: it reads every row with a cost, from `today` (ISO start of today; the
// server's local midnight when absent) and from the start of the day six days earlier.
export async function summariseTelemetry(
  since: string | null,
  file: string = TELEMETRY_FILE,
  today?: string,
): Promise<ContextSummary> {
  const allRows = await readTelemetry(file);
  const rows = allRows.filter((row) => since === null || row.at >= since);
  const summary: ContextSummary = {
    turns: 0,
    sessions: 0,
    sessionsOverThreshold: 0,
    warnings: 0,
    compactions: { native: 0, fresh: 0, inferred: 0, auto: 0 },
    ignored: 0,
    reminded: 0,
    tokensAvoided: 0,
    byStep: {},
    byStory: {},
    spendToday: 0,
    spendWeek: 0,
    overhead: { spend: null, wall: null },
  };
  const sessions = new Set<string>();
  const overThreshold = new Set<string>();
  const stepModels = new Map<string, Set<string>>();
  const storyModels = new Map<string, Set<string>>();
  // Per step, each agent's last `explore` (null when its count was lost).
  const stepExplore = new Map<string, Map<string, Explore | null>>();
  for (const row of rows) {
    sessions.add(row.agentId);
    switch (row.event) {
      case "turn":
        summary.turns += 1;
        if (row.step != null) {
          summary.byStep[row.step] ??= { turns: 0, tokens: 0, models: [] };
          const step = summary.byStep[row.step];
          step.turns += 1;
          step.tokens += row.used ?? 0;
          const models = stepModels.get(row.step) ?? new Set<string>();
          models.add(row.model ?? "unknown");
          stepModels.set(row.step, models);
          if (row.explore !== undefined) {
            const agents = stepExplore.get(row.step) ?? new Map<string, Explore | null>();
            agents.set(row.agentId, row.explore);
            stepExplore.set(row.step, agents);
          }
        }
        if (row.story != null) {
          const key = `${row.initiative ?? "unknown"}/${row.story}`;
          summary.byStory[key] ??= { turns: 0, tokens: 0, models: [] };
          const story = summary.byStory[key];
          story.turns += 1;
          story.tokens += row.used ?? 0;
          const models = storyModels.get(key) ?? new Set<string>();
          models.add(row.model ?? "unknown");
          storyModels.set(key, models);
        }
        break;
      case "warning":
        summary.warnings += 1;
        overThreshold.add(row.agentId);
        break;
      case "ignore":
        summary.ignored += 1;
        break;
      case "remind":
        summary.reminded += 1;
        break;
      case "compact.native":
      case "compact.fresh":
      case "compact.inferred":
        summary.compactions[row.event.slice("compact.".length) as "native" | "fresh" | "inferred"] += 1;
        if (row.trigger === "auto") summary.compactions.auto += 1;
        if (row.preTokens != null && row.used != null) {
          summary.tokensAvoided += Math.max(0, row.preTokens - row.used);
        }
        break;
    }
  }
  summary.sessions = sessions.size;
  summary.sessionsOverThreshold = overThreshold.size;
  for (const [step, models] of stepModels) summary.byStep[step].models = [...models].sort();
  for (const [step, agents] of stepExplore) {
    const total = { agents: 0, reads: 0, searches: 0, files: 0, chars: 0, edited: 0, unknown: 0 };
    for (const explore of agents.values()) {
      if (explore === null) {
        total.unknown += 1;
        continue;
      }
      total.agents += 1;
      total.reads += explore.reads;
      total.searches += explore.searches;
      total.files += explore.files;
      total.chars += explore.chars;
      if (explore.edited) total.edited += 1;
    }
    summary.byStep[step].explore = total;
  }
  for (const [key, models] of storyModels) summary.byStory[key].models = [...models].sort();

  const costs = new Map<string, { at: string; costUsd: number }[]>();
  for (const row of allRows) {
    if (typeof row.costUsd !== "number") continue;
    const agent = costs.get(row.agentId) ?? [];
    agent.push({ at: row.at, costUsd: row.costUsd });
    costs.set(row.agentId, agent);
  }
  for (const agent of costs.values()) agent.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const dayStart = today === undefined ? startOfLocalDay(new Date()) : new Date(today);
  const weekStart = new Date(dayStart);
  // The caller's midnight steps back whole UTC days, so a DST change in the server's zone can't move it.
  if (today === undefined) weekStart.setDate(weekStart.getDate() - 6);
  else weekStart.setUTCDate(weekStart.getUTCDate() - 6);
  summary.spendToday = spendSince(costs, dayStart.toISOString());
  summary.spendWeek = spendSince(costs, weekStart.toISOString());
  const weekAt = weekStart.toISOString();
  summary.overhead = overheadShares(loopOverhead(allRows, (row) => row.at >= weekAt));
  return summary;
}
