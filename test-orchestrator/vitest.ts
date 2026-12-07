import { spawn as spawnProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { frameLine, frameworkFrame } from "./frames.ts";
import { quoteForShell } from "./shell-args.ts";
import { OrchestratorConfigError } from "./types.ts";
import type { RunOutcome, RunRequest, RunnerAdapter, TestResult } from "./types.ts";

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

// The pattern is one argv element (spaces and regex characters intact); quoteForShell handles it on Windows.
export const vitestArgs = ({ tests, testNamePattern, shuffleSeed }: RunRequest, outputFile = "report.json") => [
  "vitest", "run", "--reporter=json", `--outputFile=${outputFile}`, "--includeTaskLocation", ...tests,
  ...(testNamePattern === undefined ? [] : ["-t", testNamePattern]),
  ...(shuffleSeed === undefined ? [] : ["--sequence.shuffle", `--sequence.seed=${shuffleSeed}`]),
];

// Runs Vitest in the repo with the JSON reporter and returns the report text.
const spawnVitest: VitestSpawn = (request) =>
  new Promise((resolve, reject) => {
    const dir = mkdtempSync(join(tmpdir(), "testorch-"));
    const outputFile = join(dir, "report.json");
    const args = vitestArgs(request, outputFile);
    const child = spawnProcess("npx", quoteForShell(args, process.platform), { cwd: request.root, env: request.env, shell: process.platform === "win32", stdio: "ignore" });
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
