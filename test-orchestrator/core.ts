import { statSync } from "node:fs";
import { buildDetails, buildSummary } from "./reporter.ts";
import { scrubber } from "./scrub.ts";
import { OrchestratorConfigError } from "./types.ts";
import type { FailureDetail, Orchestrator, RunnerAdapter, Summary, TestResult } from "./types.ts";
import { vitestAdapter } from "./vitest.ts";

export type OrchestratorConfig = {
  root: string;
  adapters?: RunnerAdapter[];
  env?: Record<string, string | undefined>;
};

export function createOrchestrator(config: OrchestratorConfig): Orchestrator {
  const { root, adapters = [vitestAdapter()], env = process.env } = config;
  let lastFailures: FailureDetail[] = [];
  async function run(): Promise<Summary> {
    // Empty `tests` means all unit tests until diff-based selection exists.
    if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
      throw new OrchestratorConfigError(`root does not exist: ${root}`);
    }
    const results: TestResult[] = [];
    let detected = false;
    for (const adapter of adapters) {
      if (!(await adapter.detect(root))) continue;
      detected = true;
      results.push(...(await adapter.run({ root, tests: [], env })));
    }
    if (!detected) throw new OrchestratorConfigError(`no test runner detected in ${root}`);
    const scrub = scrubber(env);
    lastFailures = buildDetails(results, scrub);
    return buildSummary(results, scrub);
  }
  return {
    async testChanges() {
      try {
        return await run();
      } catch (error) {
        // A config error can echo a path or a runner message, so it leaves the core scrubbed like the Summary.
        if (error instanceof OrchestratorConfigError) throw new OrchestratorConfigError(scrubber(env)(error.message));
        throw error;
      }
    },
    async explain(id) {
      const found = lastFailures.find((failure) => failure.id === id);
      if (found) return found;
      const reason = lastFailures.length ? `no failure ${id} in the last run` : "no run yet, or the last run had no failures";
      return { status: "unknown", reason };
    },
    flakeCheck: async () => ({ status: "unknown", reason: "not implemented yet" }),
    coverageFor: async () => ({ status: "unknown", reason: "not implemented yet" }),
  };
}
