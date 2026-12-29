import { exploration, toolSteps, type ToolItem } from "./exploration";

// The failing test names in one brief log: null when it has no test summary line (typecheck, lint),
// otherwise the de-duplicated names, [] when it passed.
export function briefTestFailures(output: string): string[] | null {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strips ANSI colour codes
  const lines = output.replace(/\u001b\[[0-9;]*m/g, "").split("\n");
  if (!lines.some((line) => /^(#|ℹ) tests \d+/.test(line))) return null;
  const names: string[] = [];
  let inBlock = false;
  for (const line of lines) {
    const tap = /^\s*not ok \d+ - (.+)$/.exec(line);
    if (tap) names.push(tap[1].trim());
    if (line === "✖ failing tests:") inBlock = true;
    else if (inBlock && line.startsWith("✖ ")) names.push(line.slice(2).replace(/ \([\d.]+ms\)$/, "").trim());
  }
  return [...new Set(names)];
}

// Each `.harness/bin/brief` shell run in a turn that printed a test summary (`# tests N` or
// `ℹ tests N`), as the test names it failed. A passing run is []. Typecheck and lint runs have no
// summary and are skipped, as are commands that don't go through brief. Names come from the
// `not ok N - <name>` lines and the `✖ failing tests:` block that `pickLines` keeps. A failing run
// exits non-zero, which Claude reports as a failed tool call with the output on `error.content`.
export function testRuns(items: readonly ToolItem[]): string[][] {
  return testRunsWithEdits(items).map((run) => run.failures);
}

// One brief test run with the kinds of file edited since the previous run (or the turn's start): `code` is a
// product-code file, `test` a test file or anything under `.harness/`.
// `testFile` is the narrower flag for a test file alone (not `.harness/`), which marks a fail-first run.
export type TestRun = { failures: string[]; code: boolean; test: boolean; testFile?: boolean };

// `testRuns` with edit flags: edit and write steps are read in item order, so each run carries what changed
// since the one before it.
export function testRunsWithEdits(items: readonly ToolItem[]): TestRun[] {
  const runs: TestRun[] = [];
  let since = { code: false, test: false, testFile: false };
  for (const item of items) {
    const failures = briefRunFailures(item);
    if (failures) {
      runs.push({ failures, ...since });
      since = { code: false, test: false, testFile: false };
    } else {
      const touched = editedFiles([item]);
      since = { code: since.code || touched.code, test: since.test || touched.test || touched.harness, testFile: since.testFile || touched.test };
    }
  }
  return runs;
}

function briefRunFailures(item: ToolItem): string[] | null {
  const detail = item.detail;
  if (item.type !== "tool_call" || (item.status !== "completed" && item.status !== "failed") || detail?.type !== "shell") return null;
  const command = detail.command;
  const error = item.error as { content?: unknown } | null | undefined;
  const output = typeof detail.output === "string" ? detail.output : error?.content;
  if (typeof command !== "string" || typeof output !== "string" || !command.includes(".harness/bin/brief")) return null;
  return briefTestFailures(output);
}

// What the turns of a failing-test streak edited: "code" once any turn edited a file that is neither a test nor under
// `.harness/`, else "tests" once any edited a test or `.harness/` file, else "none".
export type FailEdits = "none" | "tests" | "code";

// `ceremony_turns` counts completed turns in a row that edited only `.harness/` files.
export type StuckCounters = { idle_turns: number; fail_tests: string[]; fail_runs: number; ceremony_turns: number; fail_edits: FailEdits };

const FAIL_RUNS = 3;

// What testorch knows about the worktree: ids (`<file> > <full name>`) of flaky tests, and root-cause groups.
export type TestorchView = { flaky: string[]; groups: { cause: string; tests: string[] }[] };

// A bare brief name matches a testorch id when it equals the id, the id's part after the first ` > `, or the tail of it.
function sameTest(name: string, id: string): boolean {
  if (name === id) return true;
  const at = id.indexOf(" > ");
  const rest = at < 0 ? id : id.slice(at + 3);
  // A plain space tail is a guess, so only a multi-word name may use it; a short name like `works` would match too much.
  return name === rest || rest.endsWith(` > ${name}`) || (/\s/.test(name) && rest.endsWith(` ${name}`));
}

// A run's failing names through testorch: a flaky test is dropped, a test in a root-cause group becomes the group's
// cause (once), the rest stay. With no view the names are returned as they are.
export function applyTestorch(names: string[], view: TestorchView | null | undefined): string[] {
  if (!view) return names;
  const out: string[] = [];
  for (const name of names) {
    if (view.flaky.some((id) => sameTest(name, id))) continue;
    const group = view.groups.find((g) => g.tests.some((id) => sameTest(name, id)));
    const label = group ? group.cause : name;
    if (!out.includes(label)) out.push(label);
  }
  return out;
}

// Which check fired: the turn-end ones (`idle`, `fail-tests`, `ceremony`) and the mid-turn ones
// (`mid-idle`, `mid-fail`, `long-run`).
export type StuckSignal = "idle" | "fail-tests" | "ceremony" | "mid-idle" | "mid-fail" | "long-run";

// What the person would call each signal, for the Stuck card and the message to the agent.
export const PLAIN_SIGNAL: Record<StuckSignal, string> = {
  idle: "no edits for a while",
  "fail-tests": "repeated failing test runs",
  ceremony: "turns that edited only .harness files",
  "mid-idle": "no edits mid-turn",
  "mid-fail": "repeated failing test runs mid-turn",
  "long-run": "a command that ran over an hour",
};

// An acknowledged signal covers its family: the turn-end and mid-turn names of a test failure, or of
// no edits. Ceremony and a long run cover only themselves.
const FAMILY: Record<StuckSignal, StuckSignal[]> = {
  "fail-tests": ["fail-tests", "mid-fail"],
  "mid-fail": ["fail-tests", "mid-fail"],
  idle: ["idle", "mid-idle"],
  "mid-idle": ["idle", "mid-idle"],
  ceremony: ["ceremony"],
  "long-run": ["long-run"],
};
const acked = (ack: StuckSignal | null | undefined, signal: StuckSignal) => ack != null && FAMILY[ack].includes(signal);

// The shared-failure streak: each run's failing names fold into the carried streak. A pass resets it;
// a run sharing no name with the streak, or one after a code edit, restarts it at that run. `restarted` is true
// when either happened during the fold, so the streak left standing began inside these runs rather than carrying
// on from before. `fail_edits` is what was edited between the streak's runs (after its first), so a code edit
// shows only when carried in.
function foldRuns(
  streak: { fail_tests: string[]; fail_runs: number; fail_edits?: FailEdits },
  runs: readonly TestRun[],
  testorch: TestorchView | null = null,
): { fail_tests: string[]; fail_runs: number; fail_edits: FailEdits; restarted: boolean } {
  let { fail_tests, fail_runs } = streak;
  let fail_edits: FailEdits = fail_runs === 0 ? "none" : streak.fail_edits ?? "none";
  let restarted = false;
  // Edits seen in skipped flaky-only runs, merged into the next run that counts.
  let skipped = { code: false, test: false, testFile: false };
  for (const original of runs) {
    const names = applyTestorch(original.failures, testorch);
    // A run that failed only on flaky tests neither extends nor resets the streak, but its edits still happened.
    if (names.length === 0 && original.failures.length > 0) {
      skipped = { code: skipped.code || original.code, test: skipped.test || original.test, testFile: skipped.testFile || !!original.testFile };
      continue;
    }
    const run = { ...original, code: original.code || skipped.code, test: original.test || skipped.test, testFile: !!original.testFile || skipped.testFile };
    skipped = { code: false, test: false, testFile: false };
    if (names.length === 0) {
      fail_tests = [];
      fail_runs = 0;
      fail_edits = "none";
      restarted = true;
      continue;
    }
    // A streak at 0 with names is pending (a fail-first run held them): shared names count from there.
    const pending = fail_runs === 0 && fail_tests.length > 0;
    const shared = (fail_runs === 0 && !pending) || run.code ? [] : fail_tests.filter((name) => names.includes(name));
    if (shared.length === 0 && run.testFile && !run.code) {
      // Fail-first: a test file changed, no code did, and the names are new. Hold them without counting.
      fail_tests = names;
      fail_runs = 0;
      fail_edits = "none";
      restarted = true;
    } else if (shared.length === 0) {
      fail_tests = names;
      fail_runs = 1;
      fail_edits = "none";
      restarted = true;
    } else {
      fail_tests = shared;
      fail_runs += 1;
      if (run.test && RANK[fail_edits] < RANK.tests) fail_edits = "tests";
    }
  }
  return { fail_tests, fail_runs, fail_edits, restarted };
}

function failEvidence(fail_tests: string[], fail_runs: number, fail_edits: FailEdits = "code"): string | null {
  if (fail_runs < FAIL_RUNS || fail_tests.length === 0) return null;
  const more = fail_tests.length > 1 ? ` (+${fail_tests.length - 1} more)` : "";
  const head = `${fail_tests[0]} failed ${fail_runs} test runs in a row`;
  if (fail_edits === "tests") return `${head}${more}, and only tests or .harness files changed between them, not the code under test`;
  return `${head} with no code change between them${more}`;
}

export const inHarness = (path: string) => path.split(/[\\/]/).includes(".harness");
export const isTestFile = (path: string) => /\.(test|spec)\.[^\\/]+$/.test(path) || /(^|[\\/])(test|__tests__)[\\/]/.test(path);

// Which kinds of file a turn's edits and writes touched: product code (neither a test nor under
// `.harness/`), a test file, or a file under `.harness/`.
function editedFiles(items: readonly ToolItem[]): { code: boolean; test: boolean; harness: boolean } {
  const touched = { code: false, test: false, harness: false };
  for (const step of toolSteps(items)) {
    if (step.kind !== "edit" && step.kind !== "write") continue;
    for (const path of step.paths) {
      if (inHarness(path)) touched.harness = true;
      else if (isTestFile(path)) touched.test = true;
      else touched.code = true;
    }
  }
  return touched;
}

// The disk version of `testRunsWithEdits` (`.harness/` edits are not in `files`, so mid-turn `test` never reflects them): each log run (failing names, log mtime) gets the kinds of file edited in
// the interval after the previous run's mtime (`sinceMs` for the first) up to its own. `files` are the changed
// paths outside `.harness/` with their latest mtime; a test file sets `test` and `testFile`, any other `code`.
export function runEdits(
  runs: readonly { failures: string[]; mtimeMs: number }[],
  files: readonly { path: string; mtimeMs: number }[],
  sinceMs: number,
): TestRun[] {
  let from = sinceMs;
  return runs.map((run) => {
    const lo = from;
    from = run.mtimeMs;
    const inRun = files.filter((file) => file.mtimeMs > lo && file.mtimeMs <= run.mtimeMs);
    const testFile = inRun.some((file) => isTestFile(file.path));
    return { failures: run.failures, code: inRun.some((file) => !isTestFile(file.path)), test: testFile, testFile };
  });
}

// Whether a product-code file changed after `ms` (the last run's time). `runEdits` only sees a file's latest
// mtime, so an edit made after the last run is not in any run's interval; it restarts the streak, which
// `midTurnCheck` takes as `codeSinceLastRun`.
export function codeEditedAfter(files: readonly { path: string; mtimeMs: number }[], ms: number): boolean {
  return files.some((file) => file.mtimeMs > ms && !isTestFile(file.path));
}

const RANK: Record<FailEdits, number> = { none: 0, tests: 1, code: 2 };

// Steps that legitimately write only `.harness/` files over several turns: the ceremony signal skips them.
const CEREMONY_EXEMPT = new Set(["plan", "diagnose"]);

// One completed turn's items against the story's carried counters: the next counters, and the
// evidence the step is stuck (null when it is not). Idle turns count on Implement only and not for
// subagent parents; the fail streak counts on every step. A failing test is named before idleness, and ceremony turns before idleness (a `.harness`-only turn bumps both on Implement, and ceremony says what it did).
// Two more signals run on every step but Plan and Diagnose: ceremony turns (`stuckTurns` completed
// turns in a row that edit only `.harness/` files; a turn with no edits neither counts nor resets,
// and an edit outside `.harness/` resets) and checks instead of a fix (the fail streak, whose turns
// all edited only tests or `.harness/` files, which the evidence says).
export function stuckCheck(
  counters: StuckCounters,
  items: readonly ToolItem[],
  { step, subagents, stuckTurns, ack, testorch }: { step: string | null; subagents: boolean; stuckTurns: number; ack?: StuckSignal | null; testorch?: TestorchView | null },
): { counters: StuckCounters; evidence: string | null; signal: StuckSignal | null } {
  let { idle_turns, fail_tests, fail_runs, ceremony_turns, fail_edits } = counters;
  if (step === "implement" && !subagents) {
    idle_turns = exploration(toolSteps(items), { step }).edited ? 0 : idle_turns + 1;
  }
  const edited = editedFiles(items);
  ({ fail_tests, fail_runs, fail_edits } = foldRuns({ fail_tests, fail_runs, fail_edits }, testRunsWithEdits(items), testorch));
  if (edited.code || edited.test) ceremony_turns = 0;
  else if (edited.harness) ceremony_turns += 1;
  let evidence = acked(ack, "fail-tests") ? null : failEvidence(fail_tests, fail_runs, fail_edits);
  let signal: StuckSignal | null = evidence === null ? null : "fail-tests";
  if (evidence === null && !acked(ack, "ceremony") && !CEREMONY_EXEMPT.has(step ?? "") && ceremony_turns >= stuckTurns) {
    evidence = `${ceremony_turns} turns in a row edited only .harness files`;
    signal = "ceremony";
  }
  if (evidence === null && !acked(ack, "idle") && step === "implement" && !subagents && idle_turns >= stuckTurns) {
    evidence = `no file edits in ${idle_turns} turns`;
    signal = "idle";
  }
  return { counters: { idle_turns, fail_tests, fail_runs, ceremony_turns, fail_edits }, evidence, signal };
}

export const MID_TURN_IDLE_MS = 20 * 60_000;

// Past this a running command no longer counts as activity: a brief run reads as idle again, and a
// tool call still going is stuck.
export const RUN_CAP_MS = 60 * 60_000;

export type TimelineEntry = { item: ToolItem; timestamp: string; turnId?: string };

// When the oldest tool call still running in the turn started, from a page of timeline entries (a
// running call's entry keeps its start time). Null when none is running. Entries from another turn
// are skipped.
export function toolRunningSince(entries: readonly TimelineEntry[], turnId: string): number | null {
  let since: number | null = null;
  for (const entry of entries) {
    if (entry.item?.type !== "tool_call" || entry.item.status !== "running") continue;
    if (entry.turnId !== undefined && entry.turnId !== turnId) continue;
    const ms = Date.parse(entry.timestamp);
    if (!Number.isNaN(ms) && (since === null || ms < since)) since = ms;
  }
  return since;
}

export type MidTurn = { fingerprint: string | null; changed: string | null };

// The running turn's progress read from disk: the test runs since the turn started (failing names,
// [] = pass), the worktree fingerprint now (null = unknown) and the carried fingerprint state.
// Returns the next state, the stuck evidence (null when none), whether the step made progress
// (a passing last run or a changed fingerprint, with no evidence) and whether to block and interrupt
// now. A failing test is named before idleness; idleness counts on Implement only and not for
// subagent parents. A brief run still going (`testRunning`) or a tool call running under RUN_CAP_MS
// (`toolRunningSinceMs`, null = unknown) isn't idle, and the last finished run (`lastRunMs`, pass or
// fail) restarts the idle clock. A call past the cap is stuck inside it, where a steer can't land, so
// it skips the nudge (`interrupt`).
export function midTurnCheck({ runs, codeSinceLastRun, fingerprint, now, mid, step, subagents, testRunning, lastRunMs, toolRunningSinceMs, ack, testorch }: {
  runs: readonly (string[] | TestRun)[];
  codeSinceLastRun?: boolean;
  fingerprint: string | null;
  now: number;
  mid: MidTurn;
  step: string | null;
  subagents: boolean;
  testRunning: boolean;
  lastRunMs: number | null;
  toolRunningSinceMs: number | null;
  ack?: StuckSignal | null;
  testorch?: TestorchView | null;
}): { mid: MidTurn; evidence: string | null; signal: StuckSignal | null; progressed: boolean; interrupt: boolean } {
  const folded = runs.map((run): TestRun => (Array.isArray(run) ? { failures: run, code: false, test: false } : run));
  const folded0 = foldRuns({ fail_tests: [], fail_runs: 0 }, folded, testorch);
  // A code edit after the last run restarts the streak, as it would at the next red.
  const streak = codeSinceLastRun ? { fail_tests: [], fail_runs: 0, fail_edits: "none" as FailEdits } : folded0;
  let progressed = folded.length > 0 && folded[folded.length - 1].failures.length === 0;
  let next = mid;
  if (fingerprint !== null && fingerprint !== mid.fingerprint) {
    next = { fingerprint, changed: new Date(now).toISOString() };
    if (mid.fingerprint !== null) progressed = true;
  }
  const idleWatch = step === "implement" && !subagents;
  if (idleWatch && !acked(ack, "long-run") && toolRunningSinceMs !== null && now - toolRunningSinceMs >= RUN_CAP_MS) {
    return { mid: next, evidence: `one command running over ${RUN_CAP_MS / 60_000} minutes`, signal: "long-run", progressed: false, interrupt: true };
  }
  const running = testRunning || toolRunningSinceMs !== null;
  let evidence = acked(ack, "mid-fail") ? null : failEvidence(streak.fail_tests, streak.fail_runs, streak.fail_edits);
  let signal: StuckSignal | null = evidence === null ? null : "mid-fail";
  const activeMs = Math.max(Date.parse(next.changed ?? ""), lastRunMs ?? -Infinity);
  if (evidence === null && !acked(ack, "mid-idle") && fingerprint !== null && idleWatch && next.changed !== null
    && fingerprint === mid.fingerprint && !running && now - activeMs >= MID_TURN_IDLE_MS) {
    evidence = `no file edits in ${MID_TURN_IDLE_MS / 60_000} minutes`;
    signal = "mid-idle";
  }
  // As at a turn end, an edit doesn't excuse a test that keeps failing.
  return { mid: next, evidence, signal, progressed: progressed && evidence === null, interrupt: false };
}
