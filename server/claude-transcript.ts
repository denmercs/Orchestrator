import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type ToolTime, toolTimesFromTranscript } from "../shared/claude-transcript";

export interface ToolMsQuery {
  cwd: string;
  sessionId?: string;
  from: number;
  to: number;
}

function times(file: string, window: { from: number; to: number }): ToolTime[] {
  try {
    return toolTimesFromTranscript(readFileSync(file, "utf8").split("\n"), window);
  } catch {
    return [];
  }
}

export function newestFirst(folder: string): string[] {
  try {
    return readdirSync(folder)
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => ({ file: join(folder, f), mtime: statSync(join(folder, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
      .map((f) => f.file);
  } catch {
    return [];
  }
}

/**
 * Tool-call durations for one turn from the seat's Claude Code transcript under
 * `<home>/.claude/projects/<cwd slug>/`. It tries the session id's file first, then the newest `*.jsonl`
 * that has paired calls in [from, to]. Undefined when the folder or file is missing, unreadable or empty.
 */
export function readToolMs(query: ToolMsQuery, home: string = homedir()): ToolTime[] | undefined {
  const folder = join(home, ".claude", "projects", query.cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  // The named session first; if Paseo's id is not the file name or the file is empty, the newest files in the window.
  const files = [...(query.sessionId ? [join(folder, `${query.sessionId}.jsonl`)] : []), ...newestFirst(folder)];
  for (const file of files) {
    const found = times(file, query);
    if (found.length) return found;
  }
  return undefined;
}
