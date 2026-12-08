import { relative } from "node:path";
import { frameLine, frameworkFrame } from "./frames.ts";
import type { RunOutcome, TestCoverage, TestResult } from "./types.ts";

// The JSON report shape shared by vitest and jest (jest's --json output is the format vitest's json reporter copies).
type AssertionResult = {
  fullName: string;
  status: string;
  duration?: number;
  failureMessages: string[];
  location?: { line: number };
};
type FileResult = { name: string; endTime?: number; status?: string; message?: string; assertionResults: AssertionResult[] };
type JsonReport = { startTime?: number; testResults: FileResult[] };

export const posix = (path: string) => path.replaceAll("\\", "/");

export function parse(reportText: string, root: string, coverage?: TestCoverage[]): RunOutcome {
  const report = JSON.parse(reportText) as JsonReport;
  // Wall time from the report's own clock: run start to the last file's end (covers collection and parallel files).
  const ends = report.testResults.map((file) => file.endTime).filter((end): end is number => typeof end === "number");
  const durationMs = report.startTime !== undefined && ends.length ? Math.max(0, Math.max(...ends) - report.startTime) : undefined;
  const results = report.testResults.flatMap((file): TestResult[] =>
    // A suite that fails to load (syntax error, bad import) has no tests and carries the loader's message; report the file as one failed result so it never reads as passed.
    file.assertionResults.length === 0 && file.status === "failed" && !!file.message
      ? [{ file: posix(relative(root, file.name)), line: 0, name: posix(relative(root, file.name)), status: "failed", durationMs: 0, message: file.message }]
      : file.assertionResults.map((test): TestResult => {
      const raw = test.failureMessages[0];
      const lines = raw?.split("\n");
      const frames = lines?.slice(1).map((line) => line.trim()) ?? [];
      // The message is what the assertion said: everything before the first "at ..." frame line, but always its first line.
      const cut = lines?.findIndex((line) => frameLine.test(line)) ?? -1;
      const message = lines && (cut < 0 ? raw : lines.slice(0, Math.max(cut, 1)).join("\n"));
      const ownLine = frames.map((frame) => lineIn(posix(frame), posix(file.name))).find(Boolean);
      return {
        file: posix(relative(root, file.name)),
        line: ownLine ?? test.location?.line ?? 0,
        name: test.fullName,
        status: test.status === "passed" ? "passed" : test.status === "failed" ? "failed" : "skipped",
        durationMs: test.duration ?? 0,
        message,
        stack: frames.filter((frame) => !frameworkFrame.test(frame)),
      };
    }),
  );
  return { results, durationMs, coverage };
}

// "at <path>:<line>:<col>" -> line, when the frame is in `path`.
export function lineIn(frame: string, path: string): number | undefined {
  const at = frame.indexOf(`${path}:`);
  return at < 0 ? undefined : Number(frame.slice(at + path.length + 1).split(":")[0]) || undefined;
}

// The setup file's dump: JSON lines (one entry per test), or a JSON array as in the recording.
export function parseCoverageDump(text: string): TestCoverage[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  return trimmed.startsWith("[") ? (JSON.parse(trimmed) as TestCoverage[]) : trimmed.split("\n").map((line) => JSON.parse(line) as TestCoverage);
}
