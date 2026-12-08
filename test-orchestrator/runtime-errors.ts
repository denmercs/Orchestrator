import type { Controls, TestResult } from "./types.ts";

/** Under `fail`, a passing test that logged console errors or failed requests becomes failed; under `warn` the results are untouched. */
export function applyRuntimeErrors(results: TestResult[], mode: Controls["runtimeErrors"]): TestResult[] {
  if (mode !== "fail") return results;
  return results.map((result) => {
    if (result.status !== "passed" || !result.runtime?.length) return result;
    const first = result.runtime.find((entry) => entry.kind === "CONSOLE") ?? result.runtime[0];
    return { ...result, status: "failed", message: `${first.kind} ${first.text}` };
  });
}
