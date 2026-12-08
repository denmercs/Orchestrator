import { spawn as spawnProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, parseCoverageDump, posix } from "./json-report.ts";
import { quoteForShell } from "./shell-args.ts";
import { OrchestratorConfigError } from "./types.ts";
import type { Controls, RunRequest, RunnerAdapter, TestCoverage } from "./types.ts";

export type JestSpawn = (request: RunRequest) => Promise<{ report: string; coverage?: TestCoverage[] }>;

// The setup file pins the controls in Jest's sandbox.
const setupFile = posix(fileURLToPath(new URL("./jest-setup.cjs", import.meta.url)));
// Added only when the request asks for coverage: records, per test, the named repo functions it ran.
const coverageSetupFile = posix(fileURLToPath(new URL("./jest-coverage-setup.cjs", import.meta.url)));

// Jest has no flag that adds setup files to the repo's config, so a wrapper config loads the repo's own (through the
// repo's jest-config, the way Jest does) and appends ours. jest-config is a dependency of jest-cli, not of jest, so under
// pnpm or PnP it is only reachable through Jest's own chain (jest -> jest-cli -> jest-config); the repo root is the fallback.
const wrapperConfig = (root: string, setupFiles: string[]): string =>
  [
    `const { createRequire } = require("node:module");`,
    `const rootRequire = createRequire(${JSON.stringify(posix(root) + "/")});`,
    `const jestConfig = (() => {`,
    `  try {`,
    `    const fromJest = createRequire(rootRequire.resolve("jest/package.json"));`,
    `    return createRequire(fromJest.resolve("jest-cli/package.json"))("jest-config");`,
    `  } catch {`,
    `    return rootRequire("jest-config");`,
    `  }`,
    `})();`,
    `const { readInitialOptions } = jestConfig;`,
    `module.exports = async () => {`,
    `  const { config } = await readInitialOptions(undefined, { packageRootOrConfig: ${JSON.stringify(posix(root))} });`,
    `  return { ...config, rootDir: config.rootDir ?? ${JSON.stringify(posix(root))}, setupFilesAfterEnv: [...(config.setupFilesAfterEnv ?? []), ...${JSON.stringify(setupFiles)}] };`,
    `};`,
  ].join("\n");

// A flake check's controls: `-t` filters by test name (one argv element), and a shuffle seed turns on seeded shuffling
// in place of the pinned seed, so an order can be repeated.
type FlakeArgs = Pick<RunRequest, "testNamePattern" | "shuffleSeed">;

const jestArgs = (outputFile: string, tests: string[], controls: Controls, configFile: string, { testNamePattern, shuffleSeed }: FlakeArgs = {}) => [
  "jest",
  "--json",
  `--outputFile=${outputFile}`,
  "--testLocationInResults",
  `--config=${posix(configFile)}`,
  ...(shuffleSeed === undefined ? [] : ["--randomize"]),
  `--seed=${shuffleSeed ?? controls.seed}`,
  "--runTestsByPath",
  ...tests,
  ...(testNamePattern === undefined ? [] : ["-t", testNamePattern]),
];

// The setup file reads the controls as JSON; TZ is set before the worker starts and colour is off so messages carry no ANSI codes.
// With coverage, the coverage setup file also learns where to write its dump and which root its paths are relative to.
const jestEnv = (env: RunRequest["env"], controls: Controls, coverage?: { dump: string; root: string }): RunRequest["env"] => ({
  ...env,
  TESTORCH_CONTROLS: JSON.stringify(controls),
  TZ: controls.timeZone,
  FORCE_COLOR: "0",
  ...(coverage ? { TEST_ORCHESTRATOR_COVERAGE_DUMP: coverage.dump, TEST_ORCHESTRATOR_ROOT: coverage.root } : {}),
});

// A `file:line` filter names one test; Jest has no such syntax, so the test's title is read from the call at that line
// and passed to -t. The title is matched at the end of the full name (describe prefixes included), so it can also match
// a same-titled test elsewhere, which only widens the run. Any filter whose line can't be read, and any bare path, drops
// -t altogether: -t applies to every file, so keeping it would hide tests that should run.
const titleAt = (root: string, file: string, line: number): string | undefined => {
  try {
    const source = readFileSync(join(root, file), "utf8").split(/\r?\n/)[line - 1] ?? "";
    const title = /\b(?:test|it)(?:\.\w+)*\s*\(\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/.exec(source)?.[2];
    // Templates and test.each placeholders don't match literally, so treat them as unreadable.
    return title === undefined || title.includes("${") || title.includes("%") ? undefined : title.replace(/\\(.)/g, "$1");
  } catch {
    return undefined;
  }
};

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const lineFilters = (root: string, filters: string[]): { paths: string[]; titles?: string } => {
  const paths = new Set<string>();
  const titles = new Set<string>();
  let readable = true;
  for (const filter of filters) {
    const match = /^(.*):(\d+)$/.exec(filter);
    paths.add(match?.[1] ?? filter);
    const title = match ? titleAt(root, match[1]!, Number(match[2])) : undefined;
    if (title === undefined) readable = false;
    else titles.add(escapeRegExp(title));
  }
  return { paths: [...paths], titles: readable && titles.size > 0 ? `(^| )(${[...titles].join("|")})$` : undefined };
};

// A jest config file, a "jest" key in package.json, or jest among the dependencies.
const hasJestInManifest = (manifest: string): boolean => {
  const { jest, dependencies, devDependencies } = JSON.parse(readFileSync(manifest, "utf8")) as Record<string, unknown> & {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  return jest !== undefined || dependencies?.jest !== undefined || devDependencies?.jest !== undefined;
};

export function jestAdapter({ spawnProcess = runProcess, spawn = spawnJestWith(spawnProcess) }: { spawn?: JestSpawn; spawnProcess?: JestProcess } = {}): RunnerAdapter {
  return {
    name: "jest",
    layer: "unit",
    async detect(root) {
      if (readdirSync(root).some((file) => /^jest\.config\.(js|cjs|mjs|ts|json)$/.test(file))) return true;
      const manifest = join(root, "package.json");
      return existsSync(manifest) && hasJestInManifest(manifest);
    },
    listSpecs: listSpecsWith(spawnProcess),
    async run(request) {
      try {
        const { report, coverage } = await spawn(request);
        return parse(report, request.root, coverage);
      } catch (error) {
        // No readable report means Jest never ran properly; failing tests still produce one.
        throw new OrchestratorConfigError(`jest produced no usable report: ${(error as Error).message}`);
      }
    },
  };
}

// Starts the child process and resolves with what it printed (stdout, or both streams). Jest exits non-zero when tests fail, so only a failure to start is an error.
export type JestProcess = (args: string[], options: { cwd: string; env: RunRequest["env"] }) => Promise<string | { stdout: string; stderr: string } | void>;

const runProcess: JestProcess = (args, { cwd, env }) =>
  new Promise((resolve, reject) => {
    const child = spawnProcess("npx", quoteForShell(args, process.platform), { cwd, env, shell: process.platform === "win32", stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (chunk: Buffer) => (stdout += chunk));
    child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", () => resolve({ stdout, stderr }));
  });

// Asks Jest to list its test files with the same wrapper config `run` uses; it prints absolute paths, returned relative to the root.
const listSpecsWith = (run: JestProcess) => async (root: string, env: RunRequest["env"]): Promise<string[]> => {
  const dir = mkdtempSync(join(tmpdir(), "testorch-"));
  try {
    const configFile = join(dir, "jest.testorch.config.cjs");
    writeFileSync(configFile, wrapperConfig(root, []));
    const output = await run(["jest", "--listTests", "--json", `--config=${posix(configFile)}`], { cwd: root, env: { ...env, FORCE_COLOR: "0" } });
    const stdout = typeof output === "string" ? output : output?.stdout ?? "";
    let files: string[];
    try {
      files = JSON.parse(stdout) as string[];
    } catch {
      // A failing `--listTests` (bad config, jest missing) prints no list; say why instead of a JSON parse error.
      const stderr = typeof output === "object" ? output.stderr.trim().split("\n").slice(-10).join("\n") : "";
      throw new Error(`jest --listTests printed no file list${stderr ? `: ${stderr}` : ""}`);
    }
    return [...new Set(files.map((file) => posix(relative(root, file))))];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

// Runs Jest in the repo with the JSON reporter writing into a temp dir, and returns the report text.
// The setup hook can't see where a test is declared, so each dump entry's line comes from the report's location for the same id.
const withLines = (coverage: TestCoverage[], reportText: string, root: string): TestCoverage[] => {
  const lines = new Map<string, number>();
  const report = JSON.parse(reportText) as { testResults: { name: string; assertionResults: { fullName: string; location?: { line: number } | null }[] }[] };
  for (const file of report.testResults) {
    for (const test of file.assertionResults) {
      if (test.location) lines.set(`${posix(relative(root, file.name))} > ${test.fullName}`, test.location.line);
    }
  }
  return coverage.map((entry) => ({ ...entry, line: lines.get(entry.id) ?? entry.line }));
};

const spawnJestWith = (run: JestProcess): JestSpawn => async ({ root, tests, env, controls, coverage, testNamePattern, shuffleSeed }) => {
  const filtered = lineFilters(root, tests);
  const dir = mkdtempSync(join(tmpdir(), "testorch-"));
  try {
    const outputFile = join(dir, "report.json");
    const configFile = join(dir, "jest.testorch.config.cjs");
    const dump = join(dir, "coverage.jsonl");
    if (coverage) writeFileSync(dump, "");
    writeFileSync(configFile, wrapperConfig(root, coverage ? [setupFile, coverageSetupFile] : [setupFile]));
    await run(jestArgs(outputFile, filtered.paths, controls, configFile, { testNamePattern: testNamePattern ?? filtered.titles, shuffleSeed }), { cwd: root, env: jestEnv(env, controls, coverage ? { dump, root } : undefined) });
    const report = readFileSync(outputFile, "utf8");
    return { report, coverage: coverage ? withLines(parseCoverageDump(readFileSync(dump, "utf8")), report, root) : undefined };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
