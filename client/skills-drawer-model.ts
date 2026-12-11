import {
  KIT_SOURCE,
  MACHINE_SOURCE,
  matchesRef,
  type CatalogSkill,
  type Phase,
  type PipelineConfig,
  type SkillRef,
  type SkillSource,
} from "../shared/pipeline";

export type UpdateCheck = {
  head: string | null;
  commits: Array<{ sha: string; subject: string }>;
  changedSkills: string[];
  error: string | null;
};

export const PREVIEW_TICKET = { key: "KEY-123", title: "Example story", url: null };

const PICKER_LIMIT = 60;

export function sameRef(a: SkillRef, b: SkillRef) {
  return a.name === b.name && a.source === b.source;
}

export function shortSha(sha: string | null) {
  return sha ? sha.slice(0, 7) : null;
}

export function sourceLabel(values: PipelineConfig, id: string) {
  if (id === MACHINE_SOURCE) {
    return "This machine";
  }
  if (id === KIT_SOURCE) {
    return "Kit";
  }
  return values.sources.find((s) => s.id === id)?.label ?? `${id} (removed)`;
}

export function runsChipLabel(phase: Pick<Phase, "runs">, values: PipelineConfig) {
  return phase.runs ? `${phase.runs.name} · ${sourceLabel(values, phase.runs.source)} ▾` : "built-in step ▾";
}

export function extraChipText(extra: SkillRef, values: PipelineConfig, known: boolean) {
  return `${extra.name} · ${sourceLabel(values, extra.source)}${known ? "" : " · not found"}`;
}

// While the catalog loads every ref counts as known, so rows don't flash "not found".
export function isKnownRef(ref: SkillRef, catalog: CatalogSkill[], loading: boolean) {
  return loading || catalog.some((s) => matchesRef(s, ref));
}

export function filterSkills(catalog: CatalogSkill[], query: string) {
  const needle = query.trim().toLowerCase();
  return catalog.filter((skill) => skill.name.toLowerCase().includes(needle)).slice(0, PICKER_LIMIT);
}

// Picking a "runs" skill drops the same ref from the extras so it isn't listed twice.
export function pickRuns(phase: Phase, ref: SkillRef): Phase {
  return { ...phase, runs: ref, extras: phase.extras.filter((e) => !sameRef(e, ref)) };
}

// Adding an extra that the phase already runs or lists leaves the phase as it is.
export function addExtra(phase: Phase, ref: SkillRef): Phase {
  return (phase.runs !== null && sameRef(phase.runs, ref)) || phase.extras.some((e) => sameRef(e, ref))
    ? phase
    : { ...phase, extras: [...phase.extras, ref] };
}

export function removeExtra(phase: Phase, ref: SkillRef): Phase {
  return { ...phase, extras: phase.extras.filter((e) => !sameRef(e, ref)) };
}

export function replacePhase(phases: Phase[], id: Phase["id"], change: (phase: Phase) => Phase) {
  return phases.map((phase) => (phase.id === id ? change(phase) : phase));
}

export function replaceSource(sources: SkillSource[], id: string, change: (source: SkillSource) => SkillSource) {
  return sources.map((s) => (s.id === id ? change(s) : s));
}

export function withoutSource(sources: SkillSource[], id: string) {
  return sources.filter((s) => s.id !== id);
}

export function connectedSource(
  result: { id: string; label: string; location: string; pin: string | null },
  kind: SkillSource["kind"],
): SkillSource {
  return { id: result.id, label: result.label, location: result.location, kind, enabled: true, pin: result.pin };
}

// A reconnect replaces the source with the same id; a new one goes last.
export function upsertSource(sources: SkillSource[], next: SkillSource) {
  return [...withoutSource(sources, next.id), next];
}

export function usedByLabels(phases: Phase[], sourceId: string) {
  return phases.filter((p) => [p.runs, ...p.extras].some((ref) => ref?.source === sourceId)).map((p) => p.label);
}

export function disconnectPrompt(name: string, usedBy: string[]) {
  return `Disconnect ${name}?${usedBy.length > 0 ? ` Used by ${usedBy.join(", ")}; they will show "not found".` : ""}`;
}

// The merged policy, or null when a press at a limit changed nothing (so it doesn't save).
export function nextPolicy<T extends { warn: number; act: number; mode: string }>(policy: T, patch: Partial<T>): T | null {
  const next = { ...policy, ...patch };
  return next.warn === policy.warn && next.act === policy.act && next.mode === policy.mode ? null : next;
}

export function stepClamp(value: number, delta: number) {
  return Math.min(20, Math.max(1, value + delta));
}

export function updateFromResult(result: UpdateCheck): UpdateCheck {
  return { head: result.head, commits: result.commits, changedSkills: result.changedSkills, error: result.error };
}

export function updateFromError(cause: unknown): UpdateCheck {
  return { head: null, commits: [], changedSkills: [], error: cause instanceof Error ? cause.message : "Check failed." };
}

const UPDATE_COMMITS_SHOWN = 10;

export function updateView(update: UpdateCheck) {
  const count = update.commits.length;
  const kind: "error" | "current" | "commits" = update.error ? "error" : count === 0 ? "current" : "commits";
  const summary =
    kind === "error"
      ? (update.error ?? "")
      : `${count} new commit${count === 1 ? "" : "s"}${update.changedSkills.length > 0 ? ` · changes ${update.changedSkills.join(", ")}` : ""}`;
  return {
    kind,
    summary,
    commits: update.commits.slice(0, UPDATE_COMMITS_SHOWN),
    updateLabel: `Update to ${shortSha(update.head)}`,
  };
}

const CONNECT_FALLBACK = "Could not connect that source.";

// A failed connect reported by the server: its message, or the fallback.
export function connectErrorFor(error: string | null | undefined, from: "search" | "field") {
  return { message: error ? error : CONNECT_FALLBACK, from };
}

// A failed connect that threw: an Error's message, or the fallback for anything else.
export function connectThrownFor(cause: unknown, from: "search" | "field") {
  return { message: cause instanceof Error ? cause.message : CONNECT_FALLBACK, from };
}
