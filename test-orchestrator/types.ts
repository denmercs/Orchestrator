import type { Uncovered } from "./select.ts";

// The orchestrator's public shapes: the four calls, what they return, and the runner seam.

// What the orchestrator pins for every run. Browser, viewport and network join when S3 applies them.
export type Controls = { seed: number; clock: string; timeZone: string; locale: string };

/** Which layers run: auto (unit then e2e, skipping e2e tests that depend on a failing unit test), unit, e2e (no unit pass), or all (both, no skipping). */
export type Scope = "auto" | "unit" | "e2e" | "all";

export type TestChangesRequest = { tests?: string[]; base?: string; scope?: Scope; controls?: Partial<Controls>; tokenBudget?: number };

export type FailureSummary = {
  id: string;
  file: string;
  line: number;
  name: string;
  expected: string;
  actual: string;
};

export type FailureDetail = FailureSummary & { message: string; stack: string[] };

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
  /** E2e tests not run because they run code a failing unit test ran: the test map id and those failing functions. */
  skipped: { id: string; functions: string[] }[];
  text: string;
};

export type Layer = "unit" | "e2e";
export type RootCauseLink = { failure: string; confidence: "high" | "low"; via: string[] };
/** `failure` is the anchoring unit failure's id; `functions` are those its links share with it, non-shared first. */
export type RootCause = { failure: string; functions: string[]; links: RootCauseLink[] };

export type FlakeReport = { status: "unknown"; reason: string };
export type CoverageInfo = { status: "unknown"; reason: string };

export type TestResult = {
  file: string;
  line: number;
  name: string;
  status: "passed" | "failed" | "skipped";
  /** Set by the core from the adapter that ran the test. */
  layer?: Layer;
  durationMs: number;
  message?: string;
  stack?: string[];
};

export type RunRequest = { root: string; tests: string[]; env: Record<string, string | undefined>; controls: Controls; coverage?: boolean };

// `durationMs` is the run's wall time when the runner reports it; otherwise the reporter sums the tests.
export type RunOutcome = { results: TestResult[]; durationMs?: number; coverage?: TestCoverage[] };

export type RunnerAdapter = {
  name: string;
  layer: Layer;
  detect(root: string): Promise<boolean>;
  run(request: RunRequest): Promise<RunOutcome>;
};

export type Orchestrator = {
  testChanges(request?: TestChangesRequest): Promise<Summary>;
  explain(id: string): Promise<FailureDetail | { status: "unknown"; reason: string }>;
  flakeCheck(id: string): Promise<FlakeReport>;
  coverageFor(file: string): Promise<CoverageInfo>;
};

export class OrchestratorConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrchestratorConfigError";
  }
}

// One test's coverage: the named functions (`file#name`) it ran.
export type TestCoverage = { id: string; file: string; line: number; functions: string[]; layer?: Layer };
