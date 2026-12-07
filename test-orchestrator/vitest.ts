import { spawn as spawnProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { quoteForShell } from "./shell-args.ts";
import { OrchestratorConfigError } from "./types.ts";
import type { RunOutcome, RunRequest, RunnerAdapter, TestCoverage, TestResult } from "./types.ts";

// `coverage` is set when the request asked for it.
export type VitestSpawn = (request: RunRequest) => Promise<{ report: string; coverage?: TestCoverage[] }>;

const setupFile = join(import.meta.dirname, "vitest-coverage-setup.mjs");

type AssertionResult = {
  fullName: string;
  status: string;
  duration?: number;
  failureMessages: string[];
  location?: { line: number };
};
type VitestReport = { startTime?: number; testResults: { name: string; endTime?: number; assertionResults: AssertionResult[] }[] };

const posix = (path: string) => path.replaceAll("\\", "/");
// Frames from the framework or the runtime say nothing about the repo's own code.
const frameworkFrame = /node_modules\/|node:internal|@vitest|vitest\/dist/;

// `tests` are positional filters (`file:line` selects one test).
const vitestArgs = (outputFile: string, tests: string[], config?: string) =>
  ["vitest", "run", "--reporter=json", `--outputFile=${outputFile}`, "--includeTaskLocation", ...(config ? ["--config", config] : []), ...tests];

// The setup file's dump: JSON lines (one entry per test), or a JSON array as in the recording.
export function parseCoverageDump(text: string): TestCoverage[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  return trimmed.startsWith("[") ? (JSON.parse(trimmed) as TestCoverage[]) : trimmed.split("\n").map((line) => JSON.parse(line) as TestCoverage);
}

// A wrapper config: the repo's own config (if any) plus the coverage setup file.
function wrapperConfig(root: string): string {
  const own = readdirSync(root).find((file) => /^(vitest|vite)\.config\.[cm]?[jt]s$/.test(file));
  const base = own ? `(await import(${JSON.stringify(pathToFileURL(join(root, own)).href)})).default` : "{}";
  return [
    `const base = ${base};`,
    'const own = typeof base === "function" ? await base({ command: "serve", mode: "test" }) : await base;',
    `const setup = [].concat(own.test?.setupFiles ?? []).concat(${JSON.stringify(setupFile)});`,
    `export default { ...own, root: ${JSON.stringify(root)}, test: { ...own.test, setupFiles: setup } };`,
    "",
  ].join("\n");
}

// Runs Vitest in the repo with the JSON reporter; with `coverage`, also records per-test coverage through a wrapper config.
const spawnVitest: VitestSpawn = ({ root, tests, env, coverage }) =>
  new Promise((resolve, reject) => {
    const dir = mkdtempSync(join(tmpdir(), "testorch-"));
    const outputFile = join(dir, "report.json");
    const dump = join(dir, "coverage.jsonl");
    let config: string | undefined;
    if (coverage) {
      config = join(dir, "vitest.wrapper.config.mjs");
      writeFileSync(config, wrapperConfig(root));
      writeFileSync(dump, "");
    }
    const args = vitestArgs(outputFile, tests, config);
    const childEnv = coverage ? { ...env, TEST_ORCHESTRATOR_COVERAGE_DUMP: dump, TEST_ORCHESTRATOR_ROOT: root } : env;
    const child = spawnProcess("npx", quoteForShell(args, process.platform), { cwd: root, env: childEnv, shell: process.platform === "win32", stdio: "ignore" });
    child.on("error", reject);
    // Vitest exits non-zero when tests fail; the report is what matters.
    child.on("close", () => {
      try {
        resolve({ report: readFileSync(outputFile, "utf8"), coverage: coverage ? parseCoverageDump(readFileSync(dump, "utf8")) : undefined });
      } catch (error) {
        reject(error);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

function parse(reportText: string, root: string, coverage?: TestCoverage[]): RunOutcome {
  const report = JSON.parse(reportText) as VitestReport;
  // Wall time from the report's own clock: run start to the last file's end (covers collection and parallel files).
  const ends = report.testResults.map((file) => file.endTime).filter((end): end is number => typeof end === "number");
  const durationMs = report.startTime !== undefined && ends.length ? Math.max(0, Math.max(...ends) - report.startTime) : undefined;
  const results = report.testResults.flatMap((file) =>
    file.assertionResults.map((test): TestResult => {
      const message = test.failureMessages[0];
      const frames = message?.split("\n").slice(1).map((line) => line.trim()) ?? [];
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
function lineIn(frame: string, path: string): number | undefined {
  const at = frame.indexOf(`${path}:`);
  return at < 0 ? undefined : Number(frame.slice(at + path.length + 1).split(":")[0]) || undefined;
}

export function vitestAdapter({ spawn = spawnVitest }: { spawn?: VitestSpawn } = {}): RunnerAdapter {
  return {
    name: "vitest",
    // A vitest/vite config file, or vitest named in package.json.
    async detect(root) {
      if (readdirSync(root).some((file) => /^(vitest|vite)\.config\./.test(file))) return true;
      const manifest = join(root, "package.json");
      return existsSync(manifest) && /"vitest"/.test(readFileSync(manifest, "utf8"));
    },
    async run(request) {
      try {
        const { report, coverage } = await spawn(request);
        return parse(report, request.root, coverage);
      } catch (error) {
        // No readable report means vitest never ran properly; failing tests still produce one.
        throw new OrchestratorConfigError(`vitest produced no usable report: ${(error as Error).message}`);
      }
    },
  };
}
