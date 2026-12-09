import { spawn as spawnProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, parseCoverageDump, posix } from "./json-report.ts";
import { fitsCommandLine, quoteForShell } from "./shell-args.ts";
import { OrchestratorConfigError } from "./types.ts";
import type { Controls, RunRequest, RunnerAdapter, TestCoverage } from "./types.ts";

// `coverage` is set when the request asked for it.
export type VitestSpawn = (request: RunRequest) => Promise<{ report: string; coverage?: TestCoverage[] }>;

// The setup file sits next to this module and shares its extension: .ts in the repo, .js in the compiled package.
export const setupFileFor = (moduleUrl: string): string => new URL(`./vitest-setup${moduleUrl.slice(moduleUrl.lastIndexOf("."))}`, moduleUrl).href;
const setupFile = posix(fileURLToPath(setupFileFor(import.meta.url)));
// Added only when the request asks for coverage: records, per test, the named repo functions it ran.
const coverageSetupFile = posix(fileURLToPath(new URL("./vitest-coverage-setup.mjs", import.meta.url)));

// Shared with the other adapters, which read the same dump format.
export { parseCoverageDump } from "./json-report.ts";


// Vitest 3 has no --setupFiles flag, so the setup file rides in a wrapper config that merges the repo's own config.
const configNames = ["vitest.config", "vite.config"].flatMap((base) => ["ts", "mts", "js", "mjs", "cts", "cjs"].map((ext) => `${base}.${ext}`));

// The repo config is loaded the way Vitest loads it (Vite bundles TS, extensionless imports and aliases), not with plain Node import().

const wrapperName = "vitest.testorch.config.mjs";
// A long filter list would overflow the command line, so its argv is replayed from a JSON file by this runner.
const argvRunner = fileURLToPath(new URL("./argv-runner.mjs", import.meta.url));

const wrapperConfig = (root: string, repoConfig: string | undefined, setupFiles: string[] = [setupFile]): string =>
  [
    `import { createRequire } from "node:module";`,
    `import { pathToFileURL } from "node:url";`,
    `import fs from "node:fs";`,
    `import path from "node:path";`,
    `const rootRequire = createRequire(${JSON.stringify(posix(root) + "/")});`,
    `const { mergeConfig } = rootRequire("vitest/config");`,
    `const vite = await import(pathToFileURL(createRequire(rootRequire.resolve("vitest/package.json")).resolve("vite")).href);`,
    `const { loadConfigFromFile, runnerImport } = vite.loadConfigFromFile ? vite : vite.default;`,
    ...(repoConfig
      ? [
          `const loaded = await loadConfigFromFile({ command: "serve", mode: "test" }, ${JSON.stringify(posix(repoConfig))}, ${JSON.stringify(posix(root))});`,
          `const base = loaded?.config ?? {};`,
        ]
      : ["const base = {};"]),
    `const ours = ${JSON.stringify(setupFiles)};`,
    // Every project entry goes through mapProject, so each kind of entry is handled in one place.
    // An inline project gets its own setup files, then ours; an `extends: true` one already inherits the root's, so it is left alone.
    `const configNames = ${JSON.stringify(configNames)};`,
    `const rootDir = ${JSON.stringify(posix(root))};`,
    // A string entry is a config file, a folder or a glob; each match becomes an inline project (a string cannot carry setupFiles).
    `const norm = (file) => file.replaceAll("\\\\", "/");`,
    // Like Vitest, a "!pattern" entry excludes what the other patterns matched, and node_modules is never searched.
    `const negated = new Set();`,
    `const skipped = (match) => [...negated].some((out) => norm(match) === out || norm(match).startsWith(out + "/")) || norm(match).split("/").includes("node_modules");`,
    // Overlapping entries ("packages/*" and "*/*/vitest.config.mjs") can reach one project; Vitest collects config files in a Set, so each is kept once.
    `const seen = new Set();`,
    `const stringProjects = (entry) => {`,
    `  if (entry.startsWith("!")) return [];`,
    `  const hasGlob = /[*?{}\\[\\]!]/.test(entry);`,
    `  if (hasGlob && typeof fs.globSync !== "function") return [entry];`,
    `  const matches = hasGlob ? fs.globSync(entry, { cwd: rootDir }).filter((match) => !skipped(match)).sort() : [entry];`,
    `  return matches.map((match) => {`,
    `    const abs = path.resolve(rootDir, match);`,
    // A matched plain file is passed on as a config file, as Vitest does; Vite then reports it if it is not one.
    `    if (!fs.statSync(abs, { throwIfNoEntry: false })?.isDirectory()) return { extends: abs, root: path.dirname(abs), test: { setupFiles: ours } };`,
    `    const found = configNames.find((name) => fs.existsSync(path.join(abs, name)));`,
    `    return { ...(found ? { extends: path.join(abs, found) } : {}), root: abs, test: { setupFiles: ours } };`,
    `  }).filter((project) => { const key = norm(project.extends ?? project.root); return !seen.has(key) && seen.add(key); });`,
    `};`,
    `const mapProject = (entry) => {`,
    `  if (typeof entry === "string") return stringProjects(entry);`,
    `  if (entry && typeof entry === "object" && entry.extends !== true) return { ...entry, test: { ...entry.test, setupFiles: [...[entry.test?.setupFiles ?? []].flat(), ...ours] } };`,
    `  return entry;`,
    `};`,
    // The mapped list replaces the repo's (mergeConfig would concatenate arrays, loading each project twice).
    // The list comes from test.projects, else test.workspace (an array, or a path to a workspace file), else a root workspace file.
    // A workspace file's default export is the list; Vite's runnerImport loads TS ones when the repo's Vite has it, else plain import().
    `const loadList = async (file) => {`,
    `  if (file.endsWith(".json")) return JSON.parse(fs.readFileSync(file, "utf8"));`,
    `  const mod = runnerImport ? (await runnerImport(pathToFileURL(file).href)).module : await import(pathToFileURL(file).href);`,
    `  return mod.default;`,
    `};`,
    `const workspace = base.test?.workspace;`,
    `const rootFile = ["ts", "mts", "js", "mjs", "json"].map((ext) => path.join(rootDir, "vitest.workspace." + ext)).find((file) => fs.existsSync(file));`,
    `const workspaceFile = typeof workspace === "string" ? path.resolve(rootDir, workspace) : rootFile;`,
    `const list = Array.isArray(base.test?.projects) ? base.test.projects : Array.isArray(workspace) ? workspace : workspaceFile ? await loadList(workspaceFile) : undefined;`,
    // Vitest resolves an inline entry's relative root and extends against the workspace file's folder, but test.projects resolves them against the root.
    `const fromFile = list === undefined || list === base.test?.projects || Array.isArray(workspace) ? undefined : path.dirname(workspaceFile);`,
    `const anchor = (entry) => {`,
    `  if (!fromFile || !entry || typeof entry !== "object") return entry;`,
    `  const abs = (value) => typeof value === "string" && !path.isAbsolute(value) ? path.resolve(fromFile, value) : value;`,
    `  return { ...entry, ...(entry.root === undefined ? {} : { root: abs(entry.root) }), ...(typeof entry.extends === "string" ? { extends: abs(entry.extends) } : {}) };`,
    `};`,
    `if (Array.isArray(list)) {`,
    `  for (const entry of list) if (typeof entry === "string" && entry.startsWith("!")) for (const match of fs.globSync?.(entry.slice(1), { cwd: rootDir }) ?? []) negated.add(norm(match));`,
    `  base.test = { ...base.test, projects: list.map(anchor).flatMap(mapProject) };`,
    `  delete base.test.workspace;`,
    `}`,
    `export default mergeConfig({ root: ${JSON.stringify(posix(root))} }, mergeConfig(base, { test: { setupFiles: ours } }));`,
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
export type VitestProcess = (args: string[], options: { cwd: string; env: RunRequest["env"]; node?: boolean }) => Promise<void>;

// `node` starts the script in args[0] with this Node and no shell (`npx node` could fetch the npm package named node).
const runProcess: VitestProcess = (args, { cwd, env, node }) =>
  new Promise((resolve, reject) => {
    const child = node
      ? spawnProcess(process.execPath, args, { cwd, env, stdio: "ignore" })
      : spawnProcess("npx", quoteForShell(args, process.platform), { cwd, env, shell: process.platform === "win32", stdio: "ignore" });
    child.on("error", reject);
    child.on("close", () => resolve());
  });

// Writes the wrapper config (the repo's own config plus the setup files) into `dir` and returns its path.
const writeWrapper = (dir: string, root: string, setupFiles: string[]): string => {
  const repoConfig = configNames.map((name) => join(root, name)).find((file) => existsSync(file));
  const configFile = join(dir, wrapperName);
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
    const setupFiles = coverage ? [setupFile, coverageSetupFile] : [setupFile];
    const configFile = writeWrapper(dir, root, setupFiles);
    const inline = vitestArgs(outputFile, tests, controls, configFile, { testNamePattern, shuffleSeed });
    const childEnv = vitestEnv(env, controls, coverage ? { dump, root } : undefined);
    if (fitsCommandLine(inline)) await run(inline, { cwd: root, env: childEnv });
    else {
      // Too long for the command line: the runner replays the same argv (after the bin name) from a file, so every project narrows as a short list does.
      const argvFile = join(dir, "argv.json");
      writeFileSync(argvFile, JSON.stringify(inline.slice(1)));
      await run([argvRunner, "vitest", argvFile], { cwd: root, env: childEnv, node: true });
    }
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
