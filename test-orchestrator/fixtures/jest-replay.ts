import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseCoverageDump } from "../json-report.ts";
import type { JestSpawn } from "../jest.ts";

// The fixture app is a tiny Jest project; its report and coverage dump were recorded once from a real run.
export const jestRoot = resolve(import.meta.dirname, "jest-app");
const recordedReport = readFileSync(join(import.meta.dirname, "jest-report.json"), "utf8");
const recordedCoverage = parseCoverageDump(readFileSync(join(import.meta.dirname, "jest-coverage.json"), "utf8"));

// Replay stands in for spawning Jest: the recorded report pointed at this checkout, and the recorded coverage when asked.
export const jestReplay: JestSpawn = async (request) => ({
  report: recordedReport.replaceAll("{{ROOT}}", jestRoot.replaceAll("\\", "/")),
  coverage: request.coverage ? recordedCoverage : undefined,
});
