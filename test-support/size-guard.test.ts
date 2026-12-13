import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkSizes, countLines, isGuarded, listRepoFiles, readCeiling, sizeText } from "./size-guard.ts";

test("countLines gives the same count for LF and CRLF text", () => {
  // A Windows checkout must count the same as CI.
  assert.equal(countLines("a\nb\nc\n"), 3);
  assert.equal(countLines("a\r\nb\r\nc\r\n"), 3);
});

test("countLines counts a last line with or without a final newline", () => {
  assert.equal(countLines("a\nb"), 2);
  assert.equal(countLines("a\nb\n"), 2);
});

test("countLines gives 0 for empty text", () => {
  assert.equal(countLines(""), 0);
});

test("readCeiling reads the number from a marker on line 1", () => {
  assert.equal(readCeiling("// size-ceiling: 1297\nconst a = 1;\n"), 1297);
});

test("readCeiling finds the marker after a shebang, within the first 5 lines", () => {
  assert.equal(readCeiling("#!/usr/bin/env node\n// size-ceiling: 1306\nx\n"), 1306);
  assert.equal(readCeiling("a\nb\nc\nd\n// size-ceiling: 1100\n"), 1100);
  assert.equal(readCeiling("a\nb\nc\nd\ne\n// size-ceiling: 1100\n"), null);
});

test("readCeiling gives null for a file with no marker", () => {
  assert.equal(readCeiling("const a = 1;\n"), null);
});

test("readCeiling throws for a marker that is not a whole number", () => {
  for (const bad of ["abc", "12.5", "-3", ""]) {
    assert.throws(() => readCeiling(`// size-ceiling: ${bad}\n`), /size-ceiling/, bad);
  }
});

test("isGuarded accepts the five source extensions", () => {
  for (const ext of ["ts", "tsx", "js", "mjs", "cjs"]) {
    assert.equal(isGuarded(`server/x.${ext}`), true, ext);
  }
});

test("isGuarded rejects docs, data and excluded folders", () => {
  for (const path of [
    "CONTEXT.md",
    "package.json",
    "node_modules/pkg/index.js",
    "web/vendor/lib.js",
    "test-orchestrator/fixtures/big.ts",
    "packages/x/node_modules/y.js",
    "sub/web/vendor/lib.js",
  ]) {
    assert.equal(isGuarded(path), false, path);
  }
});

const f = (path: string, lines: number, ceiling: number | null = null) => ({ path, lines, ceiling });
const MARKER = "// size-ceiling: N";

test("checkSizes passes a clean list, including a file at exactly 1,000 lines", () => {
  assert.deepEqual(checkSizes([f("server/a.ts", 10), f("server/b.ts", 1000)]), []);
});

test("checkSizes tells the author to split an unmarked file over 1,000 lines", () => {
  assert.deepEqual(checkSizes([f("server/x.ts", 1042)]), [
    "server/x.ts has 1,042 lines (limit 1,000). Split it before merging.",
  ]);
});

test("checkSizes fails a 1,001-line CRLF text the same way as LF", () => {
  const crlf = "x\r\n".repeat(1001);
  const lf = "x\n".repeat(1001);
  const messages = (text: string) => checkSizes([sizeText("server/x.ts", text)]);
  assert.deepEqual(messages(crlf), ["server/x.ts has 1,001 lines (limit 1,000). Split it before merging."]);
  assert.deepEqual(messages(crlf), messages(lf));
});

test("checkSizes fails a marked file over its ceiling", () => {
  assert.deepEqual(checkSizes([f("a.ts", 2101, 2100)]), [
    `a.ts has 2,101 lines (ceiling 2,100). Split it, or raise its ${MARKER} marker and say why in the PR body.`,
  ]);
});

test("checkSizes asks to remove the marker from a file at or under the limit", () => {
  assert.deepEqual(checkSizes([f("a.ts", 1000, 1000)]), [
    `a.ts has 1,000 lines, at or under the limit of 1,000: remove its ${MARKER} marker.`,
  ]);
});

test("checkSizes asks to lower a ceiling 50 or more lines above the file, not 49", () => {
  assert.deepEqual(checkSizes([f("a.ts", 1150, 1200)]), [
    `a.ts has 1,150 lines, 50 under its ceiling 1,200: lower its ${MARKER} marker to 1,150.`,
  ]);
  assert.deepEqual(checkSizes([f("a.ts", 1151, 1200)]), []);
  assert.deepEqual(checkSizes([f("a.ts", 1200, 1200)]), []);
});

test("checkSizes fails a marker that cannot be read, and says so", () => {
  const messages = checkSizes([sizeText("a.ts", "// size-ceiling: lots\nconst a = 1;\n")]);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /^a\.ts has a size-ceiling marker that cannot be read .*lots.*not a whole number/);
});

test("checkSizes reports several problems at once, sorted by path", () => {
  const messages = checkSizes([f("z.ts", 1500), f("m.ts", 900, 1100), f("a.ts", 1400, 1300)]);
  assert.equal(messages.length, 3);
  assert.match(messages[0], /^a\.ts /);
  assert.match(messages[1], /^m\.ts /);
  assert.match(messages[2], /^z\.ts /);
});

test("sizeText leaves the marker line out of the count and reads its ceiling", () => {
  const text = `#!/usr/bin/env node\n// size-ceiling: 1100\n${"x\n".repeat(1100)}`;
  assert.deepEqual(sizeText("a.mjs", text), { path: "a.mjs", lines: 1101, ceiling: 1100 });
});

test("the repo's source files respect the size limit and their markers", () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const problems = checkSizes(listRepoFiles(root));
  assert.equal(problems.length, 0, `\n${problems.join("\n")}`);
});

// Two branches each grow a different big file, then merge into main in a throwaway repo.
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  });
}

function bigFile(marker: string, lines: number): string {
  return `${marker}\n${"x\n".repeat(lines)}`;
}

test("two branches growing different marked files merge without a conflict, and the guard still passes", () => {
  // Arrange: main has two over-limit files, each at its own ceiling.
  const dir = mkdtempSync(join(tmpdir(), "size-guard-"));
  try {
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(join(dir, "a.ts"), bigFile("// size-ceiling: 1100", 1100));
    writeFileSync(join(dir, "b.ts"), bigFile("// size-ceiling: 1200", 1200));
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "base");
    // Act: branch A grows a.ts and raises its marker; branch B does the same to b.ts.
    git(dir, "checkout", "-q", "-b", "story-a");
    writeFileSync(join(dir, "a.ts"), bigFile("// size-ceiling: 1110", 1110));
    git(dir, "commit", "-q", "-am", "grow a");
    git(dir, "checkout", "-q", "main");
    git(dir, "checkout", "-q", "-b", "story-b");
    writeFileSync(join(dir, "b.ts"), bigFile("// size-ceiling: 1230", 1230));
    git(dir, "commit", "-q", "-am", "grow b");
    git(dir, "checkout", "-q", "main");
    git(dir, "merge", "-q", "--no-edit", "story-a");
    git(dir, "merge", "-q", "--no-edit", "story-b");
    // Assert: both merged cleanly and the merged tree is within every ceiling.
    assert.deepEqual(checkSizes(listRepoFiles(dir)), []);
    assert.deepEqual(
      listRepoFiles(dir).map((file) => [file.path, file.lines, file.ceiling]),
      [["a.ts", 1110, 1110], ["b.ts", 1230, 1230]],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("control: one shared ceilings file conflicts on the same two edits, so the markers are what removes it", () => {
  // Both branches edit different entries of the same JSON file; with one entry per line they sit on adjacent lines.
  const dir = mkdtempSync(join(tmpdir(), "size-guard-"));
  try {
    git(dir, "init", "-q", "-b", "main");
    const shared = (a: number, b: number) => `{\n  "a.ts": ${a},\n  "b.ts": ${b}\n}\n`;
    writeFileSync(join(dir, "allow.json"), shared(1100, 1200));
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "base");
    git(dir, "checkout", "-q", "-b", "story-a");
    writeFileSync(join(dir, "allow.json"), shared(1110, 1200));
    git(dir, "commit", "-q", "-am", "grow a");
    git(dir, "checkout", "-q", "main");
    git(dir, "checkout", "-q", "-b", "story-b");
    writeFileSync(join(dir, "allow.json"), shared(1100, 1230));
    git(dir, "commit", "-q", "-am", "grow b");
    git(dir, "checkout", "-q", "main");
    git(dir, "merge", "-q", "--no-edit", "story-a");
    assert.throws(() => git(dir, "merge", "--no-edit", "story-b"), (error: { stdout?: Buffer | string }) => /CONFLICT/.test(String(error.stdout)));
    assert.equal(git(dir, "diff", "--name-only", "--diff-filter=U").trim(), "allow.json");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
