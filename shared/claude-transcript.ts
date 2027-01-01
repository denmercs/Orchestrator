export interface ToolTime {
  name: string;
  ms: number;
  // Epoch ms of the tool_use, and true when the tool_result had is_error. Absent on rows written before OG-S5.
  at?: number;
  error?: true;
}

interface Item {
  type?: string;
  id?: string;
  name?: string;
  tool_use_id?: string;
  is_error?: boolean;
}

interface Line {
  timestamp?: string;
  isSidechain?: boolean;
  message?: { content?: unknown };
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
 * Pairs each main-thread tool_use with its tool_result by id in a Claude Code transcript (JSONL lines) and returns
 * result time minus use time. A call still running (no result), a bad line or a sidechain line is left out. With a
 * window (epoch ms), only calls whose result time is inside [from, to] are kept.
 */
export function toolTimesFromTranscript(lines: string[], window?: { from: number; to: number }): ToolTime[] {
  const started = new Map<string, { name: string; at: number }>();
  const out: ToolTime[] = [];
  for (const raw of lines) {
    const row = parse(raw);
    const at = Date.parse(row?.timestamp ?? "");
    const content = row?.message?.content;
    if (!row || row.isSidechain || Number.isNaN(at) || !Array.isArray(content)) continue;
    for (const item of content as Item[]) {
      if (item?.type === "tool_use" && item.id) {
        started.set(item.id, { name: item.name ?? "unknown", at });
      } else if (item?.type === "tool_result" && item.tool_use_id) {
        const use = started.get(item.tool_use_id);
        if (!use || (window && (at < window.from || at > window.to))) continue;
        started.delete(item.tool_use_id);
        out.push({ name: use.name, ms: at - use.at, at: use.at, ...(item.is_error ? { error: true as const } : {}) });
      }
    }
  }
  return out;
}
