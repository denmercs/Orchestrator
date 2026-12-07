// The orchestrator's public shapes: the four calls, what they return, and the runner seam.

export type TestChangesRequest = { tests?: string[]; controls?: Record<string, unknown>; tokenBudget?: number };

export type FailureSummary = {
  id: string;
  file: string;
  line: number;
  name: string;
  expected: string;
  actual: string;
  baseline?: "new" | "pre-existing";
};

export type FailureDetail = FailureSummary & { message: string; stack: string[] };

export type Summary = {
  total: number;
  passed: number;
  failed: number;
  durationMs: number;
  failures: FailureSummary[];
  flaky: FlakyTest[];
  baseline: Baseline;
  text: string;
};

// A failing test that also passed at the same code hash. passed / runs counts the last 20 runs there, this run included.
export type FlakyTest = { testId: string; passed: number; runs: number };

// The main-branch run failures are compared with. commit is null when no clean run on the base was found.
export type Baseline = { base: string; commit: string | null };

// passed = runs in which the target test passed, out of runs; shuffled of those ran in Vitest's shuffled order.
export type FlakeReport = { status: "ok"; passed: number; runs: number; shuffled: number } | { status: "unknown"; reason: string };
export type CoverageInfo = { status: "unknown"; reason: string };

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

export type TestResult = {
  file: string;
  line: number;
  name: string;
  status: "passed" | "failed" | "skipped";
  durationMs: number;
  message?: string;
  stack?: string[];
};

export type RunRequest = {
  root: string;
  tests: string[];
  env: Record<string, string | undefined>;
  testNamePattern?: string;
  shuffleSeed?: number;
};

// `durationMs` is the run's wall time when the runner reports it; otherwise the reporter sums the tests.
export type RunOutcome = { results: TestResult[]; durationMs?: number };

export type RunnerAdapter = {
  name: string;
  detect(root: string): Promise<boolean>;
  run(request: RunRequest): Promise<RunOutcome>;
};

export type Orchestrator = {
  testChanges(request?: TestChangesRequest): Promise<Summary>;
  explain(id: string): Promise<FailureDetail | { status: "unknown"; reason: string }>;
  flakeCheck(id: string, runs?: number): Promise<FlakeReport>;
  coverageFor(file: string): Promise<CoverageInfo>;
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
