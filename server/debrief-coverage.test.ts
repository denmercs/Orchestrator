import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import { listTests, pickTests, ranLines, recordScenarios, runTest, testFiles } from "./debrief-coverage";
import { type ChangedFile, changedFiles } from "./debrief-git";

// Other test files run at the same time and make their own debrief-cov-* folders in the shared tmpdir, which the
// "no folder left behind" cases would read as leaks. A private TMPDIR keeps this file's tmpdir() to itself.
const privateTmp = realpathSync(mkdtempSync(join(tmpdir(), "debrief-coverage-root-")));
process.env.TMPDIR = privateTmp;
after(() => rmSync(privateTmp, { recursive: true, force: true }));

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

// main has untouched.test.mjs (a test) and gone.test.mjs; the branch adds one test file per import form,
// a plain module, a file that only talks about node:test, and deletes gone.test.mjs.
const repo = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "debrief-coverage-")));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src/untouched.test.mjs"), 'import { test } from "node:test";\n');
  writeFileSync(join(dir, "src/gone.test.mjs"), 'import { test } from "node:test";\n');
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  const base = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-q", "-b", "feature");
  writeFileSync(join(dir, "src/b-from.test.mjs"), 'import { test } from "node:test";\n');
  writeFileSync(join(dir, "src/a-single.test.mjs"), "import { test } from 'node:test';\n");
  writeFileSync(join(dir, "src/c-require.test.cjs"), 'const { test } = require("node:test");\n');
  writeFileSync(join(dir, "src/d-dynamic.test.mjs"), 'const { test } = await import("node:test");\n');
  writeFileSync(join(dir, "src/plain.mjs"), "export const one = 1;\n");
  writeFileSync(join(dir, "src/notes.md"), 'import { test } from "node:test";\n');
  writeFileSync(join(dir, "src/prose.mjs"), "// run these with node:test, not jest\nexport const two = 2;\n");
  unlinkSync(join(dir, "src/gone.test.mjs"));
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "work");
  return { dir, base, head: git(dir, "rev-parse", "HEAD") };
};

test("testFiles keeps changed source files importing node:test, sorted by path", async () => {
  const { dir, base, head } = repo();
  const changed = await changedFiles(dir, base, head);
  // Every import form counts; plain modules, prose, markdown, the deleted file and the unchanged test do not.
  assert.deepEqual(await testFiles(dir, head, changed), [
    "src/a-single.test.mjs",
    "src/b-from.test.mjs",
    "src/c-require.test.cjs",
    "src/d-dynamic.test.mjs",
  ]);
});

test("testFiles is empty when no changed file imports node:test", async () => {
  const { dir, head } = repo();
  assert.deepEqual(await testFiles(dir, head, [{ path: "src/plain.mjs", status: "A" }]), []);
});

test("ranLines keeps lines whose innermost range ran, skipping blank lines and count-0 blocks", () => {
  const text = [
    "function f(x) {",
    "  if (x) {",
    "    a();",
    "  } else {",
    "    b();",
    "  }",
    "",
    "  return 1;",
    "}",
  ].join("\n");
  // Hand-written V8 ranges: the whole function ran once, but the else block (from its "{" to its "}") never did.
  const elseStart = text.indexOf("{", text.indexOf("else"));
  const elseEnd = text.indexOf("}", elseStart) + 1;
  const functions = [
    {
      ranges: [
        { startOffset: 0, endOffset: text.length, count: 1 },
        { startOffset: elseStart, endOffset: elseEnd, count: 0 },
      ],
    },
  ];
  // Lines 1-4 and 8-9 ran (line 4's "}" sits before the else block opens); 5-6 are inside it; 7 is blank.
  assert.deepEqual(ranLines(text, functions), [1, 2, 3, 4, 8, 9]);
});

// A repo like the temp one above, with package.json's `node --test` script and one describe holding two tests.
const pickRepo = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "debrief-coverage-")));
  dirs.push(dir);
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "t", private: true, scripts: { test: "node --test" } }));
  writeFileSync(
    join(dir, "src/pick.test.mjs"),
    'import { describe, test } from "node:test";\n' +
      'describe("pick", () => {\n  test("b", () => {});\n  test("a", () => {});\n});\n',
  );
  writeFileSync(join(dir, "src/broken.test.mjs"), 'import { test } from "node:test";\ntest("x", () => {\n');
  return dir;
};

test("listTests names the leaf tests as describe > test, sorted, with no problem", async () => {
  const dir = pickRepo();
  assert.deepEqual(await listTests(dir, "src/pick.test.mjs"), { names: ["pick > a", "pick > b"] });
});

test("listTests gives no names and one problem line for a file that cannot run", async () => {
  const dir = pickRepo();
  const expected = (file: string) => ({ names: [], problem: `scenarios: could not list the tests in ${file}` });
  // A syntax error and a missing file both yield no passing or failing test.
  assert.deepEqual(await listTests(dir, "src/broken.test.mjs"), expected("src/broken.test.mjs"));
  assert.deepEqual(await listTests(dir, "src/missing.test.mjs"), expected("src/missing.test.mjs"));
});

// A module with one line per branch (lines 3 and 5), and a test file calling each branch from its own test.
const branchRepo = (extraTests = "") => {
  const dir = pickRepo();
  writeFileSync(
    join(dir, "src/pick.mjs"),
    'export function pick(x) {\n  if (x) {\n    return "yes";\n  } else {\n    return "no";\n  }\n}\n',
  );
  writeFileSync(
    join(dir, "src/branch.test.mjs"),
    'import { describe, test } from "node:test";\nimport assert from "node:assert/strict";\nimport { pick } from "./pick.mjs";\n' +
      'describe("pick", () => {\n' +
      '  test("a", () => assert.equal(pick(true), "yes"));\n' +
      '  test("b", () => assert.equal(pick(false), "no"));\n' +
      '  test("wrong", () => assert.equal(pick(true), "no"));\n' +
      extraTests +
      "});\n",
  );
  return dir;
};

const covFolders = () => readdirSync(tmpdir()).filter((name) => name.startsWith("debrief-cov-"));

test("runTest passes each test and maps only the branch it ran to lines of the changed file", async () => {
  const dir = branchRepo();
  const before = covFolders();
  const a = await runTest(dir, "src/branch.test.mjs", "pick > a", ["src/pick.mjs"]);
  const b = await runTest(dir, "src/branch.test.mjs", "pick > b", ["src/pick.mjs"]);
  // Line 3 is the if branch, line 5 the else branch; each test reaches only its own.
  assert.ok("passed" in a && a.passed);
  assert.ok("passed" in b && b.passed);
  assert.ok("lines" in a && "lines" in b);
  assert.ok(a.lines["src/pick.mjs"].includes(3) && !a.lines["src/pick.mjs"].includes(5));
  assert.ok(b.lines["src/pick.mjs"].includes(5) && !b.lines["src/pick.mjs"].includes(3));
  // Only the changed paths are mapped, and the temp folder is gone.
  assert.deepEqual(Object.keys(a.lines), ["src/pick.mjs"]);
  assert.deepEqual(covFolders(), before);
});

test("runTest reports a failing test as passed false, still with its lines", async () => {
  const dir = branchRepo();
  const result = await runTest(dir, "src/branch.test.mjs", "pick > wrong", ["src/pick.mjs"]);
  assert.ok("passed" in result && !result.passed);
  assert.ok(result.lines["src/pick.mjs"].includes(3));
});

test("runTest gives a problem line for a test that outlives the timeout, and leaves no temp folder", async () => {
  const dir = branchRepo('  test("slow", async () => { await new Promise((resolve) => setTimeout(resolve, 2000)); });\n');
  const before = covFolders();
  const result = await runTest(dir, "src/branch.test.mjs", "pick > slow", ["src/pick.mjs"], 500);
  assert.deepEqual(result, { problem: "scenarios: pick > slow timed out after 0.5s" });
  assert.deepEqual(covFolders(), before);
});

test("runTest gives a problem line when the named test never runs", async () => {
  const dir = branchRepo();
  const result = await runTest(dir, "src/branch.test.mjs", "pick > nope", ["src/pick.mjs"]);
  assert.deepEqual(result, { problem: "scenarios: pick > nope did not run" });
});

// branchRepo, committed: a git repo whose HEAD holds pick.mjs plus the given extra files.
const committed = (files: Record<string, string> = {}) => {
  const dir = branchRepo();
  for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, path), text);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "work");
  return { dir, head: git(dir, "rev-parse", "HEAD") };
};

const added = (...paths: string[]): ChangedFile[] => paths.map((path) => ({ path, status: "A" }));
const TWO =
  'import { describe, test } from "node:test";\nimport { pick } from "./pick.mjs";\n' +
  'describe("pick", () => {\n  test("b", () => pick(false));\n  test("a", () => pick(true));\n});\n';

test("recordScenarios gives one scenario per test, sorted, each with only its own branch lines", async () => {
  const { dir, head } = committed({ "src/two.test.mjs": TWO });
  const result = await recordScenarios({ worktree: dir, head, changed: added("src/pick.mjs", "src/two.test.mjs") });
  assert.deepEqual(result.problems, []);
  assert.deepEqual(
    result.scenarios.map(({ name, file, passed }) => ({ name, file, passed })),
    [
      { name: "pick > a", file: "src/two.test.mjs", passed: true },
      { name: "pick > b", file: "src/two.test.mjs", passed: true },
    ],
  );
  const [a, b] = result.scenarios.map((scenario) => scenario.lines["src/pick.mjs"]);
  assert.ok(a.includes(3) && !a.includes(5));
  assert.ok(b.includes(5) && !b.includes(3));
});

test("recordScenarios gives no scenarios and one problem line when the PR has no test file", async () => {
  const { dir, head } = committed();
  const result = await recordScenarios({ worktree: dir, head, changed: added("src/pick.mjs") });
  assert.deepEqual(result, { scenarios: [], problems: ["scenarios: no node:test file in this PR, so none were recorded"] });
});

test("recordScenarios runs nothing when the worktree is not at the head commit", async () => {
  const { dir, head } = committed({ "src/two.test.mjs": TWO });
  writeFileSync(join(dir, "marker.txt"), "x");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "later");
  const before = covFolders();
  const result = await recordScenarios({ worktree: dir, head, changed: added("src/pick.mjs", "src/two.test.mjs") });
  assert.deepEqual(result, { scenarios: [], problems: ["scenarios: the worktree is not at the head commit, so none were recorded"] });
  assert.deepEqual(covFolders(), before);
});

test("recordScenarios keeps a finished scenario when another one times out, with one problem line", async () => {
  // Sleeps only in a recorded run (NODE_V8_COVERAGE is set), so the listing run finishes in time.
  const slow =
    'import { describe, test } from "node:test";\ndescribe("pick", () => {\n  test("a", () => {});\n' +
    '  test("slow", async () => { if (process.env.NODE_V8_COVERAGE) await new Promise((resolve) => setTimeout(resolve, 30_000)); });\n});\n';
  const { dir, head } = committed({ "src/slow.test.mjs": slow });
  // The budget covers npm startup for the listing run and for "a", which can pass 500 ms under load; 4 s leaves room.
  const result = await recordScenarios({ worktree: dir, head, changed: added("src/pick.mjs", "src/slow.test.mjs"), timeoutMs: 4000 });
  assert.deepEqual(result.scenarios.map((scenario) => scenario.name), ["pick > a"]);
  assert.deepEqual(result.problems, ["scenarios: pick > slow timed out after 4s"]);
});

test("pickTests sorts by name, keeps the first file for a repeated name, and caps at 8", () => {
  const found = [
    { file: "src/b.test.mjs", name: "s > dup" },
    { file: "src/a.test.mjs", name: "s > dup" },
    { file: "src/a.test.mjs", name: "s > z" },
    ...["1", "2", "3", "4", "5", "6", "7", "8"].map((n) => ({ file: "src/a.test.mjs", name: `s > t${n}` })),
  ];
  const { tests, problems } = pickTests(found);
  // dup stays from a.test.mjs (found first by path); 10 distinct names remain, 8 kept by name.
  assert.deepEqual(tests.map((test) => test.name), ["s > dup", "s > t1", "s > t2", "s > t3", "s > t4", "s > t5", "s > t6", "s > t7"]);
  assert.equal(tests[0].file, "src/a.test.mjs");
  assert.deepEqual(problems, [
    'scenarios: "s > dup" is in two test files, kept the one in src/a.test.mjs',
    "scenarios: 10 tests found, kept the first 8",
  ]);
  assert.deepEqual(pickTests([{ file: "f", name: "x" }]), { tests: [{ file: "f", name: "x" }], problems: [] });
});

test("recordScenarios passes its timeout to the listing run, so a file that hangs there gives one problem line", async () => {
  // Arrange: every run of this file sleeps past the timeout, the listing run included
  const hang =
    'import { test } from "node:test";\n' + 'test("hang", async () => { await new Promise((resolve) => setTimeout(resolve, 3000)); });\n';
  const { dir, head } = committed({ "src/hang.test.mjs": hang });
  // Act
  const result = await recordScenarios({ worktree: dir, head, changed: added("src/pick.mjs", "src/hang.test.mjs"), timeoutMs: 500 });
  // Assert
  assert.deepEqual(result, { scenarios: [], problems: ["scenarios: could not list the tests in src/hang.test.mjs"] });
});

test("listTests gives one problem line when the npm test script names a file, since node then ignores our reporter flags", async () => {
  // Arrange: flags placed after a positional file are taken as more files, so no events are logged
  const dir = pickRepo();
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "t", private: true, scripts: { test: "node --test src/other.test.mjs" } }));
  writeFileSync(join(dir, "src/other.test.mjs"), 'import { test } from "node:test";\ntest("elsewhere", () => {});\n');
  // Act / Assert
  assert.deepEqual(await listTests(dir, "src/pick.test.mjs"), { names: [], problem: "scenarios: could not list the tests in src/pick.test.mjs" });
});

test("recordScenarios gives one problem line when a changed file has uncommitted edits", async () => {
  // Arrange: pick.mjs is edited after the head commit, so its line numbers would no longer match head
  const { dir, head } = committed({ "src/two.test.mjs": TWO });
  writeFileSync(join(dir, "src/pick.mjs"), `// new first line\n${readFileSync(join(dir, "src/pick.mjs"), "utf8")}`);
  // Act
  const result = await recordScenarios({ worktree: dir, head, changed: added("src/pick.mjs", "src/two.test.mjs") });
  // Assert
  assert.deepEqual(result, { scenarios: [], problems: ["scenarios: a changed file has uncommitted edits, so none were recorded"] });
});
