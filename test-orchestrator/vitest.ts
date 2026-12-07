import { spawn as spawnProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { quoteForShell } from "./shell-args.ts";
import { OrchestratorConfigError } from "./types.ts";
import type { Controls, RunOutcome, RunRequest, RunnerAdapter, TestResult } from "./types.ts";

export type VitestSpawn = (request: RunRequest) => Promise<string>;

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

const setupFile = posix(fileURLToPath(new URL("./vitest-setup.ts", import.meta.url)));

// Vitest 3 has no --setupFiles flag, so the setup file rides in a wrapper config that merges the repo's own config.
const configNames = ["vitest.config", "vite.config"].flatMap((base) => ["ts", "mts", "js", "mjs", "cts", "cjs"].map((ext) => `${base}.${ext}`));

export const wrapperConfig = (root: string, repoConfig: string | undefined): string =>
  [
    `import { createRequire } from "node:module";`,
    `const { mergeConfig } = createRequire(${JSON.stringify(posix(root) + "/")})("vitest/config");`,
    repoConfig ? `const base = (await import(${JSON.stringify(pathToFileURL(repoConfig).href)})).default;` : "const base = {};",
    `const resolved = typeof base === "function" ? await base({ command: "serve", mode: "test" }) : base;`,
    `export default mergeConfig({ root: ${JSON.stringify(posix(root))} }, mergeConfig(resolved, { test: { setupFiles: [${JSON.stringify(setupFile)}] } }));`,
  ].join("\n");

export const vitestArgs = (outputFile: string, tests: string[], controls: Controls, configFile: string) => [
  "vitest",
  "run",
  "--reporter=json",
  `--outputFile=${outputFile}`,
  "--includeTaskLocation",
  `--config=${posix(configFile)}`,
  `--sequence.seed=${controls.seed}`,
  ...tests,
];

// The child reads the controls as JSON in the setup file; TZ is set before the worker starts.
export const vitestEnv = (env: RunRequest["env"], controls: Controls): RunRequest["env"] => ({
  ...env,
  TESTORCH_CONTROLS: JSON.stringify(controls),
  TZ: controls.timeZone,
});

// Runs Vitest in the repo with the JSON reporter and returns the report text.
const spawnVitest: VitestSpawn = ({ root, tests, env, controls }) =>
  new Promise((resolve, reject) => {
    const dir = mkdtempSync(join(tmpdir(), "testorch-"));
    const outputFile = join(dir, "report.json");
    const repoConfig = configNames.map((name) => join(root, name)).find((file) => existsSync(file));
    const configFile = join(dir, "vitest.testorch.config.mjs");
    writeFileSync(configFile, wrapperConfig(root, repoConfig));
    const args = vitestArgs(outputFile, tests, controls, configFile);
    const child = spawnProcess("npx", quoteForShell(args, process.platform), { cwd: root, env: vitestEnv(env, controls), shell: process.platform === "win32", stdio: "ignore" });
    child.on("error", reject);
    // Vitest exits non-zero when tests fail; the report is what matters.
    child.on("close", () => {
      try {
        resolve(readFileSync(outputFile, "utf8"));
      } catch (error) {
        reject(error);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

function parse(reportText: string, root: string): RunOutcome {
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
  return { results, durationMs };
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
        return parse(await spawn(request), request.root);
      } catch (error) {
        // No readable report means vitest never ran properly; failing tests still produce one.
        throw new OrchestratorConfigError(`vitest produced no usable report: ${(error as Error).message}`);
      }
    },
  };
}
