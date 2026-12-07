import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { resolveControls } from "./controls.ts";
import { correlate, sharedFunctions, testIdOf } from "./correlate.ts";
import { gitDiff, parseDiff } from "./diff.ts";
import { changedRanges, functionsIn, MODULE } from "./functions.ts";
import { buildMap, dropSpecs, loadMap, mergeMap, saveMap } from "./map.ts";
import type { FunctionEntry, TestMap } from "./map.ts";
import { buildDetails, buildSummary, failuresOf } from "./reporter.ts";
import type { RunInfo } from "./reporter.ts";
import { scrubber } from "./scrub.ts";
import { select } from "./select.ts";
import type { FileChange } from "./select.ts";
import { playwrightAdapter } from "./playwright.ts";
import { OrchestratorConfigError } from "./types.ts";
import type { FailureDetail, Layer, Orchestrator, RunnerAdapter, Summary, TestChangesRequest, TestCoverage, TestResult } from "./types.ts";
import { vitestAdapter } from "./vitest.ts";

export type OrchestratorConfig = {
  root: string;
  adapters?: RunnerAdapter[];
  env?: Record<string, string | undefined>;
  /** Where the test map lives; default `<root>/.test-orchestrator`. */
  dataDir?: string;
  /** The diff text (`git diff -U0`) of the working tree against `base`; default runs git. */
  diff?: (root: string, base?: string) => Promise<string>;
};

// Source text of a repo file, or undefined when it cannot be read (deleted, binary, outside the root).
function readSource(root: string, file: string): string | undefined {
  try {
    return readFileSync(join(root, file), "utf8");
  } catch {
    return undefined;
  }
}

function rangesFor(root: string, files: Iterable<string>): FunctionEntry[] {
  const ranges: FunctionEntry[] = [];
  for (const file of files) {
    const text = readSource(root, file);
    if (text !== undefined) for (const fn of functionsIn(file, text)) ranges.push({ file, ...fn });
  }
  return ranges;
}

async function changesFromDiff(root: string, diffText: string): Promise<FileChange[]> {
  return parseDiff(diffText).map(({ file, lines, removed }) => {
    if (removed) return { file, functions: [], removed: true };
    const text = readSource(root, file);
    // A changed file that cannot be read still changed: treat it as a module-level change, never as no change.
    const module = [{ name: MODULE, start: lines[0] ?? 1, end: lines.at(-1) ?? 1 }];
    return { file, functions: text === undefined ? module : changedRanges(lines, functionsIn(file, text)) };
  });
}

// Vitest and Playwright; each one detects its own config, so a repo with only one of them runs only that one.
export const defaultAdapters = (): RunnerAdapter[] => [vitestAdapter(), playwrightAdapter()];

export function createOrchestrator(config: OrchestratorConfig): Orchestrator {
  const { root, adapters = defaultAdapters(), env = process.env } = config;
  const dataDir = config.dataDir ?? join(root, ".test-orchestrator");
  const diff = config.diff ?? gitDiff;
  let lastFailures: FailureDetail[] = [];
  let hasRun = false;
  async function run(request: TestChangesRequest): Promise<Summary> {
    if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
      throw new OrchestratorConfigError(`root does not exist: ${root}`);
    }
    const controls = resolveControls(request.controls);
    const explicit = request.tests?.length ? request.tests : undefined;
    const loaded = await loadMap(dataDir);
    const map: TestMap | undefined = "map" in loaded ? loaded.map : undefined;

    // Explicit tests override selection; otherwise a map selects by diff, and no usable map means a full run.
    // An explicit test goes to the layer the map holds its file in; a file the map doesn't know goes to the unit adapter.
    const layerOfFile = new Map(Object.entries(map?.tests ?? {}).map(([id, t]) => [id.split(" > ")[0], t.layer]));
    let tests: Record<Layer, string[]> = { unit: [], e2e: [] };
    for (const test of explicit ?? []) tests[layerOfFile.get(test.split(":")[0]) ?? "unit"].push(test);
    let info: RunInfo = {};
    let fullRun = !explicit;
    let skipRun = false;
    // Spec files whose stored tests are stale: deleted specs always, specs that run whole once they have run.
    let removedSpecs: string[] = [];
    let wholeSpecs: string[] = [];
    if (!explicit && map) {
      const changes = await changesFromDiff(root, await diff(root, request.base));
      const mapped = new Set(Object.keys(map.tests).map((id) => id.split(" > ")[0]));
      removedSpecs = changes.filter((c) => c.removed && mapped.has(c.file)).map((c) => c.file);
      const selection = select(map, changes);
      if ("fullRun" in selection) {
        info = { note: `Ran all tests: ${selection.fullRun}.` };
      } else {
        fullRun = false;
        tests = selection.filters;
        wholeSpecs = [...tests.unit, ...tests.e2e].filter((f) => !f.includes(":"));
        skipRun = selection.tests.length === 0;
        info = { changedFunctions: selection.changedFunctions, uncovered: selection.uncovered };
      }
    } else if (!explicit) {
      const why = "reason" in loaded ? loaded.reason : "no map";
      info = { note: why === "test map missing" ? "No test map yet: ran all tests to build it." : `No test map yet (${why}): ran all tests to build it.` };
    }

    const results: TestResult[] = [];
    const coverage: TestCoverage[] = [];
    let covered = true;
    let wallMs: number | undefined = 0;
    let detected = false;
    for (const adapter of adapters) {
      if (!(await adapter.detect(root))) continue;
      detected = true;
      // Off a full run an adapter with no filters of its own has nothing to run (an empty list would run everything).
      if (skipRun || (!fullRun && !tests[adapter.layer].length)) continue;
      const outcome = await adapter.run({ root, tests: tests[adapter.layer], env, controls, coverage: !explicit });
      results.push(...outcome.results.map((result) => ({ ...result, layer: adapter.layer })));
      if (outcome.coverage) coverage.push(...outcome.coverage.map((c) => ({ ...c, layer: adapter.layer })));
      else covered = false;
      // One adapter without a wall time makes the total unknown, so the reporter falls back to summing tests.
      wallMs = wallMs === undefined || outcome.durationMs === undefined ? undefined : wallMs + outcome.durationMs;
    }
    if (!detected) throw new OrchestratorConfigError(`no test runner detected in ${root}`);

    // Fold the fresh coverage into the map: a full run rebuilds it, a selected run replaces just the tests it ran.
    // Deleted specs leave the map even when nothing ran; a spec that ran whole is re-recorded from scratch,
    // so tests it renamed or deleted do not linger with stale ids and lines.
    let current = map;
    if (map && removedSpecs.length) {
      current = dropSpecs(map, removedSpecs);
      await saveMap(dataDir, current);
    }
    if (!explicit && !skipRun && covered && coverage.length) {
      const ranges = rangesFor(root, new Set(coverage.flatMap((c) => c.functions.map((f) => f.split("#")[0]))));
      current = fullRun || !current ? buildMap(coverage, ranges) : mergeMap(dropSpecs(current, wholeSpecs), coverage, ranges);
      await saveMap(dataDir, current);
    }
    const scrub = scrubber(env);
    lastFailures = buildDetails(results, scrub);
    // The functions a failing test ran: this run's coverage first, else its test map entry.
    const ran = new Map(coverage.map((c) => [c.id, c.functions]));
    const functionsOf = (result: TestResult) => ran.get(testIdOf(result)) ?? current?.tests[testIdOf(result)]?.functions ?? [];
    const rootCauses = correlate(
      failuresOf(results, scrub).map(({ result, summary }) => ({ id: summary.id, layer: result.layer!, functions: functionsOf(result) })),
      sharedFunctions(current?.tests ?? {}),
    );
    hasRun = true;
    return buildSummary(results, scrub, wallMs, { ...info, rootCauses, mapTotal: current ? Object.keys(current.tests).length : undefined, tokenBudget: request.tokenBudget, controls });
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
