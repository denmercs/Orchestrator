import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { changedLines, codeLines, coverageView, fileLines, innermostFn, readCoverageData, safeRead, type HistoryRun, type LastFailure, type MapData } from "./coverage-reader";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/coverage/${name}`, import.meta.url), "utf8");
const map = JSON.parse(fixture("test-map.json")) as MapData;
const shop = fixture("src/shop.ts");

test("codeLines marks blank, // and block comment lines as not code", () => {
  // Arrange: line comments, a block comment across lines, a star-led line, a trailing comment, code after a block end
  const text = ["// a", "", "const a = 1; // tail", "/*", " * inside", "*/", "/* one */", "/* open", "still */ const b = 2;", "* star"].join("\n");
  // Act / Assert
  assert.deepEqual(codeLines(text), [false, false, true, false, false, false, false, false, true, false]);
});

test("innermostFn picks the smallest range holding the line", () => {
  const fns = [
    { name: "outer", start: 1, end: 10 },
    { name: "inner", start: 3, end: 5 },
  ];
  assert.equal(innermostFn(4, fns)?.name, "inner");
  assert.equal(innermostFn(8, fns)?.name, "outer");
  assert.equal(innermostFn(11, fns), undefined);
});

test("fileLines gives tested, untested and null on the fixture map", () => {
  // Act
  const lines = fileLines("src/shop.ts", shop, map);
  const gutter = (n: number) => lines[n - 1].gutter;
  // Assert: a tested function, comments (null), the nested uncalled callback (untested), outside every range (null)
  assert.equal(lines.length, 19);
  assert.equal(gutter(5), "tested");
  assert.equal(gutter(4), null);
  assert.equal(gutter(1), null);
  assert.equal(gutter(9), null);
  assert.equal(gutter(12), "tested");
  assert.equal(gutter(14), "untested");
  assert.equal(lines[13].fn, "discount.round");
  assert.equal(gutter(16), "tested");
  assert.equal(gutter(19), null);
  assert.deepEqual(lines[4].tests.map((t) => t.id), ["src/shop.test.ts > total adds prices", "e2e/shop.spec.ts > checkout shows the total"]);
});

test("fileLines gives each test its layer, last status and flaky flag", () => {
  // Arrange: history has an old-hash failure of total, then two runs at the newest hash where discount both passed and failed
  const history = fixture("history.jsonl").trim().split("\n").map((l) => JSON.parse(l) as HistoryRun);
  const failures = JSON.parse(fixture("last-failures.json")) as LastFailure[];
  // Act
  const lines = fileLines("src/shop.ts", shop, map, history, failures);
  // Assert: total passed lately and its old-hash failure does not make it flaky; the e2e test is unknown to history so last-failures marks it failed
  assert.deepEqual(lines[4].tests, [
    { id: "src/shop.test.ts > total adds prices", layer: "unit", last: "passed", flaky: false },
    { id: "e2e/shop.spec.ts > checkout shows the total", layer: "e2e", last: "failed", flaky: false },
  ]);
  // Assert: discount failed in the newest run after passing at the same hash (flaky); a test nobody has run has no status
  assert.deepEqual(lines[15].tests, [
    { id: "src/shop.test.ts > discount scales prices", layer: "unit", last: "failed", flaky: true },
    { id: "src/shop.test.ts > discount rounds", layer: "unit", last: null, flaky: false },
  ]);
  // Assert: without history or failures every status is null
  assert.deepEqual(fileLines("src/shop.ts", shop, map)[4].tests.map((t) => t.last), [null, null]);
});

const branchy = ["function f(x) {", "  if (x > 0) {", "    a();", "    b();", "  }", "  return 1;", "}"].join("\n");
const blockMap = (blocks?: MapData["blocks"]): MapData => ({
  version: 1,
  tests: { "t.test.ts > f": { line: 1, functions: ["src/branchy.ts#f"] } },
  functions: { "src/branchy.ts#f": { file: "src/branchy.ts", name: "f", start: 1, end: 7 } },
  ...(blocks ? { blocks } : {}),
});

test("fileLines with blocks gives half on the span's edge lines, untested inside it and tested elsewhere", () => {
  // Act: one unrun span, the if body, lines 2 to 5
  const lines = fileLines("src/branchy.ts", branchy, blockMap({ "src/branchy.ts": [[2, 5, 3]] }));
  // Assert: the if line ran and lost one branch; the lines inside never ran; the closing edge is half too; the rest is tested
  assert.deepEqual(lines.map((l) => l.gutter), ["tested", "half", "untested", "untested", "half", "tested", "tested"]);
  assert.equal(lines[1].branches, "1 of 2 branches");
  assert.equal(lines[2].branches ?? null, null);
  // Assert: two spans starting on one line make three branches
  const two = fileLines("src/branchy.ts", branchy, blockMap({ "src/branchy.ts": [[2, 3, 1], [2, 5, 3]] }));
  assert.equal(two[1].branches, "1 of 3 branches");
  // Assert: a span exactly on one line makes it untested
  assert.equal(fileLines("src/branchy.ts", branchy, blockMap({ "src/branchy.ts": [[3, 3]] }))[2].gutter, "untested");
  // Assert: without blocks nothing is half
  assert.deepEqual(fileLines("src/branchy.ts", branchy, blockMap()).map((l) => l.gutter), Array(7).fill("tested"));
});

test("coverageView with blocks is block granularity, counts half as tested and only untested as untestedChanged", withCheckout(async (dir, data) => {
  // Arrange: main holds the file; feature changes the if line (half) and the line inside it (untested)
  runGit(dir, "init", "-b", "main");
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.com"], ["core.autocrlf", "false"], ["commit.gpgsign", "false"]]) runGit(dir, "config", k, v);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, ".gitignore"), ".test-orchestrator/\n");
  writeFileSync(join(dir, "src", "branchy.ts"), branchy);
  runGit(dir, "add", ".");
  runGit(dir, "commit", "-m", "base");
  runGit(dir, "checkout", "-b", "feature");
  writeFileSync(join(dir, "src", "branchy.ts"), branchy.replace("x > 0", "x > 1").replace("a();", "c();"));
  runGit(dir, "commit", "-am", "change");
  writeFileSync(join(data, "test-map.json"), JSON.stringify(blockMap({ "src/branchy.ts": [[2, 5, 3]] })));
  // Act
  const view = await coverageView({ checkout: dir, base: "main", source: "worktree" });
  // Assert: block granularity, 5 of 7 lines tested or half, one untested changed line
  assert.equal(view.granularity, "block");
  const file = view.files[0];
  assert.equal(file.pct, 71);
  assert.equal(file.untestedChanged, 1);
  assert.equal(file.lines![1].gutter, "half");
  assert.equal(file.lines![1].branches, "1 of 2 branches");
  assert.equal(file.lines![0].branches, null);
  // Assert: the same map without blocks stays function level
  writeFileSync(join(data, "test-map.json"), JSON.stringify(blockMap()));
  const plain = await coverageView({ checkout: dir, base: "main", source: "worktree" });
  assert.equal(plain.granularity, "function");
  assert.equal(plain.files[0].pct, 100);
}));

// A temp checkout, removed after the test; `dataDir` is where the orchestrator keeps its files.
function withCheckout(fn: (dir: string, data: string) => void | Promise<void>) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "coverage-reader-"));
    const data = join(dir, ".test-orchestrator");
    mkdirSync(data, { recursive: true });
    try {
      await fn(dir, data);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test("readCoverageData says why the map cannot be used", withCheckout(async (dir, data) => {
  // Missing: no map file yet
  assert.deepEqual(await readCoverageData(dir), { reason: "test map missing" });
  // Corrupt, wrong version, missing fields: each has its own reason
  const reasonFor = async (content: string) => {
    writeFileSync(join(data, "test-map.json"), content);
    return readCoverageData(dir);
  };
  assert.deepEqual(await reasonFor("{ nope"), { reason: "test map corrupt (invalid JSON)" });
  assert.deepEqual(await reasonFor(JSON.stringify({ version: 2, tests: {}, functions: {} })), { reason: "test map has a wrong version" });
  assert.deepEqual(await reasonFor(JSON.stringify({ version: 1, tests: {} })), { reason: "test map corrupt (missing fields)" });
}));

test("readCoverageData returns the map, history and last failures of a good checkout", withCheckout(async (dir, data) => {
  // Arrange: a good map, a history with one bad line in the middle, and no last-failures file yet
  writeFileSync(join(data, "test-map.json"), fixture("test-map.json"));
  const runs = fixture("history.jsonl").trim().split("\n");
  writeFileSync(join(data, "history.jsonl"), [runs[0], "not json", runs[1], ""].join("\n"));
  // Act / Assert: bad line skipped, missing last-failures is []
  const first = await readCoverageData(dir);
  assert.ok("map" in first);
  assert.deepEqual(first.map, map);
  assert.deepEqual(first.history, [runs[0], runs[1]].map((l) => JSON.parse(l)));
  assert.deepEqual(first.failures, []);
  // Act / Assert: with the file present, failures come back
  writeFileSync(join(data, "last-failures.json"), fixture("last-failures.json"));
  const second = await readCoverageData(dir);
  assert.ok("map" in second);
  assert.deepEqual(second.failures, JSON.parse(fixture("last-failures.json")));
}));

const runGit = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

// A repo on `main` holding the fixture shop file, a small util file and a README, plus a `feature` commit that edits them.
function makeRepo(dir: string) {
  runGit(dir, "init", "-b", "main");
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.com"], ["core.autocrlf", "false"], ["commit.gpgsign", "false"]]) runGit(dir, "config", k, v);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "shop.ts"), shop);
  writeFileSync(join(dir, "src", "util.ts"), "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n");
  writeFileSync(join(dir, "README.md"), "# shop\n");
  runGit(dir, "add", ".");
  runGit(dir, "commit", "-m", "base");
  runGit(dir, "checkout", "-b", "feature");
  // shop.ts: line 5 (tested) and line 14 (untested) change, and TAX on line 19 (no gutter); util.ts: pure deletion of line 2; README gains a line
  writeFileSync(join(dir, "src", "shop.ts"), shop.replace("0)", "1)").replace("Math.round(p * 100) / 100", "Math.floor(p * 100) / 100").replace("0.2", "0.25"));
  writeFileSync(join(dir, "src", "util.ts"), "export const a = 1;\nexport const c = 3;\n");
  writeFileSync(join(dir, "README.md"), "# shop\nmore\n");
  runGit(dir, "commit", "-am", "change");
}

test("changedLines lists new-side changed lines per file, marking the next line for a pure deletion", withCheckout(async (dir) => {
  // Arrange
  makeRepo(dir);
  // Act
  const changed = await changedLines(dir, "main");
  // Assert: edits keep their line numbers, a deleted line marks the line now in its place, and the base branch is the merge base
  assert.deepEqual([...changed.keys()].sort(), ["README.md", "src/shop.ts", "src/util.ts"]);
  assert.deepEqual([...changed.get("src/shop.ts")!].sort((a, b) => a - b), [5, 14, 19]);
  assert.deepEqual([...changed.get("src/util.ts")!], [2]);
  assert.deepEqual([...changed.get("README.md")!], [2]);
}));

test("coverageView for a story marks changed lines, counts untested changes and gives each file its percent", withCheckout(async (dir, data) => {
  // Arrange: the fixture map in a repo whose branch changed shop.ts, util.ts and README.md
  makeRepo(dir);
  writeFileSync(join(data, "test-map.json"), fixture("test-map.json"));
  // Act
  const view = await coverageView({ checkout: dir, base: "main", source: "worktree" });
  // Assert: header
  assert.equal(view.source, "worktree");
  assert.equal(view.granularity, "function");
  assert.equal(view.reason, null);
  assert.deepEqual(view.map, { commit: "1111111111111111111111111111111111111111", builtAt: "2026-01-02T03:04:05.000Z" });
  assert.deepEqual(view.files.map((f) => f.path), ["README.md", "src/shop.ts", "src/util.ts"]);
  const [readme, shopFile, util] = view.files;
  // Assert: a non-code file is listed without lines
  assert.deepEqual(readme, { path: "README.md", code: false, pct: null, untestedChanged: 0 });
  // Assert: shop.ts has 7 tested and 3 untested gutter lines (70%); only the untested changed line 14 counts
  assert.equal(shopFile.code, true);
  assert.equal(shopFile.pct, 70);
  assert.equal(shopFile.untestedChanged, 1);
  const changedNs = shopFile.lines!.filter((l) => l.changed).map((l) => l.n);
  assert.deepEqual(changedNs, [5, 14, 19]);
  assert.equal(shopFile.lines![4].gutter, "tested");
  assert.equal(shopFile.lines![13].gutter, "untested");
  assert.equal(shopFile.lines![18].gutter, null);
  // Assert: a code file with no mapped functions has no percent
  assert.equal(util.code, true);
  assert.equal(util.pct, null);
  assert.equal(util.untestedChanged, 0);
}));

test("coverageView in checkout mode lists every mapped file with nothing changed", withCheckout(async (dir, data) => {
  // Arrange
  makeRepo(dir);
  writeFileSync(join(data, "test-map.json"), fixture("test-map.json"));
  // Act
  const view = await coverageView({ checkout: dir, base: null, source: "checkout" });
  // Assert: only the file the map knows, nothing marked changed
  assert.deepEqual(view.files.map((f) => f.path), ["src/shop.ts"]);
  assert.equal(view.files[0].untestedChanged, 0);
  assert.equal(view.files[0].pct, 70);
  assert.equal(view.files[0].lines!.some((l) => l.changed), false);
}));

test("coverageView reports an old map as unknown freshness and a missing or unreadable map with its reason", withCheckout(async (dir, data) => {
  // Arrange / Act / Assert: no map file at all
  assert.deepEqual(await coverageView({ checkout: dir, base: null, source: "checkout" }), { source: "checkout", granularity: "function", map: null, reason: "test map missing", files: [] });
  // A corrupt map keeps the loader's reason
  writeFileSync(join(data, "test-map.json"), "{ nope");
  const corrupt = await coverageView({ checkout: dir, base: null, source: "checkout" });
  assert.equal(corrupt.reason, "test map corrupt (invalid JSON)");
  assert.equal(corrupt.map, null);
  // An old map without commit or builtAt has unknown freshness but still loads
  const old = JSON.parse(fixture("test-map.json")) as Record<string, unknown>;
  delete old.commit;
  delete old.builtAt;
  writeFileSync(join(data, "test-map.json"), JSON.stringify(old));
  const view = await coverageView({ checkout: dir, base: null, source: "checkout" });
  assert.deepEqual(view.map, { commit: null, builtAt: null });
  assert.equal(view.reason, null);
}));

test("safeRead reads a file inside the checkout and says why it refuses anything else", withCheckout(async (dir) => {
  // Arrange: a file inside, one outside the checkout, a directory, and a file over 1 MB
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "a.ts"), "const a = 1;\n");
  writeFileSync(join(dir, "big.txt"), "x".repeat(1024 * 1024 + 1));
  // The outside file really exists, so only the confinement can refuse it
  const outsideName = `${basename(dir)}-secret.txt`;
  const outside = join(tmpdir(), outsideName);
  writeFileSync(outside, "secret");
  try {
    // Assert: the good read, then each refusal carries a reason and no text
    assert.deepEqual(await safeRead(dir, "src/a.ts"), { text: "const a = 1;\n" });
    for (const rel of [`../${outsideName}`, `src/../../${outsideName}`, outside, "src", "big.txt", "nope.ts"]) {
      const got = await safeRead(dir, rel);
      assert.ok("reason" in got, `${rel} should be refused`);
      assert.ok(got.reason.length > 0);
      assert.equal("text" in got, false);
    }
  } finally {
    rmSync(outside, { force: true });
  }
}));

test("safeRead refuses a symlink that points outside the checkout, and reads a file in a folder whose name starts with two dots", withCheckout(async (dir) => {
  // Arrange: a secret outside, a symlink to it inside, and a legitimate folder called ..config
  const outsideName = `${basename(dir)}-link-secret.txt`;
  const outside = join(tmpdir(), outsideName);
  writeFileSync(outside, "secret");
  mkdirSync(join(dir, "..config"));
  writeFileSync(join(dir, "..config", "a.ts"), "const a = 1;\n");
  let linked = true;
  try {
    symlinkSync(outside, join(dir, "link.ts"), "file");
  } catch {
    linked = false; // this machine may not allow symlinks
  }
  try {
    // Assert
    if (linked) assert.ok("reason" in (await safeRead(dir, "link.ts")), "a symlink out of the checkout should be refused");
    assert.deepEqual(await safeRead(dir, "..config/a.ts"), { text: "const a = 1;\n" });
  } finally {
    rmSync(outside, { force: true });
  }
}));

test("coverageView with a path reads only that file", withCheckout(async (dir, data) => {
  // Arrange: the fixture map plus a second mapped file
  const two = JSON.parse(fixture("test-map.json")) as MapData;
  two.functions["src/other.ts#f"] = { file: "src/other.ts", name: "f", start: 1, end: 1 };
  writeFileSync(join(data, "test-map.json"), JSON.stringify(two));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "shop.ts"), shop);
  writeFileSync(join(dir, "src", "other.ts"), "f();\n");
  // Act
  const one = await coverageView({ checkout: dir, base: null, source: "checkout", path: "src/other.ts" });
  const all = await coverageView({ checkout: dir, base: null, source: "checkout" });
  // Assert
  assert.deepEqual(one.files.map((f) => f.path), ["src/other.ts"]);
  assert.deepEqual(all.files.map((f) => f.path), ["src/other.ts", "src/shop.ts"]);
}));
