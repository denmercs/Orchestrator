import * as fs from "node:fs";
import { join } from "node:path";
import type { TestorchView } from "../shared/stuck";
import { flakyTests, parseHistory } from "./coverage-reader";
import { readTestorch } from "./verify-testorch";

// What testorch recorded in a worktree, for the failing-test streak: the flaky tests (the last summary's list plus
// the history-wide mark, which needs no test map) and the root-cause groups that join several failures. A lone
// failure is no group, so its name stays as the brief printed it. Null when the worktree has no
// `.test-orchestrator/` folder, which leaves the streak exactly as it was.
export function testorchView(worktree: string): TestorchView | null {
  const dir = join(worktree, ".test-orchestrator");
  if (!fs.existsSync(dir)) return null;
  const summary = readTestorch(fs, worktree, 0);
  let history = "";
  try {
    history = fs.readFileSync(join(dir, "history.jsonl"), "utf8");
  } catch {
    // no history yet
  }
  const flaky = [...new Set([...(summary?.flaky ?? []), ...flakyTests(parseHistory(history))])];
  return { flaky, groups: (summary?.groups ?? []).filter((group) => group.tests.length > 1) };
}
