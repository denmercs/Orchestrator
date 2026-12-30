import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveControls } from "./controls.ts";
import { applyRuntimeErrors } from "./runtime-errors.ts";
import { correlate, notClaimed, platformOnly, sharedFunctions, testIdOf } from "./correlate.ts";
import { gitDiff, parseDiff } from "./diff.ts";
import { changedRanges, functionsIn, MODULE } from "./functions.ts";
import { gitPort } from "./git.ts";
import { historyStore, prepareDataDir } from "./history.ts";
import { buildMap, dropSpecs, loadMap, mergeMap, saveMap } from "./map.ts";
import type { FunctionEntry, TestMap } from "./map.ts";
import { buildDetails, buildSummary, coverageText, failuresOf, flakeText, scrubStrings } from "./reporter.ts";
import type { RunInfo } from "./reporter.ts";
import { dependents, failingFunctions } from "./schedule.ts";
import { ownersOf, routeFilters } from "./route.ts";
import { scrubber } from "./scrub.ts";
import { CODE, SPEC, select } from "./select.ts";
import type { FileChange } from "./select.ts";
import { maestroAdapter } from "./maestro.ts";
import { playwrightAdapter } from "./playwright.ts";
import { hasTvosTarget } from "./targets.ts";
import { OrchestratorConfigError, PLATFORMS } from "./types.ts";
import type {
  FailureDetail,
  FailureSummary,
  GitPort,
  HistoryResult,
  HistoryRun,
  Layer,
  RuntimeWarning,
  Orchestrator,
  Platform,
  RunnerAdapter,
  RunRequest,
  Summary,
  TestChangesRequest,
  TestCoverage,
  CoverageInfo,
  CoveredFunction,
  TestResult,
} from "./types.ts";
import { vitestAdapter } from "./vitest.ts";
import { jestAdapter } from "./jest.ts";

const SCOPES: string[] = ["auto", "unit", "e2e", "all"];

// Every result gets its adapter's layer when the run collects it, so a missing one is a bug.
const unlayered = (result: TestResult): never => {
  throw new Error(`result ${result.file} > ${result.name} has no layer`);
};

export type OrchestratorConfig = {
  root: string;
  adapters?: RunnerAdapter[];
  env?: Record<string, string | undefined>;
  /** Where the test map and the results history live; default `<root>/.test-orchestrator`. */
  dataDir?: string;
  /** Commit, code hash and merge base; default runs git in `root`. */
  git?: GitPort;
  /** The branch the baseline is read from when the request names no base; default `main`. */
  base?: string;
  /** The diff text (`git diff -U0`) of the working tree against `base`; default runs git. */
  diff?: (root: string, base?: string) => Promise<string>;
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

// Vitest, Jest, Playwright and Maestro; each one detects its own config, so a repo with only one of them runs only that one.
export const defaultAdapters = (): RunnerAdapter[] => [vitestAdapter(), jestAdapter(), playwrightAdapter(), maestroAdapter()];

type TextlessFlake = { status: "ok"; passed: number; runs: number; shuffled: number } | { status: "unknown"; reason: string };

/** The flow keys (`@flow:<key>` tokens) named in test ids, without repeats. */
function flowKeys(ids: string[]): string[] {
  return [...new Set(ids.flatMap((id) => [...id.matchAll(/@flow:(\S+)/g)].map((m) => m[1])))];
}

/** The layer the map holds a spec file in; unit when the map doesn't know the file. */
function layerOf(tests: TestMap["tests"] | undefined, file: string): Layer {
  for (const [id, t] of Object.entries(tests ?? {})) if (id.split(" > ")[0] === file) return t.layer ?? "unit";
  return "unit";
}

const warningText = (w: RuntimeWarning) => [`${w.kind}  ${w.file}:${w.line} ${w.name} [${w.id}]`, ...w.entries.map((e) => `  ${e}`)].join("\n");

export function createOrchestrator(config: OrchestratorConfig): Orchestrator {
  const { root, adapters = defaultAdapters(), env = process.env } = config;
  const dataDir = config.dataDir ?? join(root, ".test-orchestrator");
  const diff = config.diff ?? gitDiff;
  const git = config.git ?? gitPort(root);
  const history = historyStore(dataDir);
  let lastFailures: FailureDetail[] = [];
  let hasRun = false;
  // Another process's run is found here: the scrubbed details of the last run, overwritten each run.
  const failuresFile = join(dataDir, "last-failures.json");
  function saveFailures(details: FailureDetail[]) {
    try {
      prepareDataDir(dataDir);
      writeFileSync(failuresFile, JSON.stringify(details));
    } catch {
      // Best effort: explain still answers from memory.
    }
  }
  function savedFailures(): FailureDetail[] | undefined {
    try {
      const parsed: unknown = JSON.parse(readFileSync(failuresFile, "utf8"));
      return Array.isArray(parsed) ? (parsed as FailureDetail[]) : undefined;
    } catch {
      return undefined;
    }
  }
  // The Summary is saved the same way, without its text, so another process reads flaky and rootCauses.
  const summaryFile = join(dataDir, "last-summary.json");
  function saveSummary(summary: Summary) {
    try {
      prepareDataDir(dataDir);
      const { text: _text, ...rest } = summary;
      writeFileSync(summaryFile, JSON.stringify(rest));
    } catch {
      // Best effort: the run still returns its Summary.
    }
  }
  // Runtime warnings are saved the same way, beside the failures.
  let lastWarnings: RuntimeWarning[] = [];
  const warningsFile = join(dataDir, "last-warnings.json");
  function saveWarnings(warnings: RuntimeWarning[]) {
    try {
      prepareDataDir(dataDir);
      writeFileSync(warningsFile, JSON.stringify(warnings));
    } catch {
      // Best effort: explain still answers from memory.
    }
  }
  function savedWarnings(): RuntimeWarning[] | undefined {
    try {
      const parsed: unknown = JSON.parse(readFileSync(warningsFile, "utf8"));
      return Array.isArray(parsed) ? (parsed as RuntimeWarning[]) : undefined;
    } catch {
      return undefined;
    }
  }
  // Memory holds this process's own run; without one, fall back to the file another process wrote.
  function knownFailures(): { failures: FailureDetail[]; saved: boolean } {
    const saved = hasRun ? undefined : savedFailures();
    return { failures: saved ?? lastFailures, saved: saved !== undefined };
  }
  // Ask each detected runner which files it collects, but only when a changed JS/TS file is one the map has never seen, so it might be a new spec the name pattern misses.
  // `listed` holds each adapter's listing for this run, so a runner is asked at most once however many steps need it.
  async function probeSpecs(changes: FileChange[], mapped: Set<string>, known: Set<string>, listed: Map<string, string[]>): Promise<{ specs: Set<string> } | { failed: string; reason: string }> {
    const specs = new Set<string>();
    if (!changes.some((c) => !c.removed && CODE.test(c.file) && !mapped.has(c.file) && !known.has(c.file) && !SPEC.test(c.file))) return { specs };
    for (const adapter of adapters) {
      if (!adapter.listSpecs || !(await adapter.detect(root))) continue;
      try {
        const files = listed.get(adapter.name) ?? (await adapter.listSpecs(root, env));
        listed.set(adapter.name, files);
        for (const file of files) specs.add(file);
      } catch (error) {
        return { failed: adapter.name, reason: error instanceof Error ? error.message : String(error) };
      }
    }
    return { specs };
  }
  // Each unit adapter's spec files for routing. A failing listing rejects (no guessed routing), with the message scrubbed like any config error.
  async function listUnitSpecs(units: RunnerAdapter[], listed: Map<string, string[]>): Promise<{ name: string; files: string[] }[]> {
    const lists: { name: string; files: string[] }[] = [];
    for (const u of units) {
      try {
        let files = listed.get(u.name);
        if (!files) {
          files = u.listSpecs ? await u.listSpecs(root, env) : [];
          listed.set(u.name, files);
        }
        lists.push({ name: u.name, files });
      } catch (error) {
        throw new OrchestratorConfigError(scrubber(env)(`could not list ${u.name} test files: ${error instanceof Error ? error.message : String(error)}`));
      }
    }
    return lists;
  }
  async function run(request: TestChangesRequest): Promise<Summary> {
    if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
      throw new OrchestratorConfigError(`root does not exist: ${root}`);
    }
    const controls = resolveControls(request.controls);
    const scope = request.scope ?? "auto";
    if (!SCOPES.includes(scope)) throw new OrchestratorConfigError(`unknown scope: ${String(scope)} (expected ${SCOPES.join(", ")})`);
    const requested = request.platforms;
    for (const platform of requested ?? []) {
      if (!(PLATFORMS as readonly string[]).includes(platform)) throw new OrchestratorConfigError(`unknown platform: ${String(platform)} (expected ${PLATFORMS.join(", ")})`);
    }
    const explicit = request.tests?.length ? request.tests : undefined;
    const loaded = await loadMap(dataDir);
    const map: TestMap | undefined = "map" in loaded ? loaded.map : undefined;

    // Explicit tests override selection; otherwise a map selects by diff, and no usable map means a full run.
    // An explicit test goes to the layer the map holds its file in; a file the map doesn't know goes to the unit adapter.
    let tests: Record<Layer, string[]> = { unit: [], e2e: [] };
    for (const test of explicit ?? []) tests[layerOf(map?.tests, test.split(":")[0])].push(test);
    let info: RunInfo = {};
    // Each adapter's spec listing this run, shared by the probe and by routing.
    const listed = new Map<string, string[]>();
    let fullRun = !explicit;
    let skipRun = false;
    // Flow keys (`@flow:<key>` in a test id) of the selected e2e tests and of every e2e test in the map; set on a selected run.
    let flows: { selected: string[]; twinned: string[] } | undefined;
    // On a selected run each adapter gets only its layer's filters, and an adapter with none is not called (an empty list means "run all").
    let byLayer: Record<Layer, string[]> | undefined;
    // Spec files whose stored tests are stale: deleted specs always, specs that run whole once they have run.
    let removedSpecs: string[] = [];
    let wholeSpecs: string[] = [];
    if (!explicit && map) {
      const changes = await changesFromDiff(root, await diff(root, request.base));
      const mapped = new Set(Object.keys(map.tests).map((id) => id.split(" > ")[0]));
      removedSpecs = changes.filter((c) => c.removed && mapped.has(c.file)).map((c) => c.file);
      const probed = await probeSpecs(changes, mapped, new Set(Object.values(map.tests).flatMap((t) => t.functions.map((f) => f.split("#")[0]))), listed);
      const selection = "failed" in probed ? probed : select(map, changes, probed.specs);
      if ("failed" in selection) {
        info = { note: `Ran all tests: could not list ${selection.failed} test files: ${selection.reason}.` };
      } else if ("fullRun" in selection) {
        info = { note: `Ran all tests: ${selection.fullRun}.` };
      } else {
        fullRun = false;
        tests = selection.filters;
        byLayer = selection.filters;
        wholeSpecs = [...tests.unit, ...tests.e2e].filter((f) => !f.includes(":"));
        skipRun = selection.tests.length === 0;
        flows = {
          selected: flowKeys(selection.tests.filter((t) => t.layer === "e2e").map((t) => t.id)),
          twinned: flowKeys(Object.entries(map.tests).filter(([, t]) => t.layer === "e2e").map(([id]) => id)),
        };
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
    // The platforms an e2e adapter declared, and the reasons adapters gave for platforms they could not run.
    const adapterNotTested: { platform: Platform; reason: string }[] = [];
    const devicePins: { platform: Platform; pins: string[] }[] = [];
    const declared = new Set<Platform>();
    let skipped: { id: string; functions: string[] }[] = [];
    // Unit before e2e: a fast failure can save the slow layer. The sort is stable, so adapters keep their listed order within a layer.
    const inScope = (layer: Layer) => scope === "auto" || scope === "all" || scope === layer;
    const ordered = adapters.filter((a) => inScope(a.layer)).sort((a, b) => Number(a.layer === "e2e") - Number(b.layer === "e2e"));
    // Mixed unit repo (two or more unit adapters detect): split the selected unit filters by owner, so each runner gets only its own specs.
    let routed: Record<string, string[]> | undefined;
    let notRun: string[] = [];
    // Unit filters to split by owner: a selected run's, or an explicit run's.
    const splitUnit = byLayer && map ? byLayer.unit : explicit ? tests.unit : undefined;
    if (splitUnit || fullRun) {
      const units: RunnerAdapter[] = [];
      for (const a of ordered) if (a.layer === "unit" && (await a.detect(root))) units.push(a);
      if (units.length >= 2 && fullRun) {
        // Full run: each runner is handed its own spec files (an empty list would run everything, so Vitest would also run Jest's specs).
        const lists = await listUnitSpecs(units, listed);
        const { owner, overlap } = ownersOf(lists);
        routed = {};
        for (const l of lists) routed[l.name] = l.files.filter((f) => owner(f) === l.name);
        if (overlap.length) info = { ...info, note: [info.note, `${overlap.join(", ")} listed by more than one unit runner: ran with ${lists[0].name}.`].filter(Boolean).join(" ") };
      } else if (units.length >= 2 && splitUnit) {
        // The map's recorded runner owns a file; only a file without one needs the adapters' listings (asked once each).
        const recorded = new Map<string, string>();
        // A recorded runner counts only while it is still a detected unit adapter (its config may have gone, or the adapter been renamed).
        const detectedNames = new Set(units.map((u) => u.name));
        for (const [id, t] of Object.entries(map?.tests ?? {})) if (t.runner && detectedNames.has(t.runner)) recorded.set(id.split(" > ")[0], t.runner);
        const files = splitUnit.map((f) => f.replace(/:\d+$/, ""));
        let lookup: ReturnType<typeof ownersOf> | undefined;
        if (files.some((f) => !recorded.has(f))) lookup = ownersOf(await listUnitSpecs(units, listed));
        const split = routeFilters(splitUnit, (file) => recorded.get(file) ?? lookup?.owner(file));
        routed = split.byRunner;
        notRun = split.unowned;
      }
    }
    for (const adapter of ordered) {
      if (!(await adapter.detect(root))) continue;
      detected = true;
      // With platforms requested, an e2e adapter runs only if it declares one of them, and only for those.
      let adapterPlatforms: Platform[] | undefined;
      if (requested && adapter.layer === "e2e") {
        adapterPlatforms = requested.filter((p) => adapter.platforms?.includes(p));
        for (const p of adapterPlatforms) declared.add(p);
        if (!adapterPlatforms.length) continue;
      }
      // Off a full run an adapter with no filters of its own has nothing to run (an empty list would run everything).
      const byFlow = !!flows && !!adapter.selectsByFlowKey;
      let adapterTests = routed && adapter.layer === "unit" ? (routed[adapter.name] ?? []) : (byLayer ?? tests)[adapter.layer];
      if (!byFlow && (skipRun || ((!fullRun || (routed && adapter.layer === "unit")) && !adapterTests.length))) continue;
      if (byLayer && map && scope === "auto" && adapter.layer === "e2e") {
        // After the unit pass, drop the e2e tests that run a function a failing unit test ran (shared utilities do not count).
        const ran = new Map(coverage.map((c) => [c.id, c.functions]));
        const failedUnit = results.filter((r) => r.layer === "unit" && r.status === "failed").map(testIdOf);
        const failing = failingFunctions(failedUnit, (id) => ran.get(id) ?? map.tests[id]?.functions, sharedFunctions(map.tests));
        const split = dependents(adapterTests, failing, map);
        skipped = split.skipped;
        adapterTests = split.kept;
        if (!adapterTests.length && !byFlow) continue;
      }
      const outcome = await adapter.run({ root, tests: adapterTests, env, controls, coverage: !explicit, ...(byFlow && { flows }), ...(adapterPlatforms && { platforms: adapterPlatforms }) });
      devicePins.push(...(outcome.pins ?? []));
      for (const n of outcome.notTested ?? []) if (!adapterPlatforms || adapterPlatforms.includes(n.platform)) adapterNotTested.push(n);
      results.push(...outcome.results.map((result) => ({ ...result, layer: adapter.layer, runner: adapter.name })));
      if (outcome.coverage) coverage.push(...outcome.coverage.map((c) => ({ ...c, layer: adapter.layer, runner: adapter.name })));
      else covered = false;
      // One adapter without a wall time makes the total unknown, so the reporter falls back to summing tests.
      wallMs = wallMs === undefined || outcome.durationMs === undefined ? undefined : wallMs + outcome.durationMs;
    }
    // NOT TESTED in request order, the first reason wins.
    const notTested: { platform: Platform; reason: string }[] = [];
    const toReport: Platform[] = requested ?? [...new Set(adapterNotTested.map((n) => n.platform))];
    // tvOS has no runner: a repo with a tvOS target reports it unless the request left it out.
    // Only once some runner detected the repo, so a repo with no runner at all still fails below.
    if (detected && !toReport.includes("tvos") && !requested && hasTvosTarget(root)) toReport.push("tvos");
    for (const platform of toReport) {
      if (notTested.some((n) => n.platform === platform)) continue;
      const fromAdapter = adapterNotTested.find((n) => n.platform === platform);
      if (fromAdapter) notTested.push({ platform, reason: fromAdapter.reason });
      else if (!declared.has(platform)) notTested.push({ platform, reason: scope === "unit" ? "scope unit" : platform === "tvos" ? "no supported runner" : "no runner" });
    }
    if (!detected && !notTested.length) throw new OrchestratorConfigError(`no test runner detected in ${root}`);

    // Fold the fresh coverage into the map: a full run rebuilds it, a selected run replaces just the tests it ran.
    // Deleted specs leave the map even when nothing ran; a spec that ran whole is re-recorded from scratch,
    // so tests it renamed or deleted do not linger with stale ids and lines.
    let current = map;
    if (map && removedSpecs.length) {
      current = dropSpecs(map, removedSpecs);
      await saveMap(dataDir, current); // the map was not rebuilt, so it keeps the commit and time it was built at
    }
    if (!explicit && !skipRun && covered && coverage.length) {
      const ranges = rangesFor(root, new Set(coverage.flatMap((c) => c.functions.map((f) => f.split("#")[0]))));
      const oneLayer = scope === "unit" || scope === "e2e";
      if (fullRun && oneLayer && current) {
        // A full run of one layer replaces that layer's entries and keeps the other layer's.
        const kept = Object.entries(current.tests).filter(([, t]) => (t.layer ?? "unit") !== scope);
        current = { ...current, tests: Object.fromEntries(kept) };
      }
      current = (fullRun && !oneLayer) || !current ? buildMap(coverage, ranges) : mergeMap(dropSpecs(current, wholeSpecs.filter((f) => !notRun.includes(f))), coverage, ranges);
      await saveMap(dataDir, current, { commit: git.commit(), builtAt: new Date().toISOString() });
    }
    const scrub = scrubber(env);
    results.splice(0, results.length, ...applyRuntimeErrors(results, controls.runtimeErrors));
    lastFailures = buildDetails(results, scrub);
    hasRun = true;
    saveFailures(lastFailures);
    // Read history before this run is appended, so the run is never its own baseline.
    const base = request.base ?? config.base ?? "main";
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
    // The functions a failing test ran: this run's coverage first, else its test map entry.
    const ran = new Map(coverage.map((c) => [c.id, c.functions]));
    const functionsOf = (result: TestResult) => ran.get(testIdOf(result)) ?? current?.tests[testIdOf(result)]?.functions ?? [];
    // Flaky failures leave the failures, so they are never a root cause nor explained by one.
    const failing = failuresOf(results, scrub)
      .filter(({ result }) => !flakyStats.has(scrub(`${result.file} > ${result.name}`)))
      .map(({ result, summary }) => ({ id: summary.id, layer: result.layer ?? unlayered(result), functions: functionsOf(result), flow: result.flow ?? flowKeys([result.name])[0], platform: result.platform }));
    const rootCauses = correlate(failing, sharedFunctions(current?.tests ?? {}));
    const passes = results.flatMap((r) => {
      const flow = r.flow ?? flowKeys([r.name])[0];
      return r.status === "passed" && r.layer === "e2e" && flow && r.platform ? [{ flow, platform: r.platform }] : [];
    });
    const platformContext = { passes, notTested: notTested.map((n) => n.platform) };
    const platformOnlyFlows = platformOnly(failing, rootCauses, platformContext);
    const summary = buildSummary(results, scrub, wallMs, {
      ...info,
      rootCauses,
      platformOnly: platformOnlyFlows,
      notClaimed: notClaimed(failing, rootCauses, platformContext),
      skipped,
      notTested,
      devicePins,
      notRun,
      mapTotal: current ? Object.keys(current.tests).length : undefined,
      tokenBudget: request.tokenBudget,
      controls,
      flakyStats,
      baseline: { base, commit: baselineRun ? mergeBase : null },
      baselineFailureIds,
    });
    lastWarnings = summary.runtimeWarnings ?? [];
    saveWarnings(lastWarnings);
    saveSummary(summary);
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

  // Runs the test's file `runs` times. A unit test: floor(runs / 2) shuffled (whole file, seeds 1..k), the rest in file order filtered to the test.
  // An e2e test runs every time in file order (narrowed to `file:line` when the map holds it), with no shuffle: Playwright has no seeded one.
  async function flakeCheck(id: string, runs: number): Promise<TextlessFlake & { testId: string; layer?: Layer }> {
    const scrub = scrubber(env);
    if (!Number.isInteger(runs) || runs < 1) return { status: "unknown", reason: "runs must be a whole number of at least 1", testId: id };
    // A failure id from the last run stands for its test.
    const failure = knownFailures().failures.find((f) => f.id === id);
    const testId = failure ? `${failure.file} > ${failure.name}` : id;
    const split = testId.indexOf(" > ");
    if (split < 1) return { status: "unknown", reason: `not a test id (file > name) or a failure id from the last run: ${scrub(id)}`, testId: id };
    const file = testId.slice(0, split);
    const pattern = `^${escapeRegExp(testId.slice(split + 3))}$`;
    // The test goes to the adapter of its layer: the one the map holds its file in, unit when the map doesn't know it.
    const loaded = await loadMap(dataDir);
    const mapped = "map" in loaded ? loaded.map.tests : {};
    const layer = layerOf(mapped, file);
    const detected: RunnerAdapter[] = [];
    for (const candidate of adapters) if (candidate.layer === layer && (await candidate.detect(root))) detected.push(candidate);
    let adapter: RunnerAdapter | undefined = detected[0];
    if (!adapter) throw new OrchestratorConfigError(`no ${layer} test runner detected in ${root}`);
    // In a mixed unit repo the test goes to the runner that owns its file: the map's recorded one, else the one that lists it.
    if (layer === "unit" && detected.length >= 2) {
      let owner = mapped[testId]?.runner;
      if (!owner || !detected.some((u) => u.name === owner)) owner = ownersOf(await listUnitSpecs(detected, new Map())).owner(file);
      adapter = detected.find((u) => u.name === owner);
      if (!adapter) return { status: "unknown", reason: `NOT RUN ${scrub(file)}: no unit runner lists it`, testId };
    }
    // Playwright has no seeded shuffle: an e2e check runs every time in file order, narrowed to the test's line when the map holds it.
    const line = mapped[testId]?.line;
    const e2eTests = layer === "e2e" ? [line === undefined ? file : `${file}:${line}`] : undefined;
    // The pinned defaults, so a check sees the same clock, time zone and locale as an ordinary run.
    const controls = resolveControls();
    const shuffled = e2eTests ? 0 : Math.floor(runs / 2);
    const records: HistoryRun[] = [];
    // Read once, so a tree edited mid-check cannot split the records over several code hashes.
    const commit = git.commit();
    const codeHash = git.codeHash();
    let passed = 0;
    let held = 0;
    let heldShuffled = 0;
    for (let i = 0; i < runs; i++) {
      const shuffleSeed = i - (runs - shuffled) + 1;
      const request: RunRequest = e2eTests
        ? { root, tests: e2eTests, env, controls }
        : { root, tests: [file], env, controls, ...(shuffleSeed >= 1 ? { shuffleSeed } : { testNamePattern: pattern }) };
      const { results } = await adapter.run(request);
      const target = results.find((r) => scrub(`${r.file} > ${r.name}`) === scrub(testId));
      if (!target) {
        // The first run decides: a test the file does not hold is unknown, and nothing is recorded.
        if (i === 0) return { status: "unknown", reason: `no such test in ${scrub(file)}: ${scrub(testId.slice(split + 3))}`, testId };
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
    return { status: "ok", passed, runs: held, shuffled: heldShuffled, testId, layer };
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
      const { failures, saved } = knownFailures();
      const found = failures.find((failure) => failure.id === id);
      if (found) return found;
      // A warning id: this process's run first, then the file another process saved.
      const warning = (hasRun ? lastWarnings : (savedWarnings() ?? lastWarnings)).find((w) => w.id === id);
      if (warning) return { ...warning, text: warningText(warning) };
      // The id is caller input, so it is scrubbed before it is echoed.
      const reason = hasRun || saved ? `no such failure: ${scrubber(env)(id)}` : "no run yet";
      return { status: "unknown", reason, text: reason };
    },
    async flakeCheck(id, runs = 10) {
      try {
        const { testId, layer, ...report } = await flakeCheck(id, runs);
        const scrub = scrubber(env);
        return { ...report, text: scrub(flakeText(testId, report, layer)) };
      } catch (error) {
        throw new OrchestratorConfigError(scrubber(env)(error instanceof Error ? error.message : String(error)));
      }
    },
    async coverageFor(file, symbol) {
      const scrub = scrubber(env);
      const unknown = (reason: string): CoverageInfo => ({ status: "unknown", reason: scrub(reason), text: scrub(`unknown: ${reason}`) });
      const loaded = await loadMap(dataDir);
      if (!("map" in loaded)) return unknown(loaded.reason);
      const { map } = loaded;
      const entries = Object.values(map.functions).filter((f) => f.file === file && (symbol === undefined || f.name === symbol));
      if (!entries.length) return unknown(symbol === undefined ? `the test map does not know ${file}` : `the test map does not know ${file}#${symbol}`);
      const functions: CoveredFunction[] = entries
        .sort((a, b) => a.start - b.start)
        .map((f) => ({
          name: f.name,
          start: f.start,
          end: f.end,
          tests: Object.entries(map.tests)
            .filter(([, t]) => t.functions.includes(`${f.file}#${f.name}`))
            .map(([id, t]) => ({ id, ...(t.layer && { layer: t.layer }) })),
        }));
      return scrubStrings({ status: "ok" as const, file, functions, text: coverageText(file, functions, scrub) }, scrub);
    },
  };
}
