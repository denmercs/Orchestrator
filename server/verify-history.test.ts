import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { historyCacheDir, saveHistory, seedHistory } from "./verify-history";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function ports(platform = "linux") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "verify-history-"));
  roots.push(root);
  return { platform, home: path.join(root, "home"), pid: 77, fs, root };
}

test("historyCacheDir: one folder under the home for a repo, whatever its spelling on Windows, a different one for another repo", () => {
  // Arrange: the same repo path spelled with other case and a trailing separator
  const p = ports("win32");
  const repo = path.join(os.tmpdir(), "Some-Repo");
  // Act
  const a = historyCacheDir(p, repo);
  const b = historyCacheDir(p, repo.toLowerCase() + path.sep);
  const other = historyCacheDir(p, path.join(os.tmpdir(), "other-repo"));
  // Assert: same folder, inside <home>/.orchestrator/verify-testorch, and not shared with another repo
  assert.equal(a, b);
  assert.equal(path.dirname(a), path.join(p.home, ".orchestrator", "verify-testorch"));
  assert.match(path.basename(a), /^[0-9a-f]{16}$/);
  assert.notEqual(a, other);
  // Case matters off Windows: two folders that differ by case are two repos
  const linux = ports("linux");
  assert.notEqual(historyCacheDir(linux, repo), historyCacheDir(linux, repo.toLowerCase()));
});

const read = (file: string) => fs.readFileSync(file, "utf8");
const histFile = (checkout: string) => path.join(checkout, ".test-orchestrator", "history.jsonl");
const run = (n: number) => JSON.stringify({ run: n });

function cacheWith(p: ReturnType<typeof ports>, lines: string[]) {
  const cache = historyCacheDir(p, "repo-a");
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(cache, "history.jsonl"), lines.map((l) => `${l}\n`).join(""));
  return cache;
}
const checkoutOf = (p: ReturnType<typeof ports>) => {
  const dir = path.join(p.root, "checkout");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

test("seedHistory: copies the cached lines into the checkout, ignores the data folder, and reports the line count", () => {
  // Arrange: a cache with two runs
  const p = ports();
  const cache = cacheWith(p, [run(1), run(2)]);
  const checkout = checkoutOf(p);
  // Act
  const seeded = seedHistory(p, cache, checkout);
  // Assert: the file is there, the folder ignores itself (so testorch's code hash never sees it), two lines seeded
  assert.equal(seeded, 2);
  assert.equal(read(histFile(checkout)), `${run(1)}\n${run(2)}\n`);
  assert.equal(read(path.join(checkout, ".test-orchestrator", ".gitignore")), "*\n");
});

test("seedHistory: with no cache yet it still ignores the data folder, seeds nothing, and never throws", () => {
  // Arrange: no cache file
  const p = ports();
  const checkout = checkoutOf(p);
  // Act
  const seeded = seedHistory(p, historyCacheDir(p, "repo-a"), checkout);
  // Assert
  assert.equal(seeded, 0);
  assert.equal(fs.existsSync(histFile(checkout)), false);
  assert.equal(read(path.join(checkout, ".test-orchestrator", ".gitignore")), "*\n");
  // A checkout that is not there: swallowed, nothing seeded
  assert.equal(seedHistory({ ...p, fs: { ...fs, mkdirSync: () => { throw new Error("disk full"); } } as typeof fs }, cacheWith(p, [run(1)]), checkout), 0);
});

test("saveHistory: appends only the lines after the seeded ones to the current cache, so a parallel run's lines survive", () => {
  // Arrange: this run seeded 1 line and added one; another run saved a line to the cache while this one ran
  const p = ports();
  const cache = cacheWith(p, [run(1)]);
  const checkout = checkoutOf(p);
  const seeded = seedHistory(p, cache, checkout);
  fs.appendFileSync(histFile(checkout), `${run(2)}\n`);
  fs.appendFileSync(path.join(cache, "history.jsonl"), `${run(3)}\n`);
  // Act
  saveHistory(p, cache, checkout, seeded);
  // Assert: the other run's line is kept, ours is added once, no temp file is left
  assert.equal(read(path.join(cache, "history.jsonl")), `${run(1)}\n${run(3)}\n${run(2)}\n`);
  assert.deepEqual(fs.readdirSync(cache), ["history.jsonl"]);
});

test("saveHistory: creates the cache on a first run, and leaves it alone when the run added nothing", () => {
  // Arrange: no cache; the run writes two lines
  const p = ports();
  const cache = historyCacheDir(p, "repo-a");
  const checkout = checkoutOf(p);
  seedHistory(p, cache, checkout);
  fs.writeFileSync(histFile(checkout), `${run(1)}\n${run(2)}\n`);
  // Act / Assert: created with both lines
  saveHistory(p, cache, checkout, 0);
  assert.equal(read(path.join(cache, "history.jsonl")), `${run(1)}\n${run(2)}\n`);
  // A second save with nothing new changes nothing
  saveHistory(p, cache, checkout, 2);
  assert.equal(read(path.join(cache, "history.jsonl")), `${run(1)}\n${run(2)}\n`);
});

test("saveHistory: keeps the newest lines under the line cap and the byte cap, dropping a line that alone is over the cap", () => {
  // Arrange
  const p = ports();
  const cache = cacheWith(p, [run(1), run(2), run(3)]);
  const checkout = checkoutOf(p);
  const seeded = seedHistory(p, cache, checkout);
  fs.appendFileSync(histFile(checkout), `${run(4)}\n${run(5)}\n`);
  // Act: at most 3 lines
  saveHistory(p, cache, checkout, seeded, { lines: 3, bytes: 1000 });
  // Assert: the oldest two are gone
  assert.equal(read(path.join(cache, "history.jsonl")), `${run(3)}\n${run(4)}\n${run(5)}\n`);
  // Byte cap: room for two of these lines (each 10 bytes with its newline)
  const checkout2 = checkoutOf(p);
  fs.mkdirSync(path.dirname(histFile(checkout2)), { recursive: true });
  fs.writeFileSync(histFile(checkout2), `${run(6)}\n`);
  saveHistory(p, cache, checkout2, 0, { lines: 10, bytes: 20 });
  assert.equal(read(path.join(cache, "history.jsonl")), `${run(5)}\n${run(6)}\n`);
  // One line over the byte cap on its own: dropped, the cache ends empty
  fs.writeFileSync(histFile(checkout2), `${JSON.stringify({ big: "x".repeat(50) })}\n`);
  saveHistory(p, cache, checkout2, 0, { lines: 10, bytes: 20 });
  assert.equal(read(path.join(cache, "history.jsonl")), "");
});

test("saveHistory: a write error is swallowed and leaves the old cache as it was", () => {
  // Arrange
  const p = ports();
  const cache = cacheWith(p, [run(1)]);
  const checkout = checkoutOf(p);
  const seeded = seedHistory(p, cache, checkout);
  fs.appendFileSync(histFile(checkout), `${run(2)}\n`);
  const broken = { ...p, fs: { ...fs, renameSync: () => { throw new Error("locked"); } } as typeof fs };
  // Act / Assert: no throw, cache unchanged
  saveHistory(broken, cache, checkout, seeded);
  assert.equal(read(path.join(cache, "history.jsonl")), `${run(1)}\n`);
});
