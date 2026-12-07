// Results history: an append-only JSON-lines file of past runs. The folder ignores itself, so a target repo needs no change.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OrchestratorConfigError, type HistoryRun } from "./types.ts";

export type HistoryStore = {
  appendRun(run: HistoryRun): void;
  readRuns(): HistoryRun[];
};

// Make the data folder and have it ignore itself, so nothing written there can reach a target repo's git.
export function prepareDataDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".gitignore"), "*\n");
}

export function historyStore(dir: string): HistoryStore {
  const file = join(dir, "history.jsonl");
  return {
    appendRun(run) {
      try {
        prepareDataDir(dir);
        appendFileSync(file, `${JSON.stringify(run)}\n`);
      } catch (error) {
        throw new OrchestratorConfigError(`Cannot write test history in ${dir}: ${(error as Error).message}`);
      }
    },
    readRuns() {
      let text: string;
      try {
        text = readFileSync(file, "utf8");
      } catch {
        return [];
      }
      const runs: HistoryRun[] = [];
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          runs.push(JSON.parse(line) as HistoryRun);
        } catch {
          // A torn or hand-edited line must not lose the rest of the history.
        }
      }
      return runs;
    },
  };
}
