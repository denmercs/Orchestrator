// The record of Verify runs per story: `<initiativeDir>/verify/<storyId>.json`, newest first, the last 10.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { VerifyRun } from "../shared/verify";

const MAX_RUNS = 10;
const storePath = (initiativeDir: string, storyId: string) => join(initiativeDir, "verify", `${storyId}.json`);

/** The story's recorded runs, newest first; none when the file is missing or unreadable. */
export function readVerifyRuns(initiativeDir: string, storyId: string): VerifyRun[] {
  try {
    const data = JSON.parse(readFileSync(storePath(initiativeDir, storyId), "utf8")) as { version?: number; runs?: unknown } | null;
    return data && data.version === 1 && Array.isArray(data.runs) ? (data.runs as VerifyRun[]) : [];
  } catch {
    return [];
  }
}

/** Adds a run at the front and keeps the newest 10. Written through a temp file so a reader never sees half of it. */
export function appendVerifyRun(initiativeDir: string, storyId: string, run: VerifyRun): void {
  const file = storePath(initiativeDir, storyId);
  mkdirSync(join(initiativeDir, "verify"), { recursive: true });
  const runs = [run, ...readVerifyRuns(initiativeDir, storyId)].slice(0, MAX_RUNS);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ version: 1, runs }, null, 2)}\n`, "utf8");
  renameSync(tmp, file);
}
