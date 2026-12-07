import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createOrchestrator } from "../core.ts";
import type { GitPort } from "../types.ts";
import { vitestAdapter } from "../vitest.ts";

// The fixture app is a tiny Vitest project; its report was recorded once from a real run.
export const root = resolve(import.meta.dirname, "vitest-app");
const recording = readFileSync(join(import.meta.dirname, "vitest-report.json"), "utf8");

// Replay stands in for spawning Vitest: it hands back the recorded report, pointed at this checkout.
export const replay = async () => recording.replaceAll("{{ROOT}}", root.replaceAll("\\", "/"));
export const secret = "tok_live_9f3a7c21";
export const env = { FIXTURE_API_TOKEN: secret };

// Tests never write into the fixture or read this repo's git: a temp data folder and a fake git port.
export const fakeCommit = "c0ffee0000000000000000000000000000000001";
export const fakeCodeHash = fakeCommit;
export const fakeMergeBase = "b45e000000000000000000000000000000000002";
export const fakeGit = (): GitPort => ({ commit: () => fakeCommit, codeHash: () => fakeCodeHash, mergeBase: () => fakeMergeBase });
export const tempDataDir = () => mkdtempSync(join(tmpdir(), "testorch-data-"));

// Pass `dataDir` to read the history back; without it a fresh temp folder is used.
export const orchestrator = (dataDir: string = tempDataDir()) =>
  createOrchestrator({ root, adapters: [vitestAdapter({ spawn: replay })], env, dataDir, git: fakeGit() });
