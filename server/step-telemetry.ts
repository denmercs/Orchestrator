import { sep } from "node:path";
import { TELEMETRY_FILE, recordTelemetry, type TelemetryRow } from "./context-telemetry";
import { writeFrontmatter } from "./harness-layout";

// One `step.end` telemetry row per loop step start (see CONTEXT.md, "Telemetry row"). The frontmatter field
// `step_ended: <step_started_at>` makes it once-only, and it survives a daemon restart.

export type StepOutcome = NonNullable<TelemetryRow["outcome"]>;
type StepStory = { path: string; id: string; meta: Record<string, string> };

// The initiative slug is the folder after `initiatives` in the story's path.
function initiativeOf(path: string): string | null {
  const parts = path.split(/[\\/]/);
  const at = parts.lastIndexOf("initiatives");
  return at >= 0 && parts[at + 1] ? parts[at + 1] : null;
}

// The row for a step that ended now, or null when the story has no running step (no `step_started_at`).
export function stepEndRow(story: StepStory, outcome: StepOutcome, errors: string[], now: Date): TelemetryRow | null {
  const startedAt = story.meta.step_started_at;
  if (!startedAt) return null;
  const started = Date.parse(startedAt);
  return {
    at: now.toISOString(),
    agentId: story.meta.agent ?? "",
    provider: "",
    step: story.meta.step || null,
    used: null,
    max: null,
    event: "step.end",
    story: story.id,
    initiative: initiativeOf(story.path),
    cycle: story.meta.cycle ? Number(story.meta.cycle) : null,
    startedAt,
    durationMs: Number.isNaN(started) ? 0 : Math.max(0, now.getTime() - started),
    outcome,
    errors,
  };
}

// Writes the row once per step start. A failed write is caught: the log is a record, not a gate.
export async function endStep(
  story: StepStory,
  outcome: StepOutcome,
  errors: string[] = [],
  options: { now?: Date; file?: string } = {},
): Promise<void> {
  const row = stepEndRow(story, outcome, errors, options.now ?? new Date());
  if (!row || story.meta.step_ended === row.startedAt) return;
  try {
    writeFrontmatter(story.path, { step_ended: row.startedAt ?? null });
    story.meta.step_ended = row.startedAt ?? "";
    await recordTelemetry(row, options.file ?? TELEMETRY_FILE);
  } catch {
    // Dropped on purpose.
  }
}
