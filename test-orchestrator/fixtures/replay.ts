import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after } from "node:test";
import { createOrchestrator } from "../core.ts";
import { parseCoverageDump, vitestAdapter } from "../vitest.ts";
import type { RunRequest } from "../types.ts";

// The fixture app is a tiny Vitest project; its report was recorded once from a real run.
export const root = resolve(import.meta.dirname, "vitest-app");
const recording = readFileSync(join(import.meta.dirname, "vitest-report.json"), "utf8");
// The setup file's dump from the same run, in its own format.
const coverageRecording = parseCoverageDump(readFileSync(join(import.meta.dirname, "vitest-coverage.json"), "utf8"));

// Replay stands in for spawning Vitest: it hands back the recorded report, pointed at this checkout, and the recorded coverage when asked.
export const replay = async (request?: RunRequest) => ({
  report: recording.replaceAll("{{ROOT}}", root.replaceAll("\\", "/")),
  coverage: request?.coverage ? coverageRecording : undefined,
});
export const secret = "tok_live_9f3a7c21";
export const env = { FIXTURE_API_TOKEN: secret };
// A fresh data dir, so a run never writes a test map into the fixture app. They all live under one parent that
// is removed when the importing test file finishes.
const dataParent = mkdtempSync(join(tmpdir(), "testorch-data-"));
after(() => rmSync(dataParent, { recursive: true, force: true }));
export const tempDir = () => mkdtempSync(join(dataParent, "d-"));
export const orchestrator = () => createOrchestrator({ root, dataDir: tempDir(), adapters: [vitestAdapter({ spawn: replay })], env });
