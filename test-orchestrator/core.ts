import { statSync } from "node:fs";
import { resolveControls } from "./controls.ts";
import { buildDetails, buildSummary } from "./reporter.ts";
import { scrubber } from "./scrub.ts";
import { OrchestratorConfigError } from "./types.ts";
import type { FailureDetail, Orchestrator, RunnerAdapter, Summary, TestChangesRequest, TestResult } from "./types.ts";
import { vitestAdapter } from "./vitest.ts";

export type OrchestratorConfig = {
  root: string;
  adapters?: RunnerAdapter[];
  env?: Record<string, string | undefined>;
};

export function createOrchestrator(config: OrchestratorConfig): Orchestrator {
  const { root, adapters = [vitestAdapter()], env = process.env } = config;
  let lastFailures: FailureDetail[] = [];
  let hasRun = false;
  async function run(request: TestChangesRequest): Promise<Summary> {
    // Empty `tests` means all unit tests until diff-based selection exists.
    if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
      throw new OrchestratorConfigError(`root does not exist: ${root}`);
    }
    const controls = resolveControls(request.controls);
    const results: TestResult[] = [];
    let wallMs: number | undefined = 0;
    let detected = false;
    for (const adapter of adapters) {
      if (!(await adapter.detect(root))) continue;
      detected = true;
      const outcome = await adapter.run({ root, tests: [], env, controls });
      results.push(...outcome.results);
      // One adapter without a wall time makes the total unknown, so the reporter falls back to summing tests.
      wallMs = wallMs === undefined || outcome.durationMs === undefined ? undefined : wallMs + outcome.durationMs;
    }
    if (!detected) throw new OrchestratorConfigError(`no test runner detected in ${root}`);
    const scrub = scrubber(env);
    lastFailures = buildDetails(results, scrub);
    hasRun = true;
    return buildSummary(results, scrub, wallMs, { tokenBudget: request.tokenBudget, controls });
  }
  return {
    async testChanges(request = {}) {
      try {
        return await run(request);
      } catch (error) {
        // A config error can echo a path or a runner message, so it leaves the core scrubbed like the Summary.
        // Any other error (EACCES from detect, an adapter bug) is wrapped too, so no raw message or stack escapes.
        throw new OrchestratorConfigError(scrubber(env)(error instanceof Error ? error.message : String(error)));
      }
    },
    async explain(id) {
      const found = lastFailures.find((failure) => failure.id === id);
      if (found) return found;
      // The id is caller input, so it is scrubbed before it is echoed.
      const reason = hasRun ? `no such failure: ${scrubber(env)(id)}` : "no run yet";
      return { status: "unknown", reason };
    },
    flakeCheck: async () => ({ status: "unknown", reason: "not implemented yet" }),
    coverageFor: async () => ({ status: "unknown", reason: "not implemented yet" }),
  };
}
