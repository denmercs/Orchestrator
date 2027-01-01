import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ToolTime } from "../shared/claude-transcript";
import { toolTimesFromGemini } from "../shared/gemini-transcript";
import type { ToolMsQuery } from "./claude-transcript";

function read(file: string): string[] {
  try {
    return readFileSync(file, "utf8").split("\n");
  } catch {
    return [];
  }
}

function newestFirst(folder: string): string[] {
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

function projectFolders(tmp: string, cwd: string): string[] {
  try {
    return readdirSync(tmp)
      .map((d) => join(tmp, d))
      .filter((d) => read(join(d, ".project_root"))[0]?.trim() === cwd);
  } catch {
    return [];
  }
}

/**
 * Tool-call durations for one turn from the seat's Gemini CLI session under `<home>/.gemini/tmp/<project>/chats/`,
 * where the project folder is the one whose `.project_root` is the seat's cwd. It tries the file whose header
 * carries the session id first, then the newest `*.jsonl` that has finished calls in [from, to]. Undefined when
 * nothing is found or the files record no call timing.
 */
export function readGeminiToolMs(query: ToolMsQuery, home: string = homedir()): ToolTime[] | undefined {
  const files = projectFolders(join(home, ".gemini", "tmp"), query.cwd).flatMap((d) => newestFirst(join(d, "chats")));
  const named = query.sessionId
    ? files.filter((f) => {
        try {
          return (JSON.parse(read(f)[0] ?? "") as { sessionId?: string }).sessionId === query.sessionId;
        } catch {
          return false;
        }
      })
    : [];
  for (const file of [...named, ...files]) {
    const found = toolTimesFromGemini(read(file), query);
    if (found.length) return found;
  }
  return undefined;
}
