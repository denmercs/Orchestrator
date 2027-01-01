import { readFileSync } from "node:fs";
import type { BlockCause } from "../shared/block-cause";
import { TELEMETRY_FILE, recordTelemetry, type TelemetryRow } from "./context-telemetry";
import { frontmatter, writeFrontmatter } from "./harness-layout";
import { exportStep } from "./otel-export";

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
export function stepEndRow(story: StepStory, outcome: StepOutcome, errors: string[], now: Date, cause?: BlockCause): TelemetryRow | null {
  const startedAt = story.meta.step_started_at;
  if (!startedAt) return null;
  const started = Date.parse(startedAt);
  // An unparsable start leaves the duration out: unknown, never zero.
  const duration = Number.isNaN(started) ? {} : { durationMs: Math.max(0, now.getTime() - started) };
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
    cycle: /^\d+$/.test(story.meta.cycle ?? "") ? Number(story.meta.cycle) : null,
    startedAt,
    ...duration,
    outcome,
    errors,
    ...(cause ? { cause } : {}),
  };
}

// Writes the row once per step start. A failed write is caught: the log is a record, not a gate.
export async function endStep(
  story: StepStory,
  outcome: StepOutcome,
  errors: string[] = [],
  options: {
    now?: Date;
    file?: string;
    cause?: BlockCause;
    // The opt-in OpenTelemetry export (see CONTEXT.md, "OpenTelemetry export"): off unless an endpoint is given or
    // `ORCHESTRATOR_OTEL_ENDPOINT` is set. The exporter is injected for tests.
    endpoint?: string;
    exporter?: (row: TelemetryRow) => Promise<unknown>;
  } = {},
): Promise<void> {
  const row = stepEndRow(story, outcome, errors, options.now ?? new Date(), options.cause);
  if (!row) return;
  try {
    // The guard is read from disk: the caller's story may have been read before the loop ended this step.
    const ended = frontmatter(readFileSync(story.path, "utf8")).step_ended ?? story.meta.step_ended;
    if (ended === row.startedAt) return;
    writeFrontmatter(story.path, { step_ended: row.startedAt ?? null });
    story.meta.step_ended = row.startedAt ?? "";
    const file = options.file ?? TELEMETRY_FILE;
    await recordTelemetry(row, file);
    const endpoint = options.endpoint ?? process.env.ORCHESTRATOR_OTEL_ENDPOINT;
    // Not awaited: a slow or dead collector must never hold the loop back.
    if (endpoint) void (options.exporter ?? ((ended) => exportStep(ended, { endpoint, file })))(row).catch(() => undefined);
  } catch {
    // Dropped on purpose.
  }
}
