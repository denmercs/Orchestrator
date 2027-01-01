import type { ToolTime } from "./claude-transcript";

interface Call {
  name?: string;
  status?: string;
  startTime?: string | number;
  endTime?: string | number;
}

interface Line {
  toolCalls?: Call[];
}

function epoch(t: string | number | undefined): number {
  return typeof t === "number" ? t : Date.parse(t ?? "");
}

function parse(line: string): Line | null {
  try {
    const row: unknown = JSON.parse(line);
    return row && typeof row === "object" ? (row as Line) : null;
  } catch {
    return null;
  }
}

/**
 * Tool-call durations from a Gemini CLI session file (JSONL lines), read from each `toolCalls[]` entry's own
 * start and end time. A call with no end (still running, or a file that records no timing), a bad line, or an end
 * outside the window (epoch ms) is left out, so a file without timing gives [].
 */
export function toolTimesFromGemini(lines: string[], window?: { from: number; to: number }): ToolTime[] {
  const out: ToolTime[] = [];
  for (const raw of lines) {
    const calls = parse(raw)?.toolCalls;
    if (!Array.isArray(calls)) continue;
    for (const call of calls) {
      const start = epoch(call?.startTime);
      const end = epoch(call?.endTime);
      if (Number.isNaN(start) || Number.isNaN(end) || (window && (end < window.from || end > window.to))) continue;
      out.push({
        name: call.name ?? "unknown",
        ms: end - start,
        at: start,
        ...(call.status === "error" ? { error: true as const } : {}),
      });
    }
  }
  return out;
}
