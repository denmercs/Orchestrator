import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { REPO_PIPELINE_FILE } from "../shared/repo-pipeline";
import { CLEAN_INSTALL_USAGE, cleanInstallCheck, formatCleanInstall, parseCleanInstallArgs } from "./clean-install-check";

let dir: string;
let target: string;

const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8" });
const write = (path: string, text: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
};
const mtimes = (root: string) =>
  readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((f) => !f.startsWith(".git"))
    .map((f) => `${f}@${statSync(join(root, f)).mtimeMs}`)
    .sort();

// A made-up target repo with the loop's own folders committed, as a repo already on the loop has them.
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "clean-install-"));
  target = join(dir, "lantern-notes");
  mkdirSync(target);
  git(["init", "-q"], target);
  write(join(target, "README.md"), "# lantern\n");
  write(join(target, ".harness/state.md"), "# old story\n");
  write(join(target, ".orchestrator/pipeline.json"), '{"verify":{"commands":["make test"]}}\n');
  write(join(target, ".orchestrator/other.json"), "{}\n");
  git(["add", "-A"], target);
  git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], target);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("the clone loses .harness/ and .orchestrator/ and gets only the target's committed pipeline file", async () => {
  // Act
  const result = await cleanInstallCheck(target, { keep: true });

  // Assert
  try {
    assert.ok(existsSync(join(result.scratch, "README.md")));
    // The walk seeds `.harness/memory` in the clone, so only the target's committed `.harness/` content must be gone.
    assert.equal(existsSync(join(result.scratch, ".harness/state.md")), false);
    assert.deepEqual(readdirSync(join(result.scratch, ".orchestrator")), ["pipeline.json"]);
    assert.equal(readFileSync(join(result.scratch, REPO_PIPELINE_FILE), "utf8"), '{"verify":{"commands":["make test"]}}\n');
    assert.deepEqual(result.notes, []);
  } finally {
    rmSync(result.scratch, { recursive: true, force: true });
  }
});

test("a pipeline option replaces the target's pipeline file in the clone", async () => {
  // Arrange
  const other = join(dir, "other-pipeline.json");
  writeFileSync(other, '{"lint":"make lint"}\n');

  // Act
  const result = await cleanInstallCheck(target, { keep: true, pipeline: other });

  // Assert
  try {
    assert.equal(readFileSync(join(result.scratch, REPO_PIPELINE_FILE), "utf8"), '{"lint":"make lint"}\n');
  } finally {
    rmSync(result.scratch, { recursive: true, force: true });
  }
});

test("a target with no pipeline file gets {} and a note saying so", async () => {
  // Arrange
  git(["rm", "-q", REPO_PIPELINE_FILE], target);
  git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "drop"], target);

  // Act
  const result = await cleanInstallCheck(target, { keep: true });

  // Assert
  try {
    assert.equal(readFileSync(join(result.scratch, REPO_PIPELINE_FILE), "utf8").trim(), "{}");
    assert.deepEqual(result.notes, ["no pipeline file in the target; using {}"]);
  } finally {
    rmSync(result.scratch, { recursive: true, force: true });
  }
});

test("the target is left untouched and the scratch folder is deleted", async () => {
  // Arrange
  const before = mtimes(target);

  // Act
  const result = await cleanInstallCheck(target);

  // Assert
  assert.equal(git(["status", "--porcelain"], target), "");
  assert.deepEqual(mtimes(target), before);
  assert.ok(result.scratch.startsWith(tmpdir()));
  assert.equal(existsSync(result.scratch), false);
});

// Commit a repo shaped for the walk: a package.json, source files for the memory seed, a verify script in the
// repo and a lint command on PATH, with this pipeline file.
const shapeForWalk = (pipeline: string) => {
  write(join(target, "package.json"), '{"name":"lantern-notes"}\n');
  write(join(target, "src/notes.ts"), "export const notes = [];\n");
  write(join(target, "src/lamp.ts"), "export const lamp = 1;\n");
  write(join(target, "check.sh"), "#!/bin/sh\n");
  write(join(target, ".orchestrator/pipeline.json"), pipeline);
  git(["add", "-A"], target);
  git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "shape"], target);
};
const GOOD_PIPELINE = '{"verify":{"commands":["./check.sh"]},"lint":"node lint.mjs"}\n';
const failed = (steps: { name: string; ok: boolean }[]) => steps.filter((s) => !s.ok).map((s) => s.name);

test("a repo with a good pipeline file passes all seven steps of the walk", async () => {
  // Arrange
  shapeForWalk(GOOD_PIPELINE);

  // Act
  const result = await cleanInstallCheck(target);

  // Assert: each step ran on the clone and none failed.
  assert.deepEqual(
    result.steps.map((s) => s.name),
    ["pipeline read", "plan prompt", "verify", "lint", "memory", "telemetry", "factory read"],
  );
  assert.deepEqual(failed(result.steps), [], JSON.stringify(result.steps));
});

test("a broken pipeline file fails the pipeline read step with the parse error", async () => {
  // Arrange
  shapeForWalk('{"verify": oops\n');

  // Act
  const result = await cleanInstallCheck(target);

  // Assert
  const step = result.steps.find((s) => s.name === "pipeline read");
  assert.equal(step?.ok, false);
  assert.ok(step?.detail, "the failed step says why");
});

test("a pipeline file with no verify block fails only the verify step", async () => {
  // Arrange
  shapeForWalk('{"lint":"node lint.mjs"}\n');

  // Act
  const result = await cleanInstallCheck(target);

  // Assert
  assert.deepEqual(failed(result.steps), ["verify"]);
});

test("a pipeline file with no lint command fails only the lint step", async () => {
  // Arrange
  shapeForWalk('{"verify":{"commands":["./check.sh"]}}\n');

  // Act
  const result = await cleanInstallCheck(target);

  // Assert
  assert.deepEqual(failed(result.steps), ["lint"]);
});

test("a verify command whose first word resolves nowhere fails the verify step and names it", async () => {
  // Arrange
  shapeForWalk('{"verify":{"commands":["./missing.sh"]},"lint":"node lint.mjs"}\n');

  // Act
  const result = await cleanInstallCheck(target);

  // Assert
  assert.deepEqual(failed(result.steps), ["verify"]);
  assert.match(result.steps.find((s) => s.name === "verify")?.detail ?? "", /missing\.sh/);
});

test("an absolute verify command that exists passes the verify step", async () => {
  // Arrange: the running node binary is an absolute path that exists outside the clone.
  shapeForWalk(JSON.stringify({ verify: { commands: [`${process.execPath} check.mjs`] }, lint: "node lint.mjs" }));

  // Act
  const result = await cleanInstallCheck(target);

  // Assert
  assert.deepEqual(failed(result.steps), [], JSON.stringify(result.steps));
});

test("a verify command run through .harness/bin/brief passes, since the plugin writes brief into the worktree", async () => {
  // Arrange: the clone has no .harness/, so brief is not there yet.
  shapeForWalk('{"verify":{"commands":[".harness/bin/brief ./check.sh"]},"lint":".harness/bin/brief node lint.mjs"}\n');

  // Act
  const result = await cleanInstallCheck(target);

  // Assert
  assert.deepEqual(failed(result.steps), [], JSON.stringify(result.steps));
});

test("a repo with no package.json fails the plan prompt step, since the prompt names npm test", async () => {
  // Arrange
  shapeForWalk(GOOD_PIPELINE);
  git(["rm", "-q", "package.json"], target);
  git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "drop"], target);

  // Act
  const result = await cleanInstallCheck(target);

  // Assert
  assert.deepEqual(failed(result.steps), ["plan prompt"]);
  assert.match(result.steps.find((s) => s.name === "plan prompt")?.detail ?? "", /npm test.*package\.json/);
});

// A made-up Orchestrator source root, so the scan's findings don't depend on the live code.
const sourceRoot = () => {
  const root = join(dir, "orchestrator-src");
  write(join(root, "server/x.ts"), ["// nothing to see", 'run("npm test");', 'read("CONTEXT.md");', 'if (repo === "lantern-notes") skip();', 'read("docs/context/loop.md");'].join("\n"));
  write(join(root, "shared/y.ts"), 'const manifest = "package.json";\n');
  // Tests and non-TypeScript files are not scanned.
  write(join(root, "server/x.test.ts"), 'run("npm test"); read("CONTEXT.md"); // lantern-notes\n');
  write(join(root, "server/notes.md"), "npm test, CONTEXT.md, lantern-notes\n");
  return root;
};

test("a repo with no package.json, CONTEXT.md or docs/context gets a file:line finding for each line assuming them, and for its own name", async () => {
  // Arrange: the target from beforeEach has none of the three.
  const root = sourceRoot();

  // Act
  const result = await cleanInstallCheck(target, { sourceRoot: root });

  // Assert
  assert.deepEqual(result.findings, [
    { file: "server/x.ts", line: 2, why: "assumes package.json (npm test); the repo has none" },
    { file: "server/x.ts", line: 3, why: "assumes CONTEXT.md; the repo has none" },
    { file: "server/x.ts", line: 4, why: "names the repo lantern-notes" },
    { file: "server/x.ts", line: 5, why: "assumes docs/context; the repo has none" },
    { file: "shared/y.ts", line: 1, why: "assumes package.json (npm test); the repo has none" },
  ]);
});

test("a repo that has package.json, CONTEXT.md and docs/context gets only the finding for its own name", async () => {
  // Arrange
  write(join(target, "CONTEXT.md"), "# terms\n");
  write(join(target, "docs/context/loop.md"), "# loop\n");
  shapeForWalk(GOOD_PIPELINE);
  const root = sourceRoot();

  // Act
  const result = await cleanInstallCheck(target, { sourceRoot: root });

  // Assert
  assert.deepEqual(result.findings, [{ file: "server/x.ts", line: 4, why: "names the repo lantern-notes" }]);
});

test("comment lines are not assumptions: a line starting //, /* or * gives no finding", async () => {
  // Arrange
  const root = join(dir, "orchestrator-src");
  write(join(root, "server/z.ts"), ["// reads CONTEXT.md", "/* npm test, lantern-notes */", " * docs/context/loop.md", 'read("CONTEXT.md");'].join("\n"));

  // Act
  const result = await cleanInstallCheck(target, { sourceRoot: root });

  // Assert
  assert.deepEqual(result.findings, [{ file: "server/z.ts", line: 4, why: "assumes CONTEXT.md; the repo has none" }]);
});

test("a file that checks for CONTEXT.md and docs/context before naming them gives no finding for them; an unguarded file still does", async () => {
  // Arrange: the target has neither file. The guarded file tests for each path before its prompt names it.
  const root = join(dir, "orchestrator-src");
  write(
    join(root, "server/guarded.ts"),
    [
      'const hasIndex = existsSync(join(root, "CONTEXT.md"));',
      "const hasAreas = existsSync(join(root, 'docs/context'));",
      'const read = hasIndex ? "CONTEXT.md, " : "";',
      'const note = hasAreas ? " (an area file under docs/context/ can be)" : "";',
    ].join("\n"),
  );
  write(join(root, "server/unguarded.ts"), 'read("CONTEXT.md"); read("docs/context/loop.md");\n');

  // Act
  const result = await cleanInstallCheck(target, { sourceRoot: root });

  // Assert
  assert.deepEqual(result.findings, [
    { file: "server/unguarded.ts", line: 1, why: "assumes CONTEXT.md; the repo has none" },
    { file: "server/unguarded.ts", line: 1, why: "assumes docs/context; the repo has none" },
  ]);
});

test("an existsSync line does not hide package.json findings in the same file", async () => {
  // Arrange: the target has no package.json. The file tests for it, yet still names `npm test` elsewhere.
  const root = join(dir, "orchestrator-src");
  write(join(root, "server/runner.ts"), ['const has = existsSync(join(root, "package.json"));', 'run("npm test");'].join("\n"));

  // Act
  const result = await cleanInstallCheck(target, { sourceRoot: root });

  // Assert: only the CONTEXT.md/docs/context keys are guardable
  assert.deepEqual(result.findings, [
    { file: "server/runner.ts", line: 1, why: "assumes package.json (npm test); the repo has none" },
    { file: "server/runner.ts", line: 2, why: "assumes package.json (npm test); the repo has none" },
  ]);
});

test("a target that is the source repo itself gets no name findings", async () => {
  // Arrange: the source root's origin has the target's repo name, as when the check runs on its own checkout.
  const root = sourceRoot();
  git(["init", "-q"], root);
  git(["remote", "add", "origin", "https://example.com/team/lantern-notes.git"], root);

  // Act
  const result = await cleanInstallCheck(target, { sourceRoot: root });

  // Assert
  assert.equal(
    result.findings.filter((f) => f.why.startsWith("names the repo")).length,
    0,
    JSON.stringify(result.findings),
  );
  assert.ok(result.findings.length > 0, "the missing-file keys still scan");
});

const cli = (...args: string[]) =>
  spawnSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "clean-install-check.mjs"), ...args], {
    encoding: "utf8",
  });

test("the command prints the step list and the needed changes for a repo and exits 0", () => {
  // Act: the live code decides which findings there are; the fixture-root tests prove the findings themselves.
  const out = cli(target);

  // Assert
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^ {2}ok {3}pipeline read$/m);
  assert.match(out.stdout, /^ {2}fail {1}plan prompt — /m);
  assert.match(out.stdout, /^Needed changes(: none| \(\d+\):)$/m);
});

test("the command exits 1 with a message on stderr when the target does not exist", () => {
  // Act
  const out = cli(join(dir, "no-such-repo"));

  // Assert
  assert.equal(out.status, 1);
  assert.match(out.stderr, /no-such-repo/);
  assert.doesNotMatch(out.stdout, /Needed changes/);
});

test("the command exits 1 with the usage on a bad argument", () => {
  // Act
  const out = cli(target, "--bogus");

  // Assert
  assert.equal(out.status, 1);
  assert.match(out.stderr, /Unknown flag --bogus/);
  assert.ok(out.stderr.includes(CLEAN_INSTALL_USAGE), out.stderr);
});

test("parseCleanInstallArgs reads the target, --pipeline and --keep, and refuses a missing target or pipeline file", () => {
  assert.deepEqual(parseCleanInstallArgs(["repo", "--pipeline", "p.json", "--keep"]), { target: "repo", pipeline: "p.json", keep: true });
  assert.deepEqual(parseCleanInstallArgs(["repo"]), { target: "repo", pipeline: undefined, keep: false });
  assert.throws(() => parseCleanInstallArgs([]), /target/);
  assert.throws(() => parseCleanInstallArgs(["repo", "--pipeline"]), /--pipeline/);
  assert.throws(() => parseCleanInstallArgs(["a", "b"]), /one target/);
});

test("formatCleanInstall says none when there are no findings and names the scratch folder when kept", () => {
  // Arrange
  const result = { scratch: "/tmp/clean-install-x", notes: ["no pipeline file in the target; using {}"], steps: [{ name: "lint", ok: true }], findings: [] };

  // Act
  const kept = formatCleanInstall(result, true);
  const dropped = formatCleanInstall(result, false);

  // Assert
  assert.equal(kept, "no pipeline file in the target; using {}\nSteps:\n  ok   lint\nNeeded changes: none\nScratch clone kept at /tmp/clean-install-x");
  assert.equal(dropped, "no pipeline file in the target; using {}\nSteps:\n  ok   lint\nNeeded changes: none");
});
