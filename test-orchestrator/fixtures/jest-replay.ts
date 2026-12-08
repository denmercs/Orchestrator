import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createOrchestrator } from "../core.ts";
import type { RunnerAdapter, RunRequest, TestCoverage } from "../types.ts";
import { parseCoverageDump } from "../vitest.ts";
import { env, fakeGit, tempDir } from "./replay.ts";

// The fixture app is a tiny Jest project; its report and coverage dump were recorded once from a real run.
export const jestRoot = resolve(import.meta.dirname, "jest-app");
const recordedReport = readFileSync(join(import.meta.dirname, "jest-report.json"), "utf8");
const recordedCoverage = parseCoverageDump(readFileSync(join(import.meta.dirname, "jest-coverage.json"), "utf8"));

export type JestSpawn = (request: RunRequest) => Promise<{ report: string; coverage?: TestCoverage[] }>;

// Replay stands in for spawning Jest: the recorded report pointed at this checkout, and the recorded coverage when asked.
export const jestReplay: JestSpawn = async (request) => ({
  report: recordedReport.replaceAll("{{ROOT}}", jestRoot.replaceAll("\\", "/")),
  coverage: request.coverage ? recordedCoverage : undefined,
});

// An orchestrator over the Jest fixture. `makeAdapter` builds the Jest adapter around a spawn, e.g. `(spawn) => jestAdapter({ spawn })`.
export const jestOrchestrator = (makeAdapter: (spawn: JestSpawn) => RunnerAdapter, dataDir: string = tempDir()) =>
  createOrchestrator({ root: jestRoot, dataDir, adapters: [makeAdapter(jestReplay)], env, git: fakeGit() });
