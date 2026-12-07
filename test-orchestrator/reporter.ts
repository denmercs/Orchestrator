import { createHash } from "node:crypto";
import { frameLine, frameworkFrame } from "./frames.ts";
import type { Baseline, FailureDetail, FlakyTest, FailureSummary, Summary, TestResult } from "./types.ts";

// "expected <actual> to be|equal|deeply equal <expected>", with any trailing "// Object.is equality" note dropped.
const comparison = /expected (.+?) to (?:be|equal|deeply equal) (.+?)(?: \/\/ .*)?$/;

// Colour and cursor codes (CSI sequences) from the runner's output.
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
function failuresOf(results: TestResult[], scrub: (text: string) => string): { result: TestResult; summary: FailureSummary }[] {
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
  const details = failuresOf(results, scrub).map(({ result, summary }): FailureDetail => ({
    ...summary,
    message: withoutFrameworkFrames(stripAnsi(result.message ?? "")),
    stack: (result.stack ?? []).map(stripAnsi).filter((frame) => !frameworkFrame.test(frame)),
  }));
  return scrubStrings(details, scrub);
}

const tokensOf = (text: string) => Math.ceil(text.length / 4);
// Cuts by code point, so a cap never splits a surrogate pair (an emoji) in half.
const clip = (value: string, cap: number) => {
  const chars = Array.from(value);
  return chars.length > cap ? `${chars.slice(0, Math.max(0, cap - 1)).join("")}…` : value;
};

// Shortening steps in the order they apply. The links and skipped/flaky-list steps have nothing to shorten yet (S2c, S2e).
// Then each block's expected/actual shrinks to a cap, and last only the FAIL line stays. No step drops a block.
const valueCaps = [80, 40, 20, 10];

type TextOptions = { valueCap?: number; failLinesOnly?: boolean; collapseFlaky?: boolean };

function baselineLine({ base, commit }: Baseline): string {
  return commit ? `Baseline: ${base} @ ${commit.slice(0, 7)}` : `Baseline: unknown (no run on ${base})`;
}

function textOf(total: number, durationMs: number, failures: FailureSummary[], flaky: FlakyTest[], baseline: Baseline, { valueCap = Infinity, failLinesOnly = false, collapseFlaky = false }: TextOptions = {}): string {
  const blocks = failures.map((f) => {
    const head = `FAIL  ${f.file}:${f.line} ${f.name} [${f.id}]${f.baseline ? ` [${f.baseline}]` : ""}`;
    return failLinesOnly ? head : `${head}\n      expected ${clip(f.expected, valueCap)}, got ${clip(f.actual, valueCap)}`;
  });
  const flakyLines = collapseFlaky ? (flaky.length ? [`Flaky: ${flaky.length} (ignored)`] : []) : flaky.map((f) => `FLAKY ${f.testId} ${f.passed}/${f.runs} (ignored)`);
  return [`Ran ${total} tests · ${(durationMs / 1000).toFixed(2)}s`, baselineLine(baseline), ...blocks, ...flakyLines, `Failed: ${failures.length}`].join("\n");
}

// The text, shortened step by step until it fits `tokenBudget` (a missing, zero, negative or non-finite budget does nothing).
function fitText(total: number, durationMs: number, failures: FailureSummary[], flaky: FlakyTest[], baseline: Baseline, tokenBudget?: number): string {
  const full = textOf(total, durationMs, failures, flaky, baseline);
  if (!tokenBudget || !Number.isFinite(tokenBudget) || tokenBudget <= 0 || tokensOf(full) <= tokenBudget) return full;
  const attempts: TextOptions[] = [{ collapseFlaky: true }, ...valueCaps.map((valueCap) => ({ valueCap, collapseFlaky: true })), { failLinesOnly: true, collapseFlaky: true }];
  let text = full;
  for (const attempt of attempts) {
    text = textOf(total, durationMs, failures, flaky, baseline, attempt);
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
  options: { tokenBudget?: number; baseline?: Baseline; baselineFailureIds?: Set<string>; flakyStats?: Map<string, { passed: number; runs: number }> } = {},
): Summary {
  const { baseline = { base: "main", commit: null }, baselineFailureIds, flakyStats } = options;
  // Tags only when a baseline run was found; matched by failure id, so a new assertion on an old test reads [new].
  const tagged = failuresOf(results, scrub).map(({ summary }) =>
    baseline.commit && baselineFailureIds ? { ...summary, baseline: baselineFailureIds.has(summary.id) ? ("pre-existing" as const) : ("new" as const) } : summary,
  );
  // A flaky failure leaves the failures (and the failed count) but stays in the text as a FLAKY line.
  const flaky: FlakyTest[] = [];
  const failures = tagged.filter((f) => {
    const testId = `${f.file} > ${f.name}`;
    const stats = flakyStats?.get(testId);
    if (stats) flaky.push({ testId, ...stats });
    return !stats;
  });
  const durationMs = wallMs ?? results.reduce((sum, result) => sum + result.durationMs, 0);
  const summary: Summary = {
    total: results.length,
    passed: results.filter((result) => result.status === "passed").length,
    failed: failures.length,
    durationMs,
    failures,
    flaky,
    baseline,
    text: "",
  };
  // Scrub the fields first, then build and shorten the text from them, so a cut can never leave half a secret behind.
  const scrubbed = scrubStrings(summary, scrub);
  return { ...scrubbed, text: scrub(fitText(results.length, durationMs, scrubbed.failures, scrubbed.flaky, scrubbed.baseline, options.tokenBudget)) };
}

// Every string the Summary holds, text and fields alike, goes through the scrubber.
function scrubStrings<T>(value: T, scrub: (text: string) => string): T {
  if (typeof value === "string") return scrub(value) as T;
  if (Array.isArray(value)) return value.map((item) => scrubStrings(item, scrub)) as T;
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrubStrings(item, scrub)])) as T;
  return value;
}
