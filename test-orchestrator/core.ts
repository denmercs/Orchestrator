import { statSync } from "node:fs";
import { join } from "node:path";
import { gitPort } from "./git.ts";
import { historyStore } from "./history.ts";
import { buildDetails, buildSummary } from "./reporter.ts";
import { scrubber } from "./scrub.ts";
import { OrchestratorConfigError } from "./types.ts";
import type { FailureDetail, FailureSummary, FlakeReport, GitPort, HistoryResult, HistoryRun, Orchestrator, RunRequest, RunnerAdapter, Summary, TestResult } from "./types.ts";
import { vitestAdapter } from "./vitest.ts";

export type OrchestratorConfig = {
  root: string;
  adapters?: RunnerAdapter[];
  env?: Record<string, string | undefined>;
  dataDir?: string;
  git?: GitPort;
  base?: string;
};

// The last runs at one code hash that count toward flaky marking, not including the current run.
const flakyWindow = 19;

// Test id = `<file> > <full name>`. Only the scrubbed test id and failure id are stored, never a message.
function historyResults(results: TestResult[], failures: FailureSummary[], scrub: (text: string) => string): HistoryResult[] {
  const ids = new Map(failures.map((f) => [`${f.file}:${f.line}:${f.name}`, f.id]));
  return results.map((result) => {
    const entry: HistoryResult = { testId: scrub(`${result.file} > ${result.name}`), status: result.status };
    const failureId = ids.get(`${result.file}:${result.line}:${result.name}`);
    if (result.status === "failed" && failureId) entry.failureId = failureId;
    return entry;
  });
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function createOrchestrator(config: OrchestratorConfig): Orchestrator {
  const { root, adapters = [vitestAdapter()], env = process.env, base = "main" } = config;
  const git = config.git ?? gitPort(root);
  const history = historyStore(config.dataDir ?? join(root, ".test-orchestrator"));
  let lastFailures: FailureDetail[] = [];
  let hasRun = false;
  async function run(tokenBudget?: number): Promise<Summary> {
    // Empty `tests` means all unit tests until diff-based selection exists.
    if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
      throw new OrchestratorConfigError(`root does not exist: ${root}`);
    }
    const results: TestResult[] = [];
    let wallMs: number | undefined = 0;
    let detected = false;
    for (const adapter of adapters) {
      if (!(await adapter.detect(root))) continue;
      detected = true;
      const outcome = await adapter.run({ root, tests: [], env });
      results.push(...outcome.results);
      // One adapter without a wall time makes the total unknown, so the reporter falls back to summing tests.
      wallMs = wallMs === undefined || outcome.durationMs === undefined ? undefined : wallMs + outcome.durationMs;
    }
    if (!detected) throw new OrchestratorConfigError(`no test runner detected in ${root}`);
    const scrub = scrubber(env);
    lastFailures = buildDetails(results, scrub);
    hasRun = true;
    // Read history before this run is appended, so the run is never its own baseline.
    const past = history.readRuns();
    const mergeBase = git.mergeBase(base);
    const baselineRun = mergeBase ? [...past].reverse().find((r) => r.kind === "changes" && r.codeHash === mergeBase) : undefined;
    const baselineFailureIds = new Set((baselineRun?.results ?? []).flatMap((r) => (r.failureId ? [r.failureId] : [])));
    // Flaky: a test that both passed and failed among the last 20 runs at this code hash (this run counts as one run).
    const codeHash = git.codeHash();
    const flakyStats = new Map<string, { passed: number; runs: number }>();
    if (codeHash) {
      const recent = past.filter((r) => r.codeHash === codeHash).slice(-flakyWindow);
      for (const result of results) {
        const testId = scrub(`${result.file} > ${result.name}`);
        const earlier = recent.flatMap((r) => r.results.filter((t) => t.testId === testId));
        const passed = earlier.filter((t) => t.status === "passed").length + (result.status === "passed" ? 1 : 0);
        const failed = earlier.filter((t) => t.status === "failed").length + (result.status === "failed" ? 1 : 0);
        // Both outcomes in the window: flaky, whether it passes or fails now.
        if (passed > 0 && failed > 0) flakyStats.set(testId, { passed, runs: earlier.length + 1 });
      }
    }
    const summary = buildSummary(results, scrub, wallMs, {
      flakyStats,
      tokenBudget,
      baseline: { base, commit: baselineRun ? mergeBase : null },
      baselineFailureIds,
    });
    history.appendRun({
      at: new Date().toISOString(),
      kind: "changes",
      commit: git.commit(),
      codeHash,
      base,
      results: historyResults(results, lastFailures, scrub),
    });
    return summary;
  }

  // Runs the test's file `runs` times: floor(runs / 2) shuffled (whole file, seeds 1..k), the rest in file order filtered to the test.
  async function flakeCheck(id: string, runs: number): Promise<FlakeReport> {
    const scrub = scrubber(env);
    if (!Number.isInteger(runs) || runs < 1) return { status: "unknown", reason: "runs must be a whole number of at least 1" };
    // A failure id from the last run stands for its test.
    const failure = lastFailures.find((f) => f.id === id);
    const testId = failure ? `${failure.file} > ${failure.name}` : id;
    const split = testId.indexOf(" > ");
    if (split < 1) return { status: "unknown", reason: `not a test id (file > name) or a failure id from the last run: ${scrub(id)}` };
    const file = testId.slice(0, split);
    const pattern = `^${escapeRegExp(testId.slice(split + 3))}$`;
    let adapter: RunnerAdapter | undefined;
    for (const candidate of adapters) {
      if (await candidate.detect(root)) {
        adapter = candidate;
        break;
      }
    }
    if (!adapter) throw new OrchestratorConfigError(`no test runner detected in ${root}`);
    const shuffled = Math.floor(runs / 2);
    const records: HistoryRun[] = [];
    // Read once, so a tree edited mid-check cannot split the records over several code hashes.
    const commit = git.commit();
    const codeHash = git.codeHash();
    let passed = 0;
    let held = 0;
    let heldShuffled = 0;
    for (let i = 0; i < runs; i++) {
      const shuffleSeed = i - (runs - shuffled) + 1;
      const request: RunRequest = { root, tests: [file], env, ...(shuffleSeed >= 1 ? { shuffleSeed } : { testNamePattern: pattern }) };
      const { results } = await adapter.run(request);
      const target = results.find((r) => scrub(`${r.file} > ${r.name}`) === scrub(testId));
      if (!target) {
        // The first run decides: a test the file does not hold is unknown, and nothing is recorded.
        if (i === 0) return { status: "unknown", reason: `no such test in ${scrub(file)}: ${scrub(testId.slice(split + 3))}` };
        continue;
      }
      held++;
      if (shuffleSeed >= 1) heldShuffled++;
      if (target.status === "passed") passed++;
      records.push({
        at: new Date().toISOString(),
        kind: "flake-check",
        commit,
        codeHash,
        results: historyResults(results, buildDetails(results, scrub), scrub),
      });
    }
    for (const record of records) history.appendRun(record);
    // Only runs that held the target count, so passed/runs is never undercounted.
    return { status: "ok", passed, runs: held, shuffled: heldShuffled };
  }
  return {
    async testChanges(request) {
      try {
        return await run(request?.tokenBudget);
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
    async flakeCheck(id, runs = 10) {
      try {
        return await flakeCheck(id, runs);
      } catch (error) {
        throw new OrchestratorConfigError(scrubber(env)(error instanceof Error ? error.message : String(error)));
      }
    },
    coverageFor: async () => ({ status: "unknown", reason: "not implemented yet" }),
  };
}
