import { controlsLine } from "./controls.ts";
import type { Controls, FailureDetail, FailureSummary, Summary, TestResult } from "./types.ts";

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

function textOf(total: number, durationMs: number, failures: FailureSummary[], controls: Controls): string {
  const blocks = failures.map((f) => `FAIL  ${f.file}:${f.line} ${f.name}\n      expected ${f.expected}, got ${f.actual}`);
  return [`Ran ${total} tests · ${(durationMs / 1000).toFixed(2)}s`, controlsLine(controls), ...blocks, `Failed: ${failures.length}`].join("\n");
}

export function buildSummary(results: TestResult[], scrub: (text: string) => string = (text) => text, wallMs: number | undefined, controls: Controls): Summary {
  const failures = results.filter((result) => result.status === "failed").map(failureOf);
  const durationMs = wallMs ?? results.reduce((sum, result) => sum + result.durationMs, 0);
  const summary: Summary = {
    total: results.length,
    passed: results.filter((result) => result.status === "passed").length,
    failed: failures.length,
    durationMs,
    failures,
    controls,
    text: textOf(results.length, durationMs, failures, controls),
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
