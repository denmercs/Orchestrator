import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after } from "node:test";
import { createOrchestrator } from "../core.ts";
import { playwrightAdapter } from "../playwright.ts";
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

// The shop app has one unit test and two e2e tests. price.js#formatPrice is run by the unit test and one e2e test, and its planted bug fails both.
export const shopRoot = resolve(import.meta.dirname, "shop-app");
const shopFile = (name: string) => readFileSync(join(import.meta.dirname, name), "utf8");
const shopPaths = (text: string) => text.replaceAll("{{ROOT}}", shopRoot.replaceAll("\\", "/"));
const wantedLines = (tests: string[], file: string) => tests.map((t) => t.split(":")).filter(([f]) => file.endsWith(f)).map(([, line]) => Number(line));

// Like the real runners, a replay given file:line filters keeps only the tests they name.
function shopVitestReplay(requests: RunRequest[]) {
  return async (request: RunRequest) => {
    requests.push(request);
    const report = JSON.parse(shopPaths(shopFile("shop-vitest-report.json")));
    if (request.tests.length) {
      for (const file of report.testResults) {
        const lines = wantedLines(request.tests, String(file.name).replaceAll("\\", "/"));
        file.assertionResults = file.assertionResults.filter((a: { location: { line: number } }) => lines.includes(a.location.line));
      }
    }
    return { report: JSON.stringify(report), coverage: request.coverage ? parseCoverageDump(shopFile("shop-vitest-coverage.json")) : undefined };
  };
}

type PlaywrightSuite = { file: string; specs?: { line: number }[]; suites?: PlaywrightSuite[] };
function shopPlaywrightReplay(requests: RunRequest[]) {
  return async (request: RunRequest) => {
    requests.push(request);
    const report = JSON.parse(shopPaths(shopFile("shop-playwright-report.json")));
    const keep = (suite: PlaywrightSuite, lines: number[]) => {
      suite.specs = suite.specs?.filter((spec) => lines.includes(spec.line));
      suite.suites?.forEach((inner) => keep(inner, lines));
    };
    if (request.tests.length) for (const suite of report.suites) keep(suite, wantedLines(request.tests, `e2e/${suite.file}`));
    return { report: JSON.stringify(report), coverage: request.coverage ? parseCoverageDump(shopFile("shop-playwright-coverage.json")) : undefined };
  };
}

// An orchestrator over both shop recordings, with the requests each adapter was handed. Pass one dataDir to share the map between runs.
export function shopOrchestrator({ dataDir = tempDir(), diff }: { dataDir?: string; diff?: (root: string, base?: string) => Promise<string> } = {}) {
  const vitestRequests: RunRequest[] = [];
  const playwrightRequests: RunRequest[] = [];
  const run = createOrchestrator({
    root: shopRoot,
    dataDir,
    diff,
    adapters: [vitestAdapter({ spawn: shopVitestReplay(vitestRequests) }), playwrightAdapter({ spawn: shopPlaywrightReplay(playwrightRequests) })],
    env,
  });
  return { run, vitestRequests, playwrightRequests };
}
