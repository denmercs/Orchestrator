import { spawn as spawnProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { frameLine, frameworkFrame } from "./frames.ts";
import { quoteForShell } from "./shell-args.ts";
import { OrchestratorConfigError } from "./types.ts";
import { resolveMappedLines } from "./mapped-coverage.ts";
import { parseCoverageDump } from "./vitest.ts";
import type { Controls, CoverageDumpLine, RunOutcome, RunRequest, RunnerAdapter, RuntimeEntry, TestResult } from "./types.ts";

// `coverage` is set when the request asked for it.
export type PlaywrightSpawn = (request: RunRequest) => Promise<{ report: string; coverage?: CoverageDumpLine[] }>;

type PlaywrightResult = { status: string; duration?: number; error?: { message?: string; stack?: string } };
type Spec = { title: string; file: string; line: number; tests: { results: PlaywrightResult[]; status?: string; annotations?: { type: string; description?: string }[] }[] };
type Suite = { title: string; file?: string; specs?: Spec[]; suites?: Suite[] };
type PlaywrightReport = { config: { rootDir: string }; suites: Suite[]; errors?: { message?: string }[]; stats?: { duration?: number } };

const posix = (path: string) => path.replaceAll("\\", "/");
// Terminal colour codes Playwright puts in its messages.
// biome-ignore lint/suspicious/noControlCharactersInRegex: strips ANSI colour codes
const ansi = /\u001b\[[0-9;]*m/g;

// The entries the shim attached as a `testorch-runtime` annotation; anything unusable is dropped.
function runtimeOf(annotations: { type: string; description?: string }[] | undefined): RuntimeEntry[] {
  const annotation = annotations?.find((a) => a.type === "testorch-runtime");
  if (!annotation?.description) return [];
  try {
    const parsed: unknown = JSON.parse(annotation.description);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry): RuntimeEntry[] =>
      entry && (entry.kind === "CONSOLE" || entry.kind === "NETWORK") && typeof entry.text === "string" ? [{ kind: entry.kind, text: entry.text }] : [],
    );
  } catch {
    return [];
  }
}

// Every spec with the describe titles above it; the top suite is the file and is not part of the name.
function specsOf(suite: Suite, titles: string[]): { spec: Spec; titles: string[] }[] {
  return [
    ...(suite.specs ?? []).map((spec) => ({ spec, titles })),
    ...(suite.suites ?? []).flatMap((child) => specsOf(child, [...titles, child.title])),
  ];
}

// Loaded with `--import` through NODE_OPTIONS: redirects the repo's `@playwright/test` to the shim.
const hookUrl = new URL("./playwright-hook.mjs", import.meta.url).href;

// Preloaded into each webServer process under coverage: serves the control endpoint the shim drives per test.
const serverPreloadUrl = new URL("./server-coverage.mjs", import.meta.url).href;
type ServerCoverage = { dir: string; root: string; nodeOptions?: string };

const configPattern = /^playwright\.config\.(ts|mts|js|mjs|cts|cjs)$/;

// Wraps the repo's config: one Chromium project, the controls pinned in `use`, and no retries.
// It sits next to the repo config so every relative path in that config still resolves.
// Under coverage it also gives each webServer entry the server preload and forces one worker, so one test's server hits are its own.
const wrapperConfig = (repoConfig: string, controls: Controls, server?: ServerCoverage): string =>
  [
    `import loaded from ${JSON.stringify(pathToFileURL(repoConfig).href)};`,
    `const base = loaded?.default ?? loaded;`,
    `const pinned = { browserName: "chromium", viewport: ${JSON.stringify(controls.viewport)}, timezoneId: ${JSON.stringify(controls.timeZone)}, locale: ${JSON.stringify(controls.locale)} };`,
    `const { projects, ...rest } = base;`,
    ...(server
      ? [
          `const serverEnv = { TEST_ORCHESTRATOR_SERVER_COVERAGE: ${JSON.stringify(posix(server.dir))}, TEST_ORCHESTRATOR_ROOT: ${JSON.stringify(posix(server.root))} };`,
          `const withPreload = (entry) => ({ ...entry, env: { ...entry.env, ...serverEnv, NODE_OPTIONS: [entry.env?.NODE_OPTIONS ?? ${JSON.stringify(server.nodeOptions ?? "")}, "--import ${serverPreloadUrl}"].filter(Boolean).join(" ") } });`,
          `const webServer = Array.isArray(rest.webServer) ? rest.webServer.map(withPreload) : rest.webServer ? withPreload(rest.webServer) : undefined;`,
        ]
      : []),
    `const chosen = (projects ?? []).find((project) => (project.use?.browserName ?? "chromium") === "chromium");`,
    `export default {`,
    `  ...rest,`,
    `  retries: 0,`,
    ...(server ? [`  workers: 1,`, `  ...(webServer ? { webServer } : {}),`] : []),
    `  use: { ...rest.use, ...pinned },`,
    `  ...(chosen ? { projects: [{ ...chosen, retries: 0, use: { ...chosen.use, ...pinned } }] } : {}),`,
    `};`,
  ].join("\n");

export const playwrightArgs = (tests: string[], configFile: string) => ["playwright", "test", "--reporter=json", `--config=${posix(configFile)}`, ...tests];

// The shim reads the controls and the coverage paths; the hook is loaded into every Playwright process, workers included.
// `coverage` holds a coverage run's paths: the dump the shim appends to, the marker file it writes once loaded, and the directory
// the app-server preloads list their control ports in.
export type PlaywrightCoveragePaths = { dump: string; marker: string; serverDir: string };
export const playwrightEnv = (env: RunRequest["env"], controls: Controls, root: string, coverage?: PlaywrightCoveragePaths): RunRequest["env"] => ({
  ...env,
  NODE_OPTIONS: [env.NODE_OPTIONS, `--import ${hookUrl}`].filter(Boolean).join(" "),
  TESTORCH_CONTROLS: JSON.stringify(controls),
  TEST_ORCHESTRATOR_ROOT: posix(root),
  ...(coverage
    ? { TEST_ORCHESTRATOR_COVERAGE_DUMP: coverage.dump, TEST_ORCHESTRATOR_SHIM_MARKER: coverage.marker, TEST_ORCHESTRATOR_SERVER_COVERAGE: posix(coverage.serverDir) }
    : {}),
});

// Playwright exits non-zero when tests fail, so only a failure to start is an error.
export type PlaywrightProcess = (args: string[], options: { cwd: string; env: RunRequest["env"] }) => Promise<void>;

const runProcess: PlaywrightProcess = (args, { cwd, env }) =>
  new Promise((resolve, reject) => {
    const child = spawnProcess("npx", quoteForShell(args, process.platform), { cwd, env, shell: process.platform === "win32", stdio: "ignore" });
    child.on("error", reject);
    child.on("close", () => resolve());
  });

// Runs Playwright in the repo through a wrapper config and returns the JSON report text; with `coverage`, also per-test coverage.
const spawnPlaywrightWith = (run: PlaywrightProcess): PlaywrightSpawn => async ({ root, tests, env, controls, coverage }) => {
  const repoConfig = readdirSync(root).find((file) => configPattern.test(file));
  if (!repoConfig) throw new Error("no playwright.config file at the root");
  const dir = mkdtempSync(join(tmpdir(), "testorch-"));
  const wrapper = join(root, `playwright.testorch-${randomBytes(4).toString("hex")}.config.mjs`);
  try {
    const dump = join(dir, "coverage.jsonl");
    const marker = join(dir, "shim-loaded");
    if (coverage) writeFileSync(dump, "");
    const serverDir = join(dir, "server");
    if (coverage) mkdirSync(serverDir);
    writeFileSync(wrapper, wrapperConfig(join(root, repoConfig), controls, coverage ? { dir: serverDir, root, nodeOptions: env.NODE_OPTIONS } : undefined));
    const reportFile = join(dir, "report.json");
    // The JSON reporter writes to this file instead of stdout.
    const childEnv = { ...playwrightEnv(env, controls, root, coverage ? { dump, marker, serverDir } : undefined), PLAYWRIGHT_JSON_OUTPUT_NAME: reportFile };
    await run(playwrightArgs(tests, wrapper), { cwd: root, env: childEnv });
    const report = readFileSync(reportFile, "utf8");
    // Host blocking and coverage both come from the shim; tests that ran without it loaded mean the hook missed the spec's import.
    if (coverage && !existsSync(marker) && parse(report, root).results.some((t) => t.status !== "skipped")) {
      throw new OrchestratorConfigError("playwright ran tests but the orchestrator shim never loaded, so there is no host blocking or per-test coverage; the specs probably import `@playwright/test` in a way the --import hook does not reach");
    }
    return { report, coverage: coverage ? parseCoverageDump(readFileSync(dump, "utf8")) : undefined };
  } finally {
    rmSync(wrapper, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
};

// Asks Playwright to list its tests with the repo's own config; the files come back relative to the root.
const listSpecsWith = (run: PlaywrightProcess) => async (root: string, env: RunRequest["env"]): Promise<string[]> => {
  const repoConfig = readdirSync(root).find((file) => configPattern.test(file));
  if (!repoConfig) throw new Error("no playwright.config file at the root");
  const dir = mkdtempSync(join(tmpdir(), "testorch-"));
  try {
    const reportFile = join(dir, "list.json");
    await run(["playwright", "test", "--list", "--reporter=json", `--config=${posix(join(root, repoConfig))}`], { cwd: root, env: { ...env, PLAYWRIGHT_JSON_OUTPUT_NAME: reportFile } });
    const report = JSON.parse(readFileSync(reportFile, "utf8")) as PlaywrightReport;
    // A spec that fails to load is missing from the suites; surface why instead of returning a listing that lacks it.
    if (report.errors?.length) throw new Error(report.errors.map((e) => (e.message ?? "unknown error").replace(ansi, "").split("\n")[0]).join("; "));
    return [...new Set(report.suites.map((file) => posix(relative(root, join(report.config.rootDir, file.file ?? file.title)))))];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

function parse(reportText: string, root: string, coverage?: CoverageDumpLine[]): RunOutcome {
  const report = JSON.parse(reportText) as PlaywrightReport;
  const results = report.suites.flatMap((file) =>
    specsOf(file, []).flatMap(({ spec, titles }) =>
      spec.tests.map((test): TestResult => {
        const last = test.results[test.results.length - 1];
        const raw = last?.error?.message?.replace(ansi, "");
        const lines = raw?.split("\n");
        const cut = lines?.findIndex((line) => frameLine.test(line)) ?? -1;
        const stack = (last?.error?.stack ?? "").replace(ansi, "").split("\n").filter((line) => frameLine.test(line)).map((line) => posix(line.trim()));
        const runtime = runtimeOf(test.annotations);
        return {
          file: posix(relative(root, join(report.config.rootDir, spec.file))),
          line: spec.line,
          name: [...titles, spec.title].join(" "),
          status: last?.status === "passed" ? "passed" : last?.status === "skipped" ? "skipped" : "failed",
          platform: "web",
          durationMs: last?.duration ?? 0,
          message: lines && (cut < 0 ? raw : lines.slice(0, Math.max(cut, 1)).join("\n")),
          stack: stack.filter((frame) => !frameworkFrame.test(frame)),
          ...(runtime.length ? { runtime } : {}),
        };
      }),
    ),
  );
  return { results, durationMs: report.stats?.duration, coverage: coverage?.map((entry) => resolveMappedLines(entry, root)) };
}

export function playwrightAdapter({ spawnProcess = runProcess, spawn = spawnPlaywrightWith(spawnProcess) }: { spawn?: PlaywrightSpawn; spawnProcess?: PlaywrightProcess } = {}): RunnerAdapter {
  return {
    name: "playwright",
    layer: "e2e",
    platforms: ["web"],
    // A playwright config file at the root.
    async detect(root) {
      return existsSync(root) && readdirSync(root).some((file) => configPattern.test(file));
    },
    listSpecs: listSpecsWith(spawnProcess),
    async run(request) {
      try {
        const { report, coverage } = await spawn(request);
        return parse(report, request.root, coverage);
      } catch (error) {
        throw new OrchestratorConfigError(`playwright produced no usable report: ${(error as Error).message}`);
      }
    },
  };
}
