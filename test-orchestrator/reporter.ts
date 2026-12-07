import type { Uncovered } from "./select.ts";
import type { FailureDetail, FailureSummary, Summary, TestResult } from "./types.ts";

// What the run knew beyond the results: the map size, the diff's reach, and a note on why it ran everything.
export type RunInfo = { mapTotal?: number; changedFunctions?: number; uncovered?: Uncovered[]; note?: string };

// "expected <actual> to be|equal|deeply equal <expected>", with any trailing "// Object.is equality" note dropped.
const comparison = /expected (.+?) to (?:be|equal|deeply equal) (.+?)(?: \/\/ .*)?$/;

// Colour and cursor codes (CSI sequences) from the runner's output.
const ansi = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const stripAnsi = (text: string) => text.replace(ansi, "");

function failureOf(result: TestResult, index: number): FailureSummary {
  const firstLine = stripAnsi(result.message ?? "").split("\n")[0];
  const match = comparison.exec(firstLine);
  return {
    id: `f${index + 1}`,
    file: result.file,
    line: result.line,
    name: result.name,
    expected: match ? match[2] : "",
    actual: match ? match[1] : firstLine,
  };
}

// The full, scrubbed record of each failing test, in the same order (and with the same ids) as the Summary.
export function buildDetails(results: TestResult[], scrub: (text: string) => string = (text) => text): FailureDetail[] {
  const details = results
    .filter((result) => result.status === "failed")
    .map((result, index): FailureDetail => ({
      ...failureOf(result, index),
      message: stripAnsi(result.message ?? ""),
      stack: (result.stack ?? []).map(stripAnsi),
    }));
  return scrubStrings(details, scrub);
}

function textOf(total: number, info: Required<Omit<RunInfo, "note">> & { note?: string }, durationMs: number, failures: FailureSummary[]): string {
  const blocks = failures.map((f) => `FAIL  ${f.file}:${f.line} ${f.name}\n      expected ${f.expected}, got ${f.actual}`);
  const uncovered = info.uncovered.map((u) => `UNCOVERED ${u.file}:${u.start}-${u.end} ${u.name} (no test executes this)`);
  const header = `Ran ${total}/${info.mapTotal} tests · ${info.changedFunctions} changed functions · ${(durationMs / 1000).toFixed(2)}s`;
  return [header, ...(info.note ? [info.note] : []), ...uncovered, ...blocks, `Failed: ${failures.length}`].join("\n");
}

export function buildSummary(results: TestResult[], scrub: (text: string) => string = (text) => text, wallMs?: number, info: RunInfo = {}): Summary {
  const failures = results.filter((result) => result.status === "failed").map(failureOf);
  const durationMs = wallMs ?? results.reduce((sum, result) => sum + result.durationMs, 0);
  const full = { mapTotal: info.mapTotal ?? results.length, changedFunctions: info.changedFunctions ?? 0, uncovered: info.uncovered ?? [], note: info.note };
  const summary: Summary = {
    total: results.length,
    passed: results.filter((result) => result.status === "passed").length,
    failed: failures.length,
    durationMs,
    failures,
    mapTotal: full.mapTotal,
    changedFunctions: full.changedFunctions,
    uncovered: full.uncovered,
    text: textOf(results.length, full, durationMs, failures),
  };
  return scrubStrings(summary, scrub);
}

// Every string the Summary holds, text and fields alike, goes through the scrubber.
function scrubStrings<T>(value: T, scrub: (text: string) => string): T {
  if (typeof value === "string") return scrub(value) as T;
  if (Array.isArray(value)) return value.map((item) => scrubStrings(item, scrub)) as T;
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrubStrings(item, scrub)])) as T;
  return value;
}
