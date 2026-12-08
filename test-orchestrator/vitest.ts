import { spawn as spawnProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, parseCoverageDump, posix } from "./json-report.ts";
import { globEscape, lineFilters } from "./filters.ts";
import { fitsCommandLine, quoteForShell } from "./shell-args.ts";
import { OrchestratorConfigError } from "./types.ts";
import type { Controls, RunRequest, RunnerAdapter, TestCoverage } from "./types.ts";

// `coverage` is set when the request asked for it.
export type VitestSpawn = (request: RunRequest) => Promise<{ report: string; coverage?: TestCoverage[] }>;

const setupFile = posix(fileURLToPath(new URL("./vitest-setup.ts", import.meta.url)));
// Added only when the request asks for coverage: records, per test, the named repo functions it ran.
const coverageSetupFile = posix(fileURLToPath(new URL("./vitest-coverage-setup.mjs", import.meta.url)));

// Shared with the other adapters, which read the same dump format.
export { parseCoverageDump } from "./json-report.ts";


// Vitest 3 has no --setupFiles flag, so the setup file rides in a wrapper config that merges the repo's own config.
const configNames = ["vitest.config", "vite.config"].flatMap((base) => ["ts", "mts", "js", "mjs", "cts", "cjs"].map((ext) => `${base}.${ext}`));

// The repo config is loaded the way Vitest loads it (Vite bundles TS, extensionless imports and aliases), not with plain Node import().
//
// A long filter list would overflow the command line, so it can ride here instead: `include` holds the exact relative paths
// (it replaces the repo's include, since mergeConfig would concatenate) and `testNamePattern` carries the titles.
// `dir` pins the glob root: a repo config that sets test.dir would otherwise make Vitest glob `include` from there.
type ConfigFilters = { dir: string; include: string[]; testNamePattern?: string };

const wrapperName = "vitest.testorch.config.mjs";

const wrapperConfig = (root: string, repoConfig: string | undefined, setupFiles: string[] = [setupFile], filters?: ConfigFilters): string =>
  [
    `import { createRequire } from "node:module";`,
    `import { pathToFileURL } from "node:url";`,
    `const rootRequire = createRequire(${JSON.stringify(posix(root) + "/")});`,
    `const { mergeConfig } = rootRequire("vitest/config");`,
    ...(repoConfig
      ? [
          `const vite = await import(pathToFileURL(createRequire(rootRequire.resolve("vitest/package.json")).resolve("vite")).href);`,
          `const { loadConfigFromFile } = vite.loadConfigFromFile ? vite : vite.default;`,
          `const loaded = await loadConfigFromFile({ command: "serve", mode: "test" }, ${JSON.stringify(posix(repoConfig))}, ${JSON.stringify(posix(root))});`,
          `const base = loaded?.config ?? {};`,
        ]
      : ["const base = {};"]),
    ...(filters ? [`const filters = ${JSON.stringify(filters)};`] : []),
    `const merged = mergeConfig({ root: ${JSON.stringify(posix(root))} }, mergeConfig(base, { test: { setupFiles: ${JSON.stringify(setupFiles)} } }));`,
    `export default ${filters ? "{ ...merged, test: { ...merged.test, ...filters } }" : "merged"};`,
  ].join("\n");

// A flake check's controls: `-t` filters to one test (the pattern stays one argv element, quoteForShell handles it on
// Windows), and a shuffle seed turns on seeded shuffling in place of the pinned seed, so an order can be repeated.
type FlakeArgs = Pick<RunRequest, "testNamePattern" | "shuffleSeed">;

const vitestArgs = (outputFile: string, tests: string[], controls: Controls, configFile: string, { testNamePattern, shuffleSeed }: FlakeArgs = {}) => [
  "vitest",
  "run",
  "--reporter=json",
  `--outputFile=${outputFile}`,
  "--includeTaskLocation",
  `--config=${posix(configFile)}`,
  ...(shuffleSeed === undefined ? [] : ["--sequence.shuffle"]),
  `--sequence.seed=${shuffleSeed ?? controls.seed}`,
  ...tests,
  ...(testNamePattern === undefined ? [] : ["-t", testNamePattern]),
];

// The child reads the controls as JSON in the setup file; TZ is set before the worker starts.
// With coverage, the coverage setup file also learns where to write its dump and which root its paths are relative to.
export const vitestEnv = (env: RunRequest["env"], controls: Controls, coverage?: { dump: string; root: string }): RunRequest["env"] => ({
  ...env,
  TESTORCH_CONTROLS: JSON.stringify(controls),
  TZ: controls.timeZone,
  ...(coverage ? { TEST_ORCHESTRATOR_COVERAGE_DUMP: coverage.dump, TEST_ORCHESTRATOR_ROOT: coverage.root } : {}),
});

// Starts the child process. Vitest exits non-zero when tests fail, so only a failure to start is an error.
export type VitestProcess = (args: string[], options: { cwd: string; env: RunRequest["env"] }) => Promise<void>;

const runProcess: VitestProcess = (args, { cwd, env }) =>
  new Promise((resolve, reject) => {
    const child = spawnProcess("npx", quoteForShell(args, process.platform), { cwd, env, shell: process.platform === "win32", stdio: "ignore" });
    child.on("error", reject);
    child.on("close", () => resolve());
  });

// Writes the wrapper config (the repo's own config plus the setup files) into `dir` and returns its path.
const writeWrapper = (dir: string, root: string, setupFiles: string[], filters?: ConfigFilters): string => {
  const repoConfig = configNames.map((name) => join(root, name)).find((file) => existsSync(file));
  const configFile = join(dir, wrapperName);
  writeFileSync(configFile, wrapperConfig(root, repoConfig, setupFiles, filters));
  return configFile;
};

// Asks Vitest to list its spec files with the same wrapper config `run` uses; paths come back relative to the root.
const listSpecsWith = (run: VitestProcess) => async (root: string, env: RunRequest["env"]): Promise<string[]> => {
  const dir = mkdtempSync(join(tmpdir(), "testorch-"));
  try {
    const listFile = join(dir, "list.json");
    const configFile = writeWrapper(dir, root, [setupFile]);
    await run(["vitest", "list", "--filesOnly", `--json=${listFile}`, `--config=${posix(configFile)}`], { cwd: root, env });
    const entries = JSON.parse(readFileSync(listFile, "utf8")) as { file: string }[];
    return [...new Set(entries.map((entry) => posix(relative(root, entry.file))))];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

// Runs Vitest in the repo with the JSON reporter and returns the report text; with `coverage`, also per-test coverage.
const spawnVitestWith = (run: VitestProcess): VitestSpawn => async ({ root, tests, env, controls, coverage, testNamePattern, shuffleSeed }) => {
  const dir = mkdtempSync(join(tmpdir(), "testorch-"));
  try {
    const outputFile = join(dir, "report.json");
    const dump = join(dir, "coverage.jsonl");
    if (coverage) writeFileSync(dump, "");
    const setupFiles = coverage ? [setupFile, coverageSetupFile] : [setupFile];
    // Today's argv (file:line positional) when it fits; otherwise the paths and a name pattern move into the wrapper config.
    const inline = vitestArgs(outputFile, tests, controls, join(dir, wrapperName), { testNamePattern, shuffleSeed });
    const fits = fitsCommandLine(inline);
    const filtered = fits ? undefined : lineFilters(root, tests);
    const configFile = writeWrapper(dir, root, setupFiles, filtered && { dir: posix(root), include: filtered.paths.map((path) => globEscape(posix(path))), testNamePattern: testNamePattern ?? filtered.titles });
    await run(fits ? inline : vitestArgs(outputFile, [], controls, configFile, { shuffleSeed }), { cwd: root, env: vitestEnv(env, controls, coverage ? { dump, root } : undefined) });
    return { report: readFileSync(outputFile, "utf8"), coverage: coverage ? parseCoverageDump(readFileSync(dump, "utf8")) : undefined };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

export function vitestAdapter({ spawnProcess = runProcess, spawn = spawnVitestWith(spawnProcess) }: { spawn?: VitestSpawn; spawnProcess?: VitestProcess } = {}): RunnerAdapter {
  return {
    name: "vitest",
    layer: "unit",
    listSpecs: listSpecsWith(spawnProcess),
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
