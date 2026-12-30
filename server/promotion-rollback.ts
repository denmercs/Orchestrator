// Promotion rollback (see CONTEXT.md, "Model routing"): a promoted profile whose first 12 window stories came out worse than
// the 12 before it goes back to the profile it replaced. Pure; the loop applies the result.
import { materializeProfile, pickProfile, type AgentProfile } from "../shared/agent-profiles";
import type { TelemetryRow } from "./context-telemetry";
import { providerOf } from "./model-routing";
import type { StoryInput } from "./repo-targets";
import { baselineOf, BLOCK_STORIES, MIN_GAP, MIN_STORIES, windowStories } from "./tuner";
import type { TuningHistoryEntry } from "./tuning";

export type Rollback = { key: string; to: string | null; why: string };

const isPromotion = (key: string) => /^profile(HighRisk)?\./.test(key);

const percent = (share: number) => `${Math.round(share * 100)}%`;
const cost = (value: number | null) => (value === null ? "n/a" : value.toFixed(2));

const mergedAfter = (window: StoryInput[], at: string) => window.filter((s) => Date.parse(s.mergedAt) > Date.parse(at));

// The profiles to put back. A promotion is judged only while it is the key's newest history entry and still in force;
// a hand-changed override, a rollback entry or a replaced promotion is left alone. The recorded `from` is used only when
// the host still has it on the promoted profile's provider; `from: null` clears the override.
export function rollbacksFor(input: {
  history: TuningHistoryEntry[];
  stories: StoryInput[];
  rows: TelemetryRow[];
  overrides: Record<string, number | string>;
  profiles: AgentProfile[];
}): Rollback[] {
  const window = windowStories(input.stories);
  const result: Rollback[] = [];
  for (const entry of input.history) {
    if (!isPromotion(entry.key) || entry.rollback || typeof entry.to !== "string" || input.overrides[entry.key] !== entry.to) continue;
    const newest = input.history.filter((h) => h.key === entry.key).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
    if (newest !== entry) continue;
    const after = mergedAfter(window, entry.at).slice(0, MIN_STORIES);
    const before = window.filter((s) => Date.parse(s.mergedAt) <= Date.parse(entry.at)).slice(-MIN_STORIES);
    if (after.length < MIN_STORIES || before.length === 0) continue;
    const to = backTo(entry, input.profiles);
    if (to === undefined) continue;
    const now = baselineOf(after, input.rows);
    const base = baselineOf(before, input.rows);
    const costlier = now.medianCost !== null && base.medianCost !== null && base.medianCost > 0 && now.medianCost / base.medianCost >= MIN_GAP;
    if (now.successShare >= base.successShare && !costlier) continue;
    const why = `${entry.key} promotion to ${entry.to}: success ${percent(now.successShare)} against ${percent(base.successShare)}, median cost ${cost(now.medianCost)} against ${cost(base.medianCost)}`;
    result.push({ key: entry.key, to, why });
  }
  return result;
}

// What to put back: null for the default, a profile id on the promoted profile's provider, or undefined when there is none.
function backTo(entry: TuningHistoryEntry, profiles: AgentProfile[]): string | null | undefined {
  if (entry.from === null) return null;
  if (typeof entry.from !== "string") return undefined;
  const from = pickProfile(profiles, entry.from);
  const promoted = pickProfile(profiles, entry.to as string);
  if (!from || !promoted || providerOf(materializeProfile(from)) !== providerOf(materializeProfile(promoted))) return undefined;
  return entry.from;
}

// True while fewer than BLOCK_STORIES window stories have merged since the key's newest rollback away from `profile`.
export function promotionBlocked(history: TuningHistoryEntry[], stories: StoryInput[], key: string, profile: string): boolean {
  const latest = history
    .filter((h) => h.key === key && h.rollback && h.from === profile)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
  return latest !== undefined && mergedAfter(windowStories(stories), latest.at).length < BLOCK_STORIES;
}
