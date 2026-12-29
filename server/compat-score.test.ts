import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { compatFile, compatKey, createCompatScorer, runScore, type CompatRun } from "./compat-score";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "compat-score-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const settle = () => new Promise((resolve) => setImmediate(resolve));

const checks = [
  { id: "a", label: "A", weight: 5, fix: "fix a", pass: false },
  { id: "b", label: "B", weight: 20, fix: "fix b", pass: false },
  { id: "c", label: "C", weight: 10, fix: "fix c", pass: true },
  { id: "d", label: "D", weight: 15, fix: "fix d", pass: false },
  { id: "e", label: "E", weight: 15, fix: "fix e", pass: false },
];

// Arrange: a fake run that counts calls and returns a fixed result.
function fakeRun(result: Partial<CompatRun> = {}) {
  const calls: string[] = [];
  const run = async (root: string): Promise<CompatRun> => {
    calls.push(root);
    return { commit: "abc1234", score: 70, checks, ...result };
  };
  return { run, calls };
}

test("view on an unseen root starts one run and returns null, then the stored score with the top three failing checks", async () => {
  const { run, calls } = fakeRun();
  const scorer = createCompatScorer({ dir, run });

  // Act: a first poll, then a later one after the run settles
  const first = scorer.view("/repo/one");
  await settle();
  const second = scorer.view("/repo/one");

  // Assert: null at first sight, one run, then the stored score
  assert.equal(first, null);
  assert.equal(calls.length, 1);
  assert.deepEqual(second, {
    score: 70,
    commit: "abc1234",
    // By weight, highest first; the tie between D and E keeps the check order.
    failing: [{ label: "B", fix: "fix b" }, { label: "D", fix: "fix d" }, { label: "E", fix: "fix e" }],
  });
});

test("repeated view calls, like polls, never run it again", async () => {
  const { run, calls } = fakeRun();
  const scorer = createCompatScorer({ dir, run });

  // Act: many polls, before and after the run settles
  scorer.view("/repo/one");
  scorer.view("/repo/one");
  await settle();
  scorer.view("/repo/one");
  scorer.view("/repo/one");
  await settle();

  // Assert: still the one run
  assert.equal(calls.length, 1);
});

test("a run that throws stores a failure that reads as null and is not retried by view", async () => {
  let calls = 0;
  const run = async (): Promise<CompatRun> => {
    calls++;
    throw new Error("git missing");
  };
  const scorer = createCompatScorer({ dir, run });

  // Act: first sight fails, then a poll
  scorer.view("/repo/bad");
  await settle();
  const after = scorer.view("/repo/bad");
  await settle();

  // Assert: "not scored", the failure is stored, and the poll did not retry
  assert.equal(after, null);
  assert.equal(calls, 1);
  const stored = JSON.parse(readFileSync(compatFile(dir, "/repo/bad"), "utf8"));
  assert.match(stored.error, /git missing/);
});

test("a stored file from an earlier process is read without running", () => {
  const { run, calls } = fakeRun();
  mkdirSync(dir, { recursive: true });
  writeFileSync(compatFile(dir, "/repo/old"), JSON.stringify({ root: "/repo/old", commit: "fff0000", score: 40, checks, scoredAt: "2026-01-01T00:00:00.000Z" }));

  // Act
  const view = createCompatScorer({ dir, run }).view("/repo/old");

  // Assert: the stored score, and no run
  assert.equal(view?.score, 40);
  assert.equal(view?.commit, "fff0000");
  assert.equal(calls.length, 0);
});

test("recheck runs again, returns the new score and overwrites the file", async () => {
  let score = 70;
  const calls: string[] = [];
  const run = async (root: string): Promise<CompatRun> => {
    calls.push(root);
    return { commit: "abc1234", score, checks };
  };
  const scorer = createCompatScorer({ dir, run });
  scorer.view("/repo/one");
  await settle();

  // Act: the score changes, then Re-check
  score = 85;
  const rechecked = await scorer.recheck("/repo/one");

  // Assert: a second run, the new score returned and stored
  assert.equal(calls.length, 2);
  assert.equal(rechecked.ok && rechecked.view.score, 85);
  assert.equal(scorer.view("/repo/one")?.score, 85);
  assert.equal(JSON.parse(readFileSync(compatFile(dir, "/repo/one"), "utf8")).score, 85);
});

test("a failed Re-check says why, and a run that cannot be stored never throws from view", async () => {
  // Arrange: a run that fails, and a compat dir that is really a file
  const failing = createCompatScorer({ dir, run: async () => Promise.reject(new Error("not a git repository")) });
  const blocked = join(dir, "blocked");
  writeFileSync(blocked, "a file where the folder should be");
  const unwritable = createCompatScorer({ dir: blocked, run: fakeRun().run });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);

  // Act
  const rechecked = await failing.recheck("/repo/bad");
  const view = unwritable.view("/repo/one");
  await settle();
  await settle();
  process.off("unhandledRejection", onUnhandled);

  // Assert: the stored error is handed back; the picker read is null with nothing unhandled
  assert.deepEqual(rechecked, { ok: false, reason: "not a git repository" });
  assert.equal(view, null);
  assert.deepEqual(unhandled, []);
  assert.equal((await unwritable.recheck("/repo/one")).ok, false);
});

test("first-sight runs go two at a time: a third root starts only after one settles", async () => {
  // Arrange: runs that wait to be released
  const started: string[] = [];
  const release: (() => void)[] = [];
  const run = (root: string) => new Promise<CompatRun>((done) => {
    started.push(root);
    return release.push(() => done({ commit: "abc1234", score: 70, checks }));
  });
  const scorer = createCompatScorer({ dir, run });

  // Act: one poll over three unseen repos
  for (const root of ["/repo/a", "/repo/b", "/repo/c"]) scorer.view(root);
  await settle();
  const before = [...started];
  release[0]();
  await settle();
  await settle();

  // Assert
  assert.deepEqual(before, ["/repo/a", "/repo/b"]);
  assert.deepEqual(started, ["/repo/a", "/repo/b", "/repo/c"]);
  release.forEach((go) => { go(); });
});

test("compatKey is the same across spellings of one path and differs across repos", () => {
  // Act and assert
  assert.equal(compatFile(dir, "/work/My-Repo"), compatFile(dir, "/work/My-Repo/"));
  assert.equal(compatFile(dir, "/work/a/../My-Repo"), compatFile(dir, "/work/My-Repo"));
  assert.notEqual(compatKey("/work/one/app"), compatKey("/work/two/app"));
  assert.match(compatKey("/work/one/app"), /^app-[0-9a-f]{12}$/);
});

test("runScore on a real git repo returns its HEAD commit", async () => {
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, stdio: "pipe" });
  // Arrange: a repo with one commit
  git("init");
  writeFileSync(join(repo, "README.md"), "hi\n");
  git("add", ".");
  git("commit", "-m", "init");
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo }).toString().trim();

  // Act
  const result = await runScore(repo);

  // Assert
  assert.equal(result.commit, head);
  assert.equal(typeof result.score, "number");
  assert.ok(result.checks.length > 0);
});
