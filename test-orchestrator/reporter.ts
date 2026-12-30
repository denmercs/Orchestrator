import { createHash } from "node:crypto";
import { controlsLine, defaultControls } from "./controls.ts";
import { frameLine, frameworkFrame } from "./frames.ts";
import type { Uncovered } from "./select.ts";
import type { Baseline, Controls, CoveredFunction, FailureDetail, FailureSummary, FlakyTest, Layer, RootCause, RuntimeWarning, Summary, TestResult } from "./types.ts";

// What the run knew beyond the results: the map size, the diff's reach, and a note on why it ran everything.
export type RunInfo = { mapTotal?: number; changedFunctions?: number; uncovered?: Uncovered[]; rootCauses?: RootCause[]; platformOnly?: Summary["platformOnly"]; notClaimed?: Summary["notClaimed"]; skipped?: Summary["skipped"]; notTested?: Summary["notTested"]; devicePins?: Summary["devicePins"]; notRun?: Summary["notRun"]; note?: string };

// "expected <actual> to be|equal|deeply equal <expected>", with any trailing "// Object.is equality" note dropped.
const comparison = /expected (.+?) to (?:be|equal|deeply equal) (.+?)(?: \/\/ .*)?$/;

// Colour and cursor codes (CSI sequences) from the runner's output.
// biome-ignore lint/suspicious/noControlCharactersInRegex: strips ANSI colour codes
const ansi = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const stripAnsi = (text: string) => text.replace(ansi, "");

// The message's first line without colour, a trailing "// note" and extra spaces: what makes one assertion differ from another.
const assertionLine = (message: string | undefined) =>
  stripAnsi(message ?? "").split("\n")[0].replace(/ \/\/ .*$/, "").replace(/\s+/g, " ").trim();

// Frame lines from the framework or runtime, kept out of a failure's message and stack as a guard.
const withoutFrameworkFrames = (text: string) =>
  text.split("\n").filter((line) => !(frameLine.test(line) && frameworkFrame.test(line))).join("\n");

// "f" + 8 hex chars over file, name and the scrubbed assertion line: the same failure keeps its id across runs.
function failureId(result: TestResult, scrub: (text: string) => string): string {
  const hash = createHash("sha256").update([result.file, result.name, scrub(assertionLine(result.message))].join("\n"));
  return `f${hash.digest("hex").slice(0, 8)}`;
}

function failureOf(result: TestResult, id: string): FailureSummary {
  const firstLine = stripAnsi(result.message ?? "").split("\n")[0];
  const match = comparison.exec(firstLine);
  return {
    id,
    file: result.file,
    line: result.line,
    name: result.name,
    expected: match ? match[2] : "",
    actual: match ? match[1] : firstLine,
  };
}

// Failing tests with their ids; a repeat of the same id within one run gets -2, -3.
export function failuresOf(results: TestResult[], scrub: (text: string) => string): { result: TestResult; summary: FailureSummary }[] {
  const seen = new Map<string, number>();
  return results
    .filter((result) => result.status === "failed")
    .map((result) => {
      const base = failureId(result, scrub);
      const count = (seen.get(base) ?? 0) + 1;
      seen.set(base, count);
      return { result, summary: failureOf(result, count > 1 ? `${base}-${count}` : base) };
    });
}

// The full, scrubbed record of each failing test, in the same order (and with the same ids) as the Summary.
export function buildDetails(results: TestResult[], scrub: (text: string) => string = (text) => text): FailureDetail[] {
  const details = failuresOf(results, scrub).map(({ result, summary }): FailureDetail => {
    const message = withoutFrameworkFrames(stripAnsi(result.message ?? ""));
    const stack = (result.stack ?? []).map(stripAnsi).filter((frame) => !frameworkFrame.test(frame));
    return { ...summary, message, stack, text: detailText(message, stack) };
  });
  return scrubStrings(details, scrub);
}

// "w" + 8 hex chars over file, name, kind and the scrubbed first entry; a repeat within one run gets -2, -3.
// A warning on a failing test also names that test's failure id.
function warningsOf(results: TestResult[], failures: { result: TestResult; summary: FailureSummary }[], scrub: (text: string) => string): RuntimeWarning[] {
  const seen = new Map<string, number>();
  const failureOfResult = new Map(failures.map(({ result, summary }) => [result, summary.id]));
  return results.flatMap((result) =>
    (["CONSOLE", "NETWORK"] as const).flatMap((kind) => {
      const entries = (result.runtime ?? []).filter((e) => e.kind === kind).map((e) => scrub(stripAnsi(e.text)));
      if (!entries.length) return [];
      const hash = createHash("sha256").update([result.file, result.name, kind, entries[0]].join("\n")).digest("hex").slice(0, 8);
      const base = `w${hash}`;
      const count = (seen.get(base) ?? 0) + 1;
      seen.set(base, count);
      const failure = failureOfResult.get(result);
      return [{ id: count > 1 ? `${base}-${count}` : base, kind, file: result.file, line: result.line, name: result.name, entries, ...(failure ? { failure } : {}) }];
    }),
  );
}

const warningLine = (w: RuntimeWarning, valueCap: number) => {
  const n = w.entries.length;
  const what = w.kind === "CONSOLE" ? (n === 1 ? "1 error" : `${n} errors`) : n === 1 ? "1 request" : `${n} requests`;
  return `${w.kind}  ${w.file}:${w.line} ${w.name} [${w.id}] ${what}: ${clip(w.entries[0].split("\n")[0], valueCap)}`;
};

const tokensOf = (text: string) => Math.ceil(text.length / 4);
// Cuts by code point, so a cap never splits a surrogate pair (an emoji) in half.
const clip = (value: string, cap: number) => {
  const chars = Array.from(value);
  return chars.length > cap ? `${chars.slice(0, Math.max(0, cap - 1)).join("")}…` : value;
};

// Shortening steps in the order they apply: first low-confidence links lose their file, line and name (the id stays),
// then (collapseNoise) the FLAKY lines collapse to one `Flaky: N (ignored)` line and the CONSOLE/NETWORK warning lines to one `Runtime: N CONSOLE, M NETWORK (warnings)` line. Then each block's expected/actual shrinks to a cap, and last only the FAIL line stays.
// No step drops a block, and none drops the header, the Runtime line, the Pinned line, the Baseline line, the no-map note, a NOT TESTED or NOT RUN line or an UNCOVERED line.
const valueCaps = [80, 40, 20, 10];

type TextOptions = { valueCap?: number; failLinesOnly?: boolean; shortLowLinks?: boolean; collapseNoise?: boolean };
type TextInput = {
  total: number;
  durationMs: number;
  failures: FailureSummary[];
  rootCauses: RootCause[];
  platformOnly: NonNullable<Summary["platformOnly"]>;
  notClaimed: NonNullable<Summary["notClaimed"]>;
  controls: Controls;
  /** True when any result ran in the e2e layer, so the Pinned line adds the e2e values. */
  e2e: boolean;
  flaky: FlakyTest[];
  warnings: RuntimeWarning[];
  baseline: Baseline;
  info: Required<Omit<RunInfo, "note">> & { note?: string };
};

function baselineLine({ base, commit }: Baseline): string {
  return commit ? `Baseline: ${base} @ ${commit.slice(0, 7)}` : `Baseline: unknown (no run on ${base})`;
}

function textOf(
  { total, durationMs, failures, rootCauses, platformOnly, notClaimed, controls, e2e, flaky, warnings, baseline, info }: TextInput,
  { valueCap = Infinity, failLinesOnly = false, shortLowLinks = false, collapseNoise = false }: TextOptions = {},
): string {
  const header = `Ran ${total}/${info.mapTotal} tests · ${info.changedFunctions} changed functions · ${(durationMs / 1000).toFixed(2)}s`;
  const byId = new Map(failures.map((f) => [f.id, f]));
  const causeOf = new Map(rootCauses.map((c) => [c.failure, c]));
  const platformOnlyOf = new Map(platformOnly.map((p) => [p.failure, p]));
  const notClaimedOf = new Map(notClaimed.map((n) => [n.failure, n]));
  const explained = new Set(rootCauses.flatMap((c) => c.links.map((l) => l.failure)));
  // Warning lines go under their test's FAIL block when it prints one; the rest get their own block after the failure blocks.
  const placed = new Set(failures.filter((f) => !explained.has(f.id)).map((f) => f.id));
  const warningsUnder = (id: string) => (collapseNoise ? [] : warnings.filter((w) => w.failure === id).map((w) => `      ${warningLine(w, valueCap)}`));
  const failBlock = (f: FailureSummary) => {
    const head = `FAIL  ${f.file}:${f.line} ${f.name} [${f.id}]${f.baseline ? ` [${f.baseline}]` : ""}`;
    return [failLinesOnly ? head : `${head}\n      expected ${clip(f.expected, valueCap)}, got ${clip(f.actual, valueCap)}`, ...warningsUnder(f.id)].join("\n");
  };
  // A linked failure prints only as an explains line under its root cause, which sits at the unit failure's position.
  const blocks = failures.filter((f) => !explained.has(f.id)).map((f) => {
    const cause = causeOf.get(f.id);
    if (!cause) {
      const only = platformOnlyOf.get(f.id);
      if (only) return `PLATFORM ONLY ${only.platform}  flow ${only.flow} (passed on ${only.passed.join(", ")})\n${failBlock(f)}`;
      const note = notClaimedOf.get(f.id);
      return note ? `${failBlock(f)}\nflow ${note.flow}: ${note.notTested.join(", ")} not tested, no platform-only claim` : failBlock(f);
    }
    const explains = cause.links.map((l) => {
      const e = byId.get(l.failure);
      if (!e) throw new Error(`failure ${l.failure} is missing`);
      const tag = e.baseline ? ` [${e.baseline}]` : "";
      if (shortLowLinks && l.confidence === "low") return `  explains (low) [${e.id}]${tag}`;
      return `  explains (${l.confidence}) ${e.file}:${e.line} ${e.name} [${e.id}]${tag}`;
    });
    const title = cause.flow ? `flow ${cause.flow} (no code link)` : cause.functions.join(", ");
    // [pre-existing] only when the anchor and every link were already failing at the base.
    const allOld = [f.id, ...cause.links.map((l) => l.failure)].every((id) => byId.get(id)?.baseline === "pre-existing");
    return [`ROOT CAUSE  ${title}${allOld ? " [pre-existing]" : ""}`, failBlock(f), ...explains].join("\n");
  });
  const loose = warnings.filter((w) => !w.failure || !placed.has(w.failure));
  const runtimeLines = collapseNoise
    ? warnings.length ? [`Runtime: ${warnings.filter((w) => w.kind === "CONSOLE").length} CONSOLE, ${warnings.filter((w) => w.kind === "NETWORK").length} NETWORK (warnings)`] : []
    : loose.map((w) => warningLine(w, valueCap));
  const uncovered = info.uncovered.map((u) => `UNCOVERED ${u.file}:${u.start}-${u.end} ${u.name} (no test executes this)`);
  const flakyLines = collapseNoise ? (flaky.length ? [`Flaky: ${flaky.length} (ignored)`] : []) : flaky.map((f) => `FLAKY ${f.testId} ${f.passed}/${f.runs} (ignored)`);
  const notTested = info.notTested.map((n) => `NOT TESTED ${n.platform}: ${n.reason}`);
  const devicePins = (info.devicePins ?? []).map((d) => `Pinned on ${d.platform}: ${d.pins.join(" · ")}`);
  const notRun = info.notRun.map((file) => `NOT RUN ${file}: no unit runner lists it`);
  const skipped = info.skipped.length ? [`SKIPPED ${info.skipped.length} e2e (depend on failing code)`] : [];
  return [header, controlsLine(controls, e2e), ...devicePins, ...(info.note ? [info.note] : []), baselineLine(baseline), ...blocks, ...runtimeLines, ...skipped, ...notTested, ...notRun, ...uncovered, ...flakyLines, `Failed: ${failures.length}`].join("\n");
}

// The text, shortened step by step until it fits `tokenBudget` (a missing, zero, negative or non-finite budget does nothing).
function fitText(input: TextInput, tokenBudget?: number): string {
  const full = textOf(input);
  if (!tokenBudget || !Number.isFinite(tokenBudget) || tokenBudget <= 0 || tokensOf(full) <= tokenBudget) return full;
  const short = { shortLowLinks: true, collapseNoise: true };
  const attempts: TextOptions[] = [{ shortLowLinks: true }, short, ...valueCaps.map((valueCap) => ({ ...short, valueCap })), { ...short, failLinesOnly: true }];
  let text = full;
  for (const attempt of attempts) {
    text = textOf(input, attempt);
    if (tokensOf(text) <= tokenBudget) return text;
  }
  // The count covers the Over budget line too (its own digits can change the length, so settle it in a few passes).
  const withNote = (n: number) => `${text}\nOver budget: ~${n} tokens (budget ${tokenBudget}); explain(id) has the detail`;
  let n = tokensOf(text);
  for (let i = 0; i < 3 && tokensOf(withNote(n)) !== n; i++) n = tokensOf(withNote(n));
  return withNote(n);
}

export function buildSummary(
  results: TestResult[],
  scrub: (text: string) => string = (text) => text,
  wallMs?: number,
  options: RunInfo & {
    tokenBudget?: number;
    controls?: Controls;
    baseline?: Baseline;
    baselineFailureIds?: Set<string>;
    flakyStats?: Map<string, { passed: number; runs: number }>;
  } = {},
): Summary {
  const { baseline = { base: "main", commit: null }, baselineFailureIds, flakyStats } = options;
  // Tags only when a baseline run was found; matched by failure id, so a new assertion on an old test reads [new].
  const failed = failuresOf(results, scrub);
  const tagged = failed.map(({ summary }) =>
    baseline.commit && baselineFailureIds ? { ...summary, baseline: baselineFailureIds.has(summary.id) ? ("pre-existing" as const) : ("new" as const) } : summary,
  );
  // A flaky failure leaves the failures (and the failed count) but stays in the text as a FLAKY line.
  const flaky: FlakyTest[] = [...(flakyStats ?? [])].map(([testId, stats]) => ({ testId, ...stats }));
  const failures = tagged.filter((f) => !flakyStats?.has(`${f.file} > ${f.name}`));
  const controls = options.controls ?? defaultControls;
  const durationMs = wallMs ?? results.reduce((sum, result) => sum + result.durationMs, 0);
  const full = { mapTotal: options.mapTotal ?? results.length, changedFunctions: options.changedFunctions ?? 0, uncovered: options.uncovered ?? [], rootCauses: options.rootCauses ?? [], platformOnly: options.platformOnly ?? [], notClaimed: options.notClaimed ?? [], skipped: options.skipped ?? [], notTested: options.notTested ?? [], devicePins: options.devicePins ?? [], notRun: options.notRun ?? [], note: options.note };
  const summary: Summary = {
    total: results.length,
    passed: results.filter((result) => result.status === "passed").length,
    failed: failures.length,
    durationMs,
    failures,
    mapTotal: full.mapTotal,
    changedFunctions: full.changedFunctions,
    uncovered: full.uncovered,
    rootCauses: full.rootCauses,
    platformOnly: full.platformOnly,
    notClaimed: full.notClaimed,
    skipped: full.skipped,
    notTested: full.notTested,
    devicePins: full.devicePins,
    notRun: full.notRun,
    controls,
    flaky,
    runtimeWarnings: warningsOf(results, failed, scrub),
    baseline,
    text: "",
  };
  // Scrub the fields first, then build and shorten the text from them, so a cut can never leave half a secret behind.
  const scrubbed = scrubStrings(summary, scrub);
  const input = {
    total: results.length,
    durationMs,
    failures: scrubbed.failures,
    controls,
    e2e: results.some((r) => r.layer === "e2e"),
    rootCauses: scrubbed.rootCauses,
    platformOnly: scrubbed.platformOnly ?? [],
    notClaimed: scrubbed.notClaimed ?? [],
    flaky: scrubbed.flaky,
    warnings: scrubbed.runtimeWarnings ?? [],
    baseline: scrubbed.baseline,
    info: { ...full, uncovered: scrubbed.uncovered, notTested: scrubbed.notTested, devicePins: scrubbed.devicePins ?? [], notRun: scrubbed.notRun },
  };
  return { ...scrubbed, text: scrub(fitText(input, options.tokenBudget)) };
}

// Every string the Summary holds, text and fields alike, goes through the scrubber.
export function scrubStrings<T>(value: T, scrub: (text: string) => string): T {
  if (typeof value === "string") return scrub(value) as T;
  if (Array.isArray(value)) return value.map((item) => scrubStrings(item, scrub)) as T;
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrubStrings(item, scrub)])) as T;
  return value;
}

/** One line per function: `file#name start-end  ← N tests: id (layer), ...`, or `UNCOVERED` when no test runs it. */
export function coverageText(file: string, functions: CoveredFunction[], scrub: (text: string) => string = (text) => text): string {
  const lines = functions.map(({ name, start, end, tests }) => {
    const head = `${file}#${name} ${start}-${end}`;
    if (!tests.length) return `${head}  UNCOVERED`;
    const list = tests.map((t) => (t.layer ? `${t.id} (${t.layer})` : t.id)).join(", ");
    return `${head}  ← ${tests.length} ${tests.length === 1 ? "test" : "tests"}: ${list}`;
  });
  return scrub(lines.join("\n"));
}

/** The text of an explained failure: the message, then the kept stack frames. */
export function detailText(message: string, stack: string[]): string {
  return [message, ...stack].join("\n");
}

/** The text of a flake check: `<testId> passed p/n (s shuffled)`, or the reason when unknown. An e2e test says it ran in file order only (Playwright has no seeded shuffle). */
export function flakeText(testId: string, report: { status: "ok"; passed: number; runs: number; shuffled: number } | { status: "unknown"; reason: string }, layer: Layer = "unit"): string {
  if (report.status !== "ok") return report.reason;
  const how = layer === "e2e" ? "in file order only: Playwright has no seeded shuffle" : `${report.shuffled} shuffled`;
  return `${testId} passed ${report.passed}/${report.runs} (${how})`;
}
