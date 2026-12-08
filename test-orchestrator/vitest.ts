import { spawn as spawnProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { frameLine, frameworkFrame } from "./frames.ts";
import { quoteForShell } from "./shell-args.ts";
import { OrchestratorConfigError } from "./types.ts";
import type { Controls, RunOutcome, RunRequest, RunnerAdapter, TestCoverage, TestResult } from "./types.ts";

// `coverage` is set when the request asked for it.
export type VitestSpawn = (request: RunRequest) => Promise<{ report: string; coverage?: TestCoverage[] }>;

type AssertionResult = {
  fullName: string;
  status: string;
  duration?: number;
  failureMessages: string[];
  location?: { line: number };
};
type VitestReport = { startTime?: number; testResults: { name: string; endTime?: number; assertionResults: AssertionResult[] }[] };

const posix = (path: string) => path.replaceAll("\\", "/");

const setupFile = posix(fileURLToPath(new URL("./vitest-setup.ts", import.meta.url)));
// Added only when the request asks for coverage: records, per test, the named repo functions it ran.
const coverageSetupFile = posix(fileURLToPath(new URL("./vitest-coverage-setup.mjs", import.meta.url)));

// The setup file's dump: JSON lines (one entry per test), or a JSON array as in the recording.
export function parseCoverageDump(text: string): TestCoverage[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  return trimmed.startsWith("[") ? (JSON.parse(trimmed) as TestCoverage[]) : trimmed.split("\n").map((line) => JSON.parse(line) as TestCoverage);
}


// Vitest 3 has no --setupFiles flag, so the setup file rides in a wrapper config that merges the repo's own config.
const configNames = ["vitest.config", "vite.config"].flatMap((base) => ["ts", "mts", "js", "mjs", "cts", "cjs"].map((ext) => `${base}.${ext}`));

// The repo config is loaded the way Vitest loads it (Vite bundles TS, extensionless imports and aliases), not with plain Node import().
const wrapperConfig = (root: string, repoConfig: string | undefined, setupFiles: string[] = [setupFile]): string =>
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
    `export default mergeConfig({ root: ${JSON.stringify(posix(root))} }, mergeConfig(base, { test: { setupFiles: ${JSON.stringify(setupFiles)} } }));`,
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
const writeWrapper = (dir: string, root: string, setupFiles: string[]): string => {
  const repoConfig = configNames.map((name) => join(root, name)).find((file) => existsSync(file));
  const configFile = join(dir, "vitest.testorch.config.mjs");
  writeFileSync(configFile, wrapperConfig(root, repoConfig, setupFiles));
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
    const configFile = writeWrapper(dir, root, coverage ? [setupFile, coverageSetupFile] : [setupFile]);
    await run(vitestArgs(outputFile, tests, controls, configFile, { testNamePattern, shuffleSeed }), { cwd: root, env: vitestEnv(env, controls, coverage ? { dump, root } : undefined) });
    return { report: readFileSync(outputFile, "utf8"), coverage: coverage ? parseCoverageDump(readFileSync(dump, "utf8")) : undefined };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

function parse(reportText: string, root: string, coverage?: TestCoverage[]): RunOutcome {
  const report = JSON.parse(reportText) as VitestReport;
  // Wall time from the report's own clock: run start to the last file's end (covers collection and parallel files).
  const ends = report.testResults.map((file) => file.endTime).filter((end): end is number => typeof end === "number");
  const durationMs = report.startTime !== undefined && ends.length ? Math.max(0, Math.max(...ends) - report.startTime) : undefined;
  const results = report.testResults.flatMap((file) =>
    file.assertionResults.map((test): TestResult => {
      const raw = test.failureMessages[0];
      const lines = raw?.split("\n");
      const frames = lines?.slice(1).map((line) => line.trim()) ?? [];
      // The message is what the assertion said: everything before the first "at ..." frame line, but always its first line.
      const cut = lines?.findIndex((line) => frameLine.test(line)) ?? -1;
      const message = lines && (cut < 0 ? raw : lines.slice(0, Math.max(cut, 1)).join("\n"));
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
