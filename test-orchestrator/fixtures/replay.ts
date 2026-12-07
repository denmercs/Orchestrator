import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createOrchestrator } from "../core.ts";
import { vitestAdapter } from "../vitest.ts";

// The fixture app is a tiny Vitest project; its report was recorded once from a real run.
export const root = resolve(import.meta.dirname, "vitest-app");
const recording = readFileSync(join(import.meta.dirname, "vitest-report.json"), "utf8");

// Replay stands in for spawning Vitest: it hands back the recorded report, pointed at this checkout.
export const replay = async () => recording.replaceAll("{{ROOT}}", root.replaceAll("\\", "/"));
export const secret = "tok_live_9f3a7c21";
export const env = { FIXTURE_API_TOKEN: secret };
export const orchestrator = () => createOrchestrator({ root, adapters: [vitestAdapter({ spawn: replay })], env });
