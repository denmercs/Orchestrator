import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createOrchestrator } from "../core.ts";
import { playwrightAdapter } from "../playwright.ts";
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
// `listSpecs` fakes each runner's list mode (the real one would start Vitest or Playwright); by default both list nothing.
type Listing = (root: string) => Promise<string[]>;
export function shopOrchestrator({
  dataDir = tempDir(),
  diff,
  listSpecs = {},
}: { dataDir?: string; diff?: (root: string, base?: string) => Promise<string>; listSpecs?: { vitest?: Listing; playwright?: Listing } } = {}) {
  const vitestRequests: RunRequest[] = [];
  const playwrightRequests: RunRequest[] = [];
  const run = createOrchestrator({
    root: shopRoot,
    dataDir,
    diff,
    adapters: [
      { ...vitestAdapter({ spawn: shopVitestReplay(vitestRequests) }), listSpecs: listSpecs.vitest ?? (async () => []) },
      { ...playwrightAdapter({ spawn: shopPlaywrightReplay(playwrightRequests) }), listSpecs: listSpecs.playwright ?? (async () => []) },
    ],
    env,
  });
  return { run, vitestRequests, playwrightRequests };
}
