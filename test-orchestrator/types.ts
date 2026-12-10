import type { Uncovered } from "./select.ts";

// The orchestrator's public shapes: the four calls, what they return, and the runner seam.

// What the orchestrator pins for every run. Browser, viewport and network join when S3 applies them.
export type Controls = {
  seed: number;
  clock: string;
  timeZone: string;
  locale: string;
  /** E2e only: the one browser the Playwright adapter runs. */
  browser: "chromium";
  /** E2e only: the page size in CSS pixels. */
  viewport: { width: number; height: number };
  /** E2e only: hosts a page may reach; requests to any other host are aborted. */
  allowHosts: string[];
  /** E2e only: what a page console error or failed request does to a passing test: warn (report it) or fail (the test fails). */
  runtimeErrors: "warn" | "fail";
};

/** Which layers run: auto (unit then e2e, skipping e2e tests that depend on a failing unit test), unit, e2e (no unit pass), or all (both, no skipping). */
export type Scope = "auto" | "unit" | "e2e" | "all";

/** The platforms a test can run on. */
export const PLATFORMS = ["web", "ios", "android", "android-tv", "tvos"] as const;
export type Platform = (typeof PLATFORMS)[number];

export type TestChangesRequest = { tests?: string[]; base?: string; scope?: Scope; controls?: Partial<Controls>; tokenBudget?: number; platforms?: Platform[] };

export type FailureSummary = {
  id: string;
  file: string;
  line: number;
  name: string;
  expected: string;
  actual: string;
  baseline?: "new" | "pre-existing";
};

export type FailureDetail = FailureSummary & { message: string; stack: string[]; text: string };

/** One test's console errors or failed requests of one kind (`warn` mode): never a failure. `failure` is the id of the same test's failure when it failed; `entries` are all its scrubbed entries. */
export type RuntimeWarning = { id: string; kind: RuntimeEntry["kind"]; file: string; line: number; name: string; entries: string[]; failure?: string };

export type Summary = {
  controls: Controls;
  total: number;
  passed: number;
  failed: number;
  durationMs: number;
  failures: FailureSummary[];
  /** Tests in the test map (the denominator of `Ran N/M`). */
  mapTotal: number;
  changedFunctions: number;
  uncovered: Uncovered[];
  /** Failures grouped by the unit failure that explains them; failures with no link are not listed here. */
  rootCauses: RootCause[];
  /** Flows failing on one platform only, with no code link, that passed elsewhere. */
  platformOnly?: PlatformOnly[];
  /** Flows failing on one platform with no passing platform and some platforms not tested: no platform-only claim. */
  notClaimed?: NotClaimed[];
  /** E2e tests not run because they run code a failing unit test ran: the test map id and those failing functions. */
  skipped: { id: string; functions: string[] }[];
  /** Requested platforms that could not run, with why (for example "no device"). */
  notTested: { platform: Platform; reason: string }[];
  /** What a device adapter pinned on each platform, printed as `Pinned on <platform>: …`. */
  devicePins?: { platform: Platform; pins: string[] }[];
  /** Selected unit spec files that no unit runner lists, so they ran nowhere. */
  notRun: string[];
  flaky: FlakyTest[];
  /** Console errors and failed requests of tests, one per test per kind; they change no counts. */
  runtimeWarnings?: RuntimeWarning[];
  baseline: Baseline;
  text: string;
};

export type Layer = "unit" | "e2e";
export type RootCauseLink = { failure: string; confidence: "high" | "low"; via: string[]; flow?: string };
/** `failure` is the anchoring unit failure's id; `functions` are those its links share with it, non-shared first. A flow root cause (no unit link) sets `flow` and anchors on an e2e failure. */
export type RootCause = { failure: string; functions: string[]; links: RootCauseLink[]; flow?: string };

/** A flow failing on one platform only, in no root cause, that no platform passed while some were not tested (`notTested`): no platform-only claim. */
export type NotClaimed = { failure: string; flow: string; platform: Platform; notTested: Platform[] };
/** A flow failing on one platform only, in no root cause, that passed on `passed`. `notTested` are the platforms that could not run. */
export type PlatformOnly = { failure: string; flow: string; platform: Platform; passed: Platform[]; notTested: Platform[] };

// A test that both passed and failed at the same code hash. passed / runs counts the last 20 runs there, this run included.
export type FlakyTest = { testId: string; passed: number; runs: number };

// The main-branch run failures are compared with. commit is null when no clean run on the base was found.
export type Baseline = { base: string; commit: string | null };

// passed = runs in which the target test passed, out of runs; shuffled of those ran in Vitest's shuffled order.
export type FlakeReport = { status: "ok"; passed: number; runs: number; shuffled: number; text: string } | { status: "unknown"; reason: string; text: string };
// One mapped function of a file and the tests that run it (empty: no test runs it).
export type CoveredFunction = { name: string; start: number; end: number; tests: { id: string; layer?: Layer }[] };
export type CoverageInfo =
  | { status: "ok"; file: string; functions: CoveredFunction[]; text: string }
  | { status: "unknown"; reason: string; text: string };

export type HistoryResult = { testId: string; status: TestResult["status"]; failureId?: string };

// One line of history.jsonl. commit and codeHash are null outside a git repo.
export type HistoryRun = {
  at: string;
  kind: "changes" | "flake-check";
  commit: string | null;
  codeHash: string | null;
  base?: string;
  results: HistoryResult[];
};

/** One console error or failed request an e2e test recorded while it ran. */
export type RuntimeEntry = { kind: "CONSOLE" | "NETWORK"; text: string };

export type TestResult = {
  file: string;
  line: number;
  name: string;
  status: "passed" | "failed" | "skipped";
  /** Set by the core from the adapter that ran the test. */
  layer?: Layer;
  /** Set by the core: the name of the adapter that ran the test. */
  runner?: string;
  /** Set by the adapter that ran the test (e2e adapters only). */
  platform?: Platform;
  /** Flow key (the flow file base name), set by e2e adapters. */
  flow?: string;
  durationMs: number;
  message?: string;
  stack?: string[];
  /** Console errors and failed requests seen while an e2e test ran; absent when there were none. */
  runtime?: RuntimeEntry[];
};

// testNamePattern runs only matching test names; shuffleSeed shuffles the order with that seed (flake checks use both).
export type RunRequest = {
  root: string;
  tests: string[];
  env: Record<string, string | undefined>;
  controls: Controls;
  coverage?: boolean;
  testNamePattern?: string;
  shuffleSeed?: number;
  /** For an e2e adapter: which of its platforms to run (the requested ones it declares). */
  platforms?: Platform[];
  /** For an adapter that selects by flow key, on a selected run: the keys of the selected e2e tests and of every e2e test in the map. */
  flows?: { selected: string[]; twinned: string[] };
};

// `durationMs` is the run's wall time when the runner reports it; otherwise the reporter sums the tests.
export type RunOutcome = { results: TestResult[]; durationMs?: number; coverage?: TestCoverage[]; notTested?: { platform: Platform; reason: string }[];
  /** Per platform, every control as `<control> passed as -e TESTORCH_<CONTROL>` or `<control> not pinned: <reason>`. */
  pins?: { platform: Platform; pins: string[] }[];
};

export type RunnerAdapter = {
  name: string;
  layer: Layer;
  /** The platforms an e2e adapter can run. */
  platforms?: Platform[];
  /** True when the adapter picks its own flows from `RunRequest.flows`, so it is called even when no e2e test was selected. */
  selectsByFlowKey?: boolean;
  detect(root: string): Promise<boolean>;
  run(request: RunRequest): Promise<RunOutcome>;
  // The spec files the runner would run under `root`, relative to it, without running any.
  listSpecs?(root: string, env: RunRequest["env"]): Promise<string[]>;
};

export type Orchestrator = {
  testChanges(request?: TestChangesRequest): Promise<Summary>;
  explain(id: string): Promise<FailureDetail | (RuntimeWarning & { text: string }) | { status: "unknown"; reason: string; text: string }>;
  flakeCheck(id: string, runs?: number): Promise<FlakeReport>;
  coverageFor(file: string, symbol?: string): Promise<CoverageInfo>;
};

export class OrchestratorConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrchestratorConfigError";
  }
}

export type GitPort = {
  commit(): string | null;
  codeHash(): string | null;
  mergeBase(base: string): string | null;
};

// One test's coverage: the named functions (`file#name`) it ran.
export type TestCoverage = { id: string; file: string; line: number; functions: string[]; layer?: Layer; runner?: string;
  /** `file:start-end` spans of blocks that never ran inside functions that did; absent when the runner gave function-level data only. */
  blocks?: string[] };

/** A coverage dump line: runners may send `file:line` hits in `lines` for the adapter to fold into `functions`. */
export type CoverageDumpLine = TestCoverage & { lines?: string[] };
