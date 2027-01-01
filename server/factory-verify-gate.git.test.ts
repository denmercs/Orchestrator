// The factory verify gate against real git and the real detached runner: a temp repo with a pipeline.json, a slice worktree,
// and the step polled until the run is done.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { factoryVerifyStep } from "./factory-verify-gate";
import { readFactory, sliceDir } from "./factory-layout";
import { finishVerify, readVerify, realLauncherPorts, startVerify } from "./verify-run";
import { realVerifyDriver, type VerifyDriver } from "./verify-gate";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const put = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

// A repo whose `origin/main` is a base commit, with a slice worktree (the repo itself) on top of it. check.js fails while
// feature.txt says "broken"; lint.js prints the files it was given and fails on bad.js. untouched.js is in the base.
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "factory-verify-git-")));
  dirs.push(root);
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "user.name", "t");
  put(join(repo, ".orchestrator", "pipeline.json"), JSON.stringify({ verify: { commands: ["node check.js"], timeoutMinutes: 2 }, lint: "node lint.js" }));
  put(join(repo, "check.js"), `process.exit(require("fs").readFileSync("feature.txt", "utf8").includes("broken") ? 1 : 0);\n`);
  put(join(repo, "lint.js"), `const files = process.argv.slice(2);\nconsole.log("linted: " + files.join(" "));\nprocess.exit(files.includes("bad.js") ? 1 : 0);\n`);
  put(join(repo, "untouched.js"), "module.exports = 1;\n");
  put(join(repo, "feature.txt"), "ok\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  const home = join(root, ".harness", "factory");
  put(join(home, "project.md"), "Ship the thing.\n");
  put(join(home, "missions", "m1", "mission.md"), "Outcome: one slice lands.\n");
  const dir = sliceDir(root, "m1", "s1");
  put(join(dir, "spec.md"), "Fix the widget.\n");
  put(join(dir, "state.md"), `---\nphase: build\nrun: on\nkind: ship\nworktree: ${repo}\n---\n`);
  const jobs: VerifyDriver = (() => {
    const ports = realLauncherPorts({ home: join(root, "home"), tmp: join(root, "tmp") });
    return { ...realVerifyDriver, start: (job) => startVerify(job, ports), read: (id) => readVerify(id, ports), finish: (id) => finishVerify(id, ports) };
  })();
  return { root, repo, dir, driver: jobs, slice: () => readFactory(root).missions[0]?.slices[0] };
}

async function untilDone(step: () => Promise<string[] | null>): Promise<string[]> {
  for (let tries = 0; tries < 300; tries++) {
    const result = await step();
    if (result !== null) return result;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("verify did not finish");
}

// The step's problem list; a `{ setup }` answer is not expected from these runs.
const problemList = (step: string[] | { setup: string } | null) => (step !== null && !Array.isArray(step) ? assert.fail(step.setup) : step);

test("the real runner fails a broken head with the command and tail, lints only the changed files, then passes the fixed head", async () => {
  // Arrange: a head that breaks check.js and adds a file the linter rejects
  const f = fixture();
  const slice = f.slice();
  assert.ok(slice);
  put(join(f.repo, "feature.txt"), "broken\n");
  put(join(f.repo, "bad.js"), "x\n");
  git(f.repo, "add", ".");
  git(f.repo, "commit", "-q", "-m", "break it");
  const broken = git(f.repo, "rev-parse", "HEAD");
  // Act
  const failed = await untilDone(async () => problemList(await factoryVerifyStep(f.root, slice, broken, { driver: f.driver })));
  // Assert: both failing rows come back; lint saw only the changed files, never untouched.js
  assert.equal(failed.length, 1);
  assert.match(failed[0]!, /`node check\.js` failed \(exit 1\)/);
  assert.match(failed[0]!, /`node lint\.js` failed on the changed files \(exit 1\):\nlinted: bad\.js feature\.txt$/m);
  assert.doesNotMatch(failed[0]!, /untouched\.js/);
  const log = JSON.parse(readFileSync(join(f.dir, "logs", "verify-gate.json"), "utf8"));
  assert.equal(log.sha, broken);
  assert.equal(log.ok, false);

  // Arrange: the fix, and only the fix, is left for lint to see
  put(join(f.repo, "feature.txt"), "fixed\n");
  git(f.repo, "rm", "-q", "bad.js");
  git(f.repo, "commit", "-q", "-am", "fix it");
  const fixed = git(f.repo, "rev-parse", "HEAD");
  // Act
  const passed = await untilDone(async () => problemList(await factoryVerifyStep(f.root, slice, fixed, { driver: f.driver })));
  // Assert
  assert.deepEqual(passed, []);
  const rerun = JSON.parse(readFileSync(join(f.dir, "logs", "verify-gate.json"), "utf8"));
  assert.equal(rerun.ok, true);
  assert.equal(rerun.sha, fixed);
  assert.deepEqual(rerun.commands.filter((c: { kind?: string }) => c.kind === "lint").map((c: { lintFiles: number }) => c.lintFiles), [1]);
});
