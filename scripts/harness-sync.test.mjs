import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { INCLUDE, LOCK_FILE, SyncBusyError, acquireLock, hashTree, parseArgs, sync } from "./harness-sync.mjs";

// Two "devices" share one bare repo that stands in for the private remote.
function setup() {
  const root = mkdtempSync(join(tmpdir(), "harness-sync-"));
  const remote = join(root, "remote.git");
  execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", remote]);
  const device = (name) => {
    const harness = join(root, name, ".harness");
    mkdirSync(harness, { recursive: true });
    const run = (mode, extra = {}, deps = {}) =>
      sync({ mode, remote, project: "Orch", harness, cloneDir: join(root, name, "clone"), ...extra }, { log: () => {}, isPrivate: () => true, device: name, ...deps });
    return { harness, run };
  };
  return { remote, a: device("a"), b: device("b") };
}

const write = (harness, rel, text) => {
  mkdirSync(join(harness, rel, ".."), { recursive: true });
  writeFileSync(join(harness, rel), text);
};

test("parseArgs needs a mode and rejects unknown flags", () => {
  assert.equal(parseArgs(["push", "--force"]).force, true);
  assert.equal(parseArgs(["sync", "--log", "x.log"]).mode, "sync");
  assert.throws(() => parseArgs([]), /sync, push or pull/);
  assert.throws(() => parseArgs(["push", "--nope"]), /unknown argument/);
  assert.throws(() => parseArgs(["push", "--remote"]), /needs a value/);
});

test("push then pull on another device carries initiatives, factory and memory but not replay", () => {
  const { a, b } = setup();
  write(a.harness, "initiatives/x/initiative.md", "plan");
  write(a.harness, "factory/digest.md", "digest");
  write(a.harness, "memory/m.md", "mem");
  write(a.harness, "replay/big.json", "23MB");
  a.run("push");
  b.run("pull");
  assert.equal(readFileSync(join(b.harness, "initiatives/x/initiative.md"), "utf8"), "plan");
  assert.equal(readFileSync(join(b.harness, "factory/digest.md"), "utf8"), "digest");
  assert.equal(existsSync(join(b.harness, "replay")), false);
  assert.deepEqual(INCLUDE, ["initiatives", "factory", "memory"]);
});

test("a file deleted on one device is deleted on the other after a round trip", () => {
  const { a, b } = setup();
  write(a.harness, "initiatives/x/old.md", "old");
  write(a.harness, "initiatives/x/keep.md", "keep");
  a.run("push");
  b.run("pull");
  rmSync(join(a.harness, "initiatives/x/old.md"));
  a.run("push");
  b.run("pull");
  assert.equal(existsSync(join(b.harness, "initiatives/x/old.md")), false);
  assert.equal(existsSync(join(b.harness, "initiatives/x/keep.md")), true);
});

test("push refuses when the remote has newer state, and --force overrides", () => {
  const { a, b } = setup();
  write(a.harness, "factory/digest.md", "one");
  a.run("push");
  b.run("pull");
  write(a.harness, "factory/digest.md", "two");
  a.run("push");
  write(b.harness, "factory/digest.md", "three");
  assert.throws(() => b.run("push"), /newer state from a/);
  b.run("push", { force: true });
  a.run("pull", { force: true });
  assert.equal(readFileSync(join(a.harness, "factory/digest.md"), "utf8"), "three");
});

test("pull refuses to overwrite local changes that were never pushed", () => {
  const { a, b } = setup();
  write(a.harness, "factory/digest.md", "one");
  a.run("push");
  b.run("pull");
  write(b.harness, "factory/digest.md", "local edit");
  assert.throws(() => b.run("pull"), /never pushed/);
  b.run("pull", { force: true });
  assert.equal(readFileSync(join(b.harness, "factory/digest.md"), "utf8"), "one");
});

test("pull says so when nothing is stored", () => {
  assert.throws(() => setup().a.run("pull"), /nothing stored/);
});

test("push to a remote that is not private is refused", () => {
  const { remote, a } = setup();
  write(a.harness, "factory/digest.md", "x");
  assert.throws(
    () => sync({ mode: "push", remote, project: "Orch", harness: a.harness, cloneDir: join(a.harness, "..", "c") }, { isPrivate: () => false }),
    /not private/,
  );
});

// .harness holds plans and notes that must not go public, so no file under it may ever be tracked here.
test("no .harness file is tracked in this repo", () => {
  const repo = fileURLToPath(new URL("..", import.meta.url));
  const tracked = execFileSync("git", ["ls-files", ".harness"], { cwd: repo, encoding: "utf8" }).trim();
  assert.equal(tracked, "");
});

// ---- sync: pull, three-way merge and push in one step ----

const read = (harness, rel) => readFileSync(join(harness, rel), "utf8");
// What the state repo's main holds at a path, or null.
const stored = (remote, path) => {
  try {
    return execFileSync("git", ["--git-dir", remote, "show", `main:${path}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
};
const storedPaths = (remote) => execFileSync("git", ["--git-dir", remote, "ls-tree", "-r", "--name-only", "main"], { encoding: "utf8" }).trim().split("\n");
const setMtime = (harness, rel, date) => utimesSync(join(harness, rel), date, date);

test("sync takes a change made on one side only, in either direction", () => {
  const { remote, a, b } = setup();
  write(a.harness, "initiatives/x/initiative.md", "plan");
  a.run("sync");
  b.run("sync");
  assert.equal(read(b.harness, "initiatives/x/initiative.md"), "plan");
  write(a.harness, "factory/digest.md", "from a");
  write(b.harness, "memory/m.md", "from b");
  a.run("sync");
  b.run("sync");
  a.run("sync");
  for (const device of [a, b]) {
    assert.equal(read(device.harness, "factory/digest.md"), "from a");
    assert.equal(read(device.harness, "memory/m.md"), "from b");
  }
  // Nothing left to do: a sync with no changes makes no commit.
  const head = () => execFileSync("git", ["--git-dir", remote, "rev-parse", "main"], { encoding: "utf8" });
  const before = head();
  assert.equal(b.run("sync").changed, false);
  assert.equal(head(), before);
});

test("sync does not carry replay/ and leaves no temp files", () => {
  const { remote, a } = setup();
  write(a.harness, "replay/big.json", "23MB");
  write(a.harness, "factory/digest.md", "d");
  a.run("sync");
  assert.deepEqual(storedPaths(remote).filter((path) => !path.endsWith(".sync.json")), ["Orch/factory/digest.md"]);
  assert.deepEqual(readdirSync(join(a.harness, "factory")), ["digest.md"]);
});

test("sync merges edits to different lines of one file on both sides", () => {
  const { remote, a, b } = setup();
  write(a.harness, "initiatives/x/initiative.md", "one\ntwo\nthree\nfour\nfive\n");
  a.run("sync");
  b.run("sync");
  write(a.harness, "initiatives/x/initiative.md", "ONE\ntwo\nthree\nfour\nfive\n");
  write(b.harness, "initiatives/x/initiative.md", "one\ntwo\nthree\nfour\nFIVE\n");
  a.run("sync");
  const result = b.run("sync");
  assert.deepEqual(result.merged, ["initiatives/x/initiative.md"]);
  assert.deepEqual(result.conflicts, []);
  a.run("sync");
  const want = "ONE\ntwo\nthree\nfour\nFIVE\n";
  assert.equal(read(a.harness, "initiatives/x/initiative.md"), want);
  assert.equal(read(b.harness, "initiatives/x/initiative.md"), want);
  assert.equal(stored(remote, "Orch/initiatives/x/initiative.md"), want);
});

test("a true conflict goes to the newer side and the losing copy is kept in the state repo", () => {
  const { remote, a, b } = setup();
  write(a.harness, "initiatives/x/initiative.md", "status: one\n");
  a.run("sync");
  b.run("sync");
  // a's edit is pushed at 2030; b's edit is older (2020), so the remote copy wins on b.
  write(a.harness, "initiatives/x/initiative.md", "status: a\n");
  a.run("sync", {}, { now: () => new Date("2030-01-01T00:00:00Z") });
  write(b.harness, "initiatives/x/initiative.md", "status: b\n");
  setMtime(b.harness, "initiatives/x/initiative.md", new Date("2020-01-01T00:00:00Z"));
  const result = b.run("sync", {}, { now: () => new Date("2030-01-02T00:00:00Z") });
  assert.deepEqual(result.conflicts.map((conflict) => [conflict.rel, conflict.winner]), [["initiatives/x/initiative.md", "remote"]]);
  assert.equal(read(b.harness, "initiatives/x/initiative.md"), "status: a\n");
  assert.equal(stored(remote, "Orch/initiatives/x/initiative.md"), "status: a\n");
  assert.equal(stored(remote, "Orch/.conflicts/2030-01-02T00-00-00-000Z/initiatives/x/initiative.md"), "status: b\n");
  // No conflict copy is ever written into the local initiatives folder the loop parses.
  assert.deepEqual(readdirSync(join(b.harness, "initiatives", "x")), ["initiative.md"]);
  assert.equal(existsSync(join(b.harness, ".conflicts")), false);
});

test("a true conflict keeps the local copy when it is newer than the remote commit", () => {
  const { remote, a, b } = setup();
  write(a.harness, "factory/digest.md", "base\n");
  a.run("sync");
  b.run("sync");
  write(a.harness, "factory/digest.md", "remote\n");
  a.run("sync", {}, { now: () => new Date("2020-01-01T00:00:00Z") });
  write(b.harness, "factory/digest.md", "local\n");
  const result = b.run("sync", {}, { now: () => new Date("2030-01-01T00:00:00Z") });
  assert.equal(result.conflicts[0].winner, "local");
  assert.equal(read(b.harness, "factory/digest.md"), "local\n");
  assert.equal(stored(remote, "Orch/factory/digest.md"), "local\n");
  assert.equal(stored(remote, "Orch/.conflicts/2030-01-01T00-00-00-000Z/factory/digest.md"), "remote\n");
  a.run("sync");
  assert.equal(read(a.harness, "factory/digest.md"), "local\n");
});

test("sync deletes a file deleted on one side and unchanged on the other, and keeps an edit over a delete", () => {
  const { remote, a, b } = setup();
  write(a.harness, "initiatives/gone/story.md", "old");
  write(a.harness, "initiatives/keep/story.md", "keep");
  write(a.harness, "factory/edited.md", "v1");
  a.run("sync");
  b.run("sync");
  rmSync(join(a.harness, "initiatives/gone"), { recursive: true });
  rmSync(join(a.harness, "factory/edited.md"));
  write(b.harness, "factory/edited.md", "v2");
  a.run("sync");
  b.run("sync");
  a.run("sync");
  assert.equal(existsSync(join(b.harness, "initiatives/gone")), false, "the emptied folder goes too");
  assert.equal(read(b.harness, "initiatives/keep/story.md"), "keep");
  assert.equal(stored(remote, "Orch/initiatives/gone/story.md"), null);
  assert.equal(read(a.harness, "factory/edited.md"), "v2");
  assert.equal(read(b.harness, "factory/edited.md"), "v2");
});

test("sync retries the whole sync when the remote moves during the push", () => {
  const { remote, a, b } = setup();
  write(a.harness, "factory/digest.md", "base");
  a.run("sync");
  b.run("sync");
  write(a.harness, "factory/digest.md", "a");
  let raced = false;
  const result = a.run("sync", {}, {
    beforePush: () => {
      if (raced) return;
      raced = true;
      write(b.harness, "memory/m.md", "b raced");
      b.run("sync");
    },
  });
  assert.equal(result.retries, 1);
  assert.equal(stored(remote, "Orch/factory/digest.md"), "a");
  assert.equal(stored(remote, "Orch/memory/m.md"), "b raced");
  assert.equal(read(a.harness, "memory/m.md"), "b raced");
});

test("sync gives up after 3 retries when every push loses the race", () => {
  const { a, b } = setup();
  write(a.harness, "factory/digest.md", "base");
  a.run("sync");
  b.run("sync");
  write(a.harness, "factory/digest.md", "a");
  let n = 0;
  assert.throws(
    () => a.run("sync", {}, { beforePush: () => { write(b.harness, "memory/m.md", `race ${n++}`); b.run("sync"); } }),
    /push failed after 3 retries/,
  );
  assert.equal(n, 4);
  assert.equal(read(a.harness, "factory/digest.md"), "a", "nothing local is overwritten by a failed sync");
});

test("sync treats a CRLF copy of a stored LF file as unchanged", () => {
  const { a, b } = setup();
  write(a.harness, "factory/digest.md", "one\ntwo\n");
  a.run("sync");
  b.run("sync");
  write(b.harness, "factory/digest.md", "one\r\ntwo\r\n");
  assert.equal(b.run("sync").remoteWrites.size, 0);
});

test("old pull still works after a sync, and sync picks up after an old push", () => {
  const { a, b } = setup();
  write(a.harness, "factory/digest.md", "one");
  a.run("sync");
  b.run("pull");
  assert.equal(read(b.harness, "factory/digest.md"), "one");
  write(b.harness, "factory/digest.md", "two");
  b.run("push");
  a.run("sync");
  assert.equal(read(a.harness, "factory/digest.md"), "two");
  assert.equal(hashTree(a.harness).length, 64);
});

test("the lock lets one sync run at a time and is taken over once stale", () => {
  const { a } = setup();
  const release = acquireLock(a.harness);
  assert.throws(() => acquireLock(a.harness), SyncBusyError);
  assert.throws(() => a.run("sync"), SyncBusyError);
  // Ten minutes later the holder is presumed dead.
  const later = Date.now() + 11 * 60_000;
  const releaseStale = acquireLock(a.harness, { now: () => later });
  release(); // The first holder's release leaves the new holder's lock alone.
  assert.equal(existsSync(join(a.harness, LOCK_FILE)), true);
  releaseStale();
  assert.equal(existsSync(join(a.harness, LOCK_FILE)), false);
  write(a.harness, "factory/digest.md", "x");
  a.run("sync");
  assert.equal(existsSync(join(a.harness, LOCK_FILE)), false, "a finished sync releases the lock");
});

test("an existing clone follows the remote it is given", () => {
  const { a } = setup();
  write(a.harness, "factory/digest.md", "first");
  a.run("sync");
  const other = join(a.harness, "..", "..", "other.git");
  execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", other]);
  a.run("sync", { remote: other });
  assert.equal(stored(other, "Orch/factory/digest.md"), "first");
});
