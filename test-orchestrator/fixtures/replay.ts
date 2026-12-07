import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createOrchestrator } from "../core.ts";
import type { GitPort, RunRequest } from "../types.ts";
import { parseCoverageDump, vitestAdapter } from "../vitest.ts";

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

// Tests never write into the fixture or read this repo's git: a temp data folder and a fake git port.
export const fakeCommit = "c0ffee0000000000000000000000000000000001";
export const fakeCodeHash = fakeCommit;
export const fakeMergeBase = "b45e000000000000000000000000000000000002";
export const fakeGit = (): GitPort => ({ commit: () => fakeCommit, codeHash: () => fakeCodeHash, mergeBase: () => fakeMergeBase });

// A fresh data dir, so a run never writes a test map or history into the fixture app. They all live under one parent
// that is removed when the process exits (each test file runs in its own process; a plain script cleans up too).
const dataParent = mkdtempSync(join(tmpdir(), "testorch-data-"));
process.on("exit", () => rmSync(dataParent, { recursive: true, force: true }));
export const tempDir = () => mkdtempSync(join(dataParent, "d-"));
export const tempDataDir = tempDir;

// Pass `dataDir` to read the map and history back; without it a fresh temp folder is used.
export const orchestrator = (dataDir: string = tempDir()) =>
  createOrchestrator({ root, dataDir, adapters: [vitestAdapter({ spawn: replay })], env, git: fakeGit() });
