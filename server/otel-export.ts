import { createHash, randomBytes } from "node:crypto";
import { readTelemetry, recordTelemetry, rowMatchesStory, TELEMETRY_FILE, type TelemetryRow } from "./context-telemetry";

// Opt-in OpenTelemetry export (see CONTEXT.md, "OpenTelemetry export"): a `step.end` row and its turns' tool calls as
// OTLP/HTTP JSON spans. Only the keys named in `attr` below leave the machine: never `errors`, prompts, paths or agentId.

export const MAX_TOOL_SPANS = 500;

type Attribute = { key: string; value: { stringValue: string } | { intValue: string } };
type Span = {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: 1;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: Attribute[];
  status: { code: 1 | 2 };
};

export type OtlpBody = {
  resourceSpans: { resource: { attributes: Attribute[] }; scopeSpans: { scope: { name: string }; spans: Span[] }[] }[];
};

const STATUS_OK = 1;
const STATUS_ERROR = 2;

const nanos = (ms: number): string => String(BigInt(Math.round(ms)) * 1_000_000n);
const spanId = (): string => randomBytes(8).toString("hex");
const text = (key: string, value: string): Attribute => ({ key, value: { stringValue: value } });

// One trace per story, so every step of it lands together.
function traceIdOf(row: TelemetryRow): string {
  return createHash("sha256").update(`${row.initiative ?? ""}/${row.story ?? ""}`).digest("hex").slice(0, 32);
}

export function stepSpans(
  row: TelemetryRow,
  turnRows: TelemetryRow[],
): { body: OtlpBody; spans: number; dropped: number } {
  const traceId = traceIdOf(row);
  const end = Date.parse(row.at);
  const start = Date.parse(row.startedAt ?? "");
  const startMs = Number.isNaN(start) ? end : start;
  const endMs = row.durationMs === undefined || Number.isNaN(start) ? end : start + row.durationMs;
  const base: Attribute[] = [];
  if (row.story != null) base.push(text("orchestrator.story", row.story));
  if (row.initiative != null) base.push(text("orchestrator.initiative", row.initiative));
  if (row.step != null) base.push(text("orchestrator.step", row.step));

  const rootId = spanId();
  const attributes = [...base];
  if (row.cycle != null) attributes.push({ key: "orchestrator.cycle", value: { intValue: String(row.cycle) } });
  if (row.outcome) attributes.push(text("orchestrator.outcome", row.outcome));
  if (row.cause) attributes.push(text("orchestrator.cause", row.cause));
  const failed = row.outcome === "blocked" || row.outcome === "failed";
  const spans: Span[] = [{
    traceId, spanId: rootId, name: `step ${row.step ?? "unknown"}`, kind: 1,
    startTimeUnixNano: nanos(startMs), endTimeUnixNano: nanos(endMs), attributes,
    status: { code: failed ? STATUS_ERROR : STATUS_OK },
  }];

  let dropped = 0;
  for (const turn of turnRows) {
    const turnEnd = Date.parse(turn.at);
    const tools = turn.toolMs ?? [];
    // Entries with no recorded start are laid out backwards from the turn's end, the last one ending there.
    const starts: number[] = [];
    let cursor = Date.parse(turn.at);
    for (let i = tools.length - 1; i >= 0; i--) {
      if (tools[i].at !== undefined) continue;
      cursor -= tools[i].ms;
      starts[i] = cursor;
    }
    tools.forEach((tool, i) => {
      if (spans.length > MAX_TOOL_SPANS) {
        dropped += 1;
        return;
      }
      const from = tool.at ?? starts[i];
      spans.push({
        traceId, spanId: spanId(), parentSpanId: rootId, name: tool.name, kind: 1,
        startTimeUnixNano: nanos(from), endTimeUnixNano: nanos(from + tool.ms),
        attributes: [...base, text("orchestrator.tool", tool.name)],
        status: { code: tool.error ? STATUS_ERROR : STATUS_OK },
      });
    });
  }

  return {
    body: {
      resourceSpans: [{
        resource: { attributes: [text("service.name", "orchestrator")] },
        scopeSpans: [{ scope: { name: "orchestrator" }, spans }],
      }],
    },
    spans: spans.length,
    dropped,
  };
}

export const EXPORT_TIMEOUT_MS = 2_000;

/**
 * Sends a `step.end` row and its step's tool calls to the collector at `endpoint`, once, and records an `otel.export`
 * row. Never throws and never waits past the timeout: a failed or slow collector gives `ok: false`.
 */
export async function exportStep(
  row: TelemetryRow,
  options: { endpoint: string; fetch?: typeof globalThis.fetch; file?: string; timeoutMs?: number },
): Promise<{ ok: boolean; spans: number }> {
  const file = options.file ?? TELEMETRY_FILE;
  let spans = 0;
  let dropped = 0;
  let ok = false;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), options.timeoutMs ?? EXPORT_TIMEOUT_MS);
  try {
    const key = { initiative: row.initiative ?? "", story: row.story ?? "" };
    const from = row.startedAt ?? "";
    const turns = (await readTelemetry(file)).filter(
      (turn) => (turn.event === "turn" || turn.event === "turn.stopped") && rowMatchesStory(turn, key)
        && turn.step === row.step && turn.at >= from && turn.at <= row.at,
    );
    const built = stepSpans(row, turns);
    ({ spans, dropped } = built);
    const response = await (options.fetch ?? fetch)(options.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(built.body),
      signal: abort.signal,
    });
    ok = response.ok;
  } catch {
    // Left as not ok: the export is a copy of the log, never a gate.
  } finally {
    clearTimeout(timer);
  }
  await recordTelemetry({
    at: new Date().toISOString(), agentId: row.agentId, provider: "", step: row.step, used: null, max: null,
    event: "otel.export", story: row.story, initiative: row.initiative, spans, ok, ...(dropped ? { dropped } : {}),
  }, file).catch(() => undefined);
  return { ok, spans };
}
