import { spawn as spawnProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { OrchestratorConfigError } from "./types.ts";
import type { RunRequest, RunnerAdapter, TestResult } from "./types.ts";

export type VitestSpawn = (request: RunRequest) => Promise<string>;

type AssertionResult = {
  fullName: string;
  status: string;
  duration?: number;
  failureMessages: string[];
  location?: { line: number };
};
type VitestReport = { testResults: { name: string; assertionResults: AssertionResult[] }[] };

const posix = (path: string) => path.replaceAll("\\", "/");
// Frames from the framework or the runtime say nothing about the repo's own code.
const frameworkFrame = /node_modules\/|node:internal|@vitest|vitest\/dist/;

// Runs Vitest in the repo with the JSON reporter and returns the report text.
const spawnVitest: VitestSpawn = ({ root, tests, env }) =>
  new Promise((resolve, reject) => {
    const dir = mkdtempSync(join(tmpdir(), "testorch-"));
    const outputFile = join(dir, "report.json");
    const args = ["vitest", "run", "--reporter=json", `--outputFile=${outputFile}`, "--includeTaskLocation", ...tests];
    const child = spawnProcess("npx", args, { cwd: root, env, shell: process.platform === "win32", stdio: "ignore" });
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

function parse(reportText: string, root: string): TestResult[] {
  const report = JSON.parse(reportText) as VitestReport;
  return report.testResults.flatMap((file) =>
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
