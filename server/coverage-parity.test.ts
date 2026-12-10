// The reader and the orchestrator must agree on what is untested. The orchestrator is only run as a process (never imported).
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { coverageView } from "./coverage-reader";

const run = promisify(execFile);
const repoRoot = join(import.meta.dirname, "..");
const fixtureDir = join(import.meta.dirname, "fixtures", "coverage");
const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

/** A git repo holding the fixture source and its recorded map as `.test-orchestrator/`, with a base commit; `edit` rewrites src/shop.ts's lines and is committed on top. */
function repoWith(edit: (lines: string[]) => string[]): { dir: string; base: string } {
  const dir = mkdtempSync(join(tmpdir(), "coverage-parity-"));
  temps.push(dir);
  cpSync(join(fixtureDir, "src"), join(dir, "src"), { recursive: true });
  cpSync(fixtureDir, join(dir, ".test-orchestrator"), { recursive: true, filter: (from) => !/[\\/]src([\\/]|$)/.test(from.slice(fixtureDir.length)) });
  // A Windows checkout (core.autocrlf=true) holds the fixture as CRLF; the edit below writes LF, so normalise first or the diff is every line.
  const shop = join(dir, "src", "shop.ts");
  writeFileSync(shop, readFileSync(shop, "utf8").replace(/\r\n/g, "\n"));
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "user.name", "t");
  git(dir, "config", "core.autocrlf", "false");
  writeFileSync(join(dir, ".gitignore"), ".test-orchestrator/\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  const base = git(dir, "rev-parse", "HEAD").trim();
  const path = join(dir, "src", "shop.ts");
  writeFileSync(path, edit(readFileSync(path, "utf8").split(/\r?\n/)).join("\n"));
  git(dir, "commit", "-qam", "change");
  return { dir, base };
}

/** Function names the orchestrator prints as UNCOVERED and whose range holds a changed line, versus those the reader's changed-and-untested lines fall in. */
async function compare(dir: string, base: string): Promise<{ orchestrator: string[]; reader: string[] }> {
  const { stdout } = await run(process.execPath, ["--import", pathToFileURL(join(repoRoot, "test-support", "register.mjs")).href, join(repoRoot, "test-orchestrator", "cli.ts"), "coverage", "src/shop.ts"], { cwd: dir });
  const uncovered = [...stdout.matchAll(/^src\/shop\.ts#(\S+) (\d+)-(\d+)\s+UNCOVERED/gm)].map((m) => ({ name: m[1], start: Number(m[2]), end: Number(m[3]) }));
  const view = await coverageView({ checkout: dir, base, source: "worktree" });
  const lines = view.files.find((f) => f.path === "src/shop.ts")?.lines ?? [];
  const reader = new Set(lines.filter((l) => l.changed && l.gutter === "untested").map((l) => l.fn as string));
  const changed = lines.filter((l) => l.changed).map((l) => l.n);
  const orchestrator = uncovered.filter((f) => changed.some((n) => n >= f.start && n <= f.end)).map((f) => f.name);
  return { orchestrator: orchestrator.sort(), reader: [...reader].sort() };
}

test("editing one line of the fixture changes exactly that line, whatever the checkout's line endings", () => {
  // Arrange + Act: edit line 5 only
  const { dir, base } = repoWith((l) => l.map((x, i) => (i === 4 ? "  return prices.reduce((a, b) => a + b, 1);" : x)));
  // Assert: git sees one changed line, not the whole file (a CRLF checkout used to make it all 19)
  assert.equal(git(dir, "diff", "--numstat", base, "HEAD").trim(), "1\t1\tsrc/shop.ts");
});

test("a change to a tested function is untested for neither the reader nor the orchestrator", async () => {
  // Arrange: edit a line of `total`, which tests run
  const { dir, base } = repoWith((l) => l.map((x, i) => (i === 4 ? "  return prices.reduce((a, b) => a + b, 1);" : x)));
  // Act
  const { orchestrator, reader } = await compare(dir, base);
  // Assert
  assert.deepEqual(orchestrator, []);
  assert.deepEqual(reader, []);
});

test("a change inside the untested nested callback is untested for both, next to a tested change", async () => {
  // Arrange: edit `total` (tested) and the body of the uncalled `round` callback
  const { dir, base } = repoWith((l) => l.map((x, i) => (i === 4 ? "  return prices.reduce((a, b) => a + b, 1);" : i === 13 ? "    return Math.round(p * 1000) / 1000;" : x)));
  // Act
  const { orchestrator, reader } = await compare(dir, base);
  // Assert: both name only the nested callback
  assert.deepEqual(orchestrator, ["discount.round"]);
  assert.deepEqual(reader, ["discount.round"]);
});

test("a pure deletion inside the untested callback is untested for both", async () => {
  // Arrange: remove line 14 outright, adding nothing
  const { dir, base } = repoWith((l) => l.filter((_, i) => i !== 13));
  // Act
  const { orchestrator, reader } = await compare(dir, base);
  // Assert
  assert.deepEqual(orchestrator, ["discount.round"]);
  assert.deepEqual(reader, ["discount.round"]);
});
