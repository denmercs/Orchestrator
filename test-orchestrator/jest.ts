import { spawn as spawnProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, parseCoverageDump, posix } from "./json-report.ts";
import { lineFilters } from "./filters.ts";
import { fitsCommandLine, quoteForShell } from "./shell-args.ts";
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
    `const fs = require("node:fs");`,
    `const path = require("node:path");`,
    `const rootRequire = createRequire(${JSON.stringify(`${posix(root)}/`)});`,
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
    `  const ours = ${JSON.stringify(setupFiles)};`,
    `  const withOurs = (project) => ({ ...project, setupFilesAfterEnv: [...(project.setupFilesAfterEnv ?? []), ...ours] });`,
    // A string project is a folder, a config file or a glob (with <rootDir> allowed); each match is loaded the way Jest loads it, then gets ours.
    `  const loadProject = async (match) => {`,
    `    const { config: project, configPath } = await readInitialOptions(undefined, { packageRootOrConfig: match });`,
    `    const folder = configPath ? path.dirname(configPath) : fs.statSync(match, { throwIfNoEntry: false })?.isDirectory() ? match : path.dirname(match);`,
    `    return withOurs({ ...project, rootDir: project.rootDir ?? folder });`,
    `  };`,
    `  const stringProjects = async (entry) => {`,
    `    const pattern = entry.replaceAll("<rootDir>", ${JSON.stringify(posix(root))});`,
    `    const hasGlob = /[*?{}\\[\\]!]/.test(pattern);`,
    `    if (hasGlob && typeof fs.globSync !== "function") return [entry];`,
    `    const matches = hasGlob ? fs.globSync(pattern, { cwd: ${JSON.stringify(posix(root))} }).sort() : [pattern];`,
        // A glob that matches nothing stays as written, so Jest reports it instead of quietly running fewer projects.
    `    if (hasGlob && matches.length === 0) return [entry];`,
`    return Promise.all(matches.map((match) => loadProject(path.resolve(${JSON.stringify(posix(root))}, match))));`,
    `  };`,
    `  const projects = config.projects && (await Promise.all(config.projects.map(async (entry) => typeof entry === "string" ? stringProjects(entry) : [typeof entry === "object" ? withOurs(entry) : entry]))).flat();`,
    `  return { ...config, ...(projects ? { projects } : {}), rootDir: config.rootDir ?? ${JSON.stringify(posix(root))}, setupFilesAfterEnv: [...(config.setupFilesAfterEnv ?? []), ...ours] };`,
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

// A long filter list would overflow the command line, so its argv is replayed from a JSON file by this runner.
const argvRunner = fileURLToPath(new URL("./argv-runner.mjs", import.meta.url));

// Starts the child process and resolves with what it printed (stdout, or both streams). Jest exits non-zero when tests fail, so only a failure to start is an error.
// biome-ignore lint/suspicious/noConfusingVoidType: a runner may resolve with nothing (test doubles and fire-and-forget spawns), which only void accepts here
export type JestProcess = (args: string[], options: { cwd: string; env: RunRequest["env"]; node?: boolean }) => Promise<string | { stdout: string; stderr: string } | void>;

// `node` starts the script in args[0] with this Node and no shell (`npx node` could fetch the npm package named node).
const runProcess: JestProcess = (args, { cwd, env, node }) =>
  new Promise((resolve, reject) => {
    const child = node
      ? spawnProcess(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
      : spawnProcess("npx", quoteForShell(args, process.platform), { cwd, env, shell: process.platform === "win32", stdio: ["ignore", "pipe", "pipe"] });
    if (!child.stdout || !child.stderr) throw new Error("child output is missing");
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk));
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
    const setupFiles = coverage ? [setupFile, coverageSetupFile] : [setupFile];
    const flake = { testNamePattern: testNamePattern ?? filtered.titles, shuffleSeed };
    writeFileSync(configFile, wrapperConfig(root, setupFiles));
    const inline = jestArgs(outputFile, filtered.paths, controls, configFile, flake);
    const childEnv = jestEnv(env, controls, coverage ? { dump, root } : undefined);
    if (fitsCommandLine(inline)) await run(inline, { cwd: root, env: childEnv });
    else {
      // Too long for the command line: the runner replays the same argv (after the bin name) from a file.
      const argvFile = join(dir, "argv.json");
      writeFileSync(argvFile, JSON.stringify(inline.slice(1)));
      await run([argvRunner, "jest", argvFile], { cwd: root, env: childEnv, node: true });
    }
    const report = readFileSync(outputFile, "utf8");
    return { report, coverage: coverage ? withLines(parseCoverageDump(readFileSync(dump, "utf8")), report, root) : undefined };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
