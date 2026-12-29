import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { cleanupDebriefs, debriefDir, debriefRead, removeDebrief } from "./debrief";

const made: string[] = [];
const scratch = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
};
after(() => made.forEach((dir) => { rmSync(dir, { recursive: true, force: true }); }));

const write = (file: string, text: string) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
};

// A repo with one harness story and one factory slice. Their worktrees are never created: a finished story's is gone.
function fixture() {
  const repo = join(scratch("cleanup-"), "orch");
  const storyPath = join(repo, ".harness", "initiatives", "debrief", "phases", "2-v1", "stories", "01-s1.md");
  write(storyPath, "---\nid: S1\nstatus: merged\n---\nBody\n");
  write(join(repo, ".harness", "factory", "missions", "m1", "mission.md"), "---\nmanager: x\n---\nOutcome\n");
  write(join(repo, ".harness", "factory", "missions", "m1", "slices", "sl-3", "state.md"), "---\nmerged: now\n---\n");
  return { repo, storyPath, root: async () => repo };
}

// A debrief folder with a page in it, as a finished Debrief leaves it.
const folder = (home: string, repo: string, key: string) => {
  const dir = debriefDir(home, repo, key);
  write(join(dir, "debrief.html"), "<html></html>");
  return dir;
};

test("removing a story's debrief deletes its folder even though its worktree is gone", async () => {
  // Arrange
  const { storyPath, root } = fixture();
  const home = scratch("cleanup-home-");
  const dir = folder(home, "orch", "debrief-S1");
  const other = folder(home, "orch", "debrief-S2");
  // Act
  await removeDebrief({ path: storyPath }, { home, readFactoryRoot: root });
  // Assert
  assert.equal(existsSync(dir), false);
  assert.equal(existsSync(other), true);
});

test("removing a slice's debrief deletes its folder", async () => {
  // Arrange
  const { root } = fixture();
  const home = scratch("cleanup-home-");
  const dir = folder(home, "orch", "sl-3");
  // Act
  await removeDebrief({ slice: { mission: "m1", id: "sl-3" } }, { home, readFactoryRoot: root });
  // Assert
  assert.equal(existsSync(dir), false);
});

test("removing a debrief that has no folder does nothing", async () => {
  // Arrange
  const { storyPath, root } = fixture();
  const home = scratch("cleanup-home-");
  const other = folder(home, "orch", "debrief-S2");
  // Act
  await removeDebrief({ path: storyPath }, { home, readFactoryRoot: root });
  await removeDebrief({ slice: { mission: "m1", id: "sl-9" } }, { home, readFactoryRoot: root });
  // Assert
  assert.equal(existsSync(other), true);
});

// Stamps a folder as a Debrief left it: the target it was started for and, when rendered, the head.
const record = (dir: string, body: object) => write(join(dir, "debrief.json"), JSON.stringify(body));
const understanding = (home: string, repo: string) => join(home, ".orchestrator", "understanding", repo, "debriefs.md");

test("reading a debrief appends one line with its key, head and date, and a second read adds nothing", () => {
  // Arrange
  const home = scratch("cleanup-home-");
  record(folder(home, "orch", "debrief-S1"), { target: { path: "/x" }, head: "abc123" });
  // Act
  const first = debriefRead(home, "orch", "debrief-S1", new Date("2026-12-28T10:00:00Z"));
  const again = debriefRead(home, "orch", "debrief-S1", new Date("2026-12-29T10:00:00Z"));
  // Assert
  assert.deepEqual([first, again], [{ ok: true, error: null }, { ok: true, error: null }]);
  assert.equal(readFileSync(understanding(home, "orch"), "utf8"), "# Debriefs read\n\n- debrief-S1 abc123 2026-12-28\n");
});

test("a new head is a new line", () => {
  // Arrange
  const home = scratch("cleanup-home-");
  const dir = folder(home, "orch", "debrief-S1");
  record(dir, { target: { path: "/x" }, head: "abc123" });
  // Act
  debriefRead(home, "orch", "debrief-S1", new Date("2026-12-28T10:00:00Z"));
  record(dir, { target: { path: "/x" }, head: "def456" });
  debriefRead(home, "orch", "debrief-S1", new Date("2026-12-30T10:00:00Z"));
  // Assert
  assert.equal(readFileSync(understanding(home, "orch"), "utf8"), "# Debriefs read\n\n- debrief-S1 abc123 2026-12-28\n- debrief-S1 def456 2026-12-30\n");
});

test("reading a debrief with no record says so and writes nothing", () => {
  // Arrange
  const home = scratch("cleanup-home-");
  folder(home, "orch", "debrief-S1");
  // Act
  const result = debriefRead(home, "orch", "debrief-S1");
  // Assert
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /debrief-S1/);
  assert.equal(existsSync(understanding(home, "orch")), false);
});

const DAY = 24 * 60 * 60 * 1000;
const age = (dir: string, days: number) => {
  const then = new Date(Date.now() - days * DAY);
  for (const name of ["debrief.html", "debrief.json"]) if (existsSync(join(dir, name))) utimesSync(join(dir, name), then, then);
  utimesSync(dir, then, then);
};

// A story file with the given status, and its debrief folder recorded against it.
function liveStory(repo: string, home: string, id: string, status: string) {
  const path = join(repo, ".harness", "initiatives", "debrief", "phases", "2-v1", "stories", `${id}.md`);
  write(path, `---\nid: ${id}\nstatus: ${status}\n---\n`);
  const dir = folder(home, "orch", `debrief-${id}`);
  record(dir, { target: { path } });
  return { path, dir };
}

function liveSlice(repo: string, home: string, id: string, state: string) {
  write(join(repo, ".harness", "factory", "missions", "m1", "slices", id, "state.md"), `---\n${state}\n---\n`);
  const dir = folder(home, "orch", id);
  record(dir, { target: { slice: { mission: "m1", id } } });
  return dir;
}

test("the sweep removes merged, dropped, archived and gone debriefs and keeps a live one", async () => {
  // Arrange
  const { repo, root } = fixture();
  const home = scratch("cleanup-home-");
  const merged = liveStory(repo, home, "S1", "merged");
  const live = liveStory(repo, home, "S2", "in-progress");
  const gone = liveStory(repo, home, "S3", "in-progress");
  rmSync(gone.path);
  const slices = ["merged: 2026-12-01", "close: on", "archived: on"].map((state, index) => liveSlice(repo, home, `sl-${index + 10}`, state));
  const missing = folder(home, "orch", "sl-99");
  record(missing, { target: { slice: { mission: "m1", id: "sl-99" } } });
  const open = liveSlice(repo, home, "sl-20", "pr: 5");

  // Act
  const removed = await cleanupDebriefs(Date.now(), { home, readFactoryRoot: root });

  // Assert
  assert.equal(removed, 6);
  assert.deepEqual([merged.dir, gone.dir, missing, ...slices].map(existsSync), [false, false, false, false, false, false]);
  assert.deepEqual([live.dir, open].map(existsSync), [true, true]);
});

test("the sweep removes a folder untouched for over 14 days, with or without a record, and keeps a fresh one", async () => {
  // Arrange
  const { repo, root } = fixture();
  const home = scratch("cleanup-home-");
  const stale = liveStory(repo, home, "S1", "in-progress");
  const bare = folder(home, "orch", "no-record");
  const fresh = liveStory(repo, home, "S2", "in-progress");
  age(stale.dir, 15);
  age(bare, 15);
  age(fresh.dir, 13);
  // Act
  await cleanupDebriefs(Date.now(), { home, readFactoryRoot: root });
  // Assert
  assert.deepEqual([stale.dir, bare, fresh.dir].map(existsSync), [false, false, true]);
});

test("the sweep keeps a folder whose files were touched lately even when the folder itself is old", async () => {
  // Arrange
  const { repo, root } = fixture();
  const home = scratch("cleanup-home-");
  const live = liveStory(repo, home, "S1", "in-progress");
  const oldDate = new Date(Date.now() - 20 * DAY);
  utimesSync(live.dir, oldDate, oldDate);
  // Act
  await cleanupDebriefs(Date.now(), { home, readFactoryRoot: root });
  // Assert
  assert.equal(existsSync(live.dir), true);
});

test("the sweep leaves the understanding record alone, even when it is old", async () => {
  // Arrange
  const { repo, root } = fixture();
  const home = scratch("cleanup-home-");
  liveStory(repo, home, "S1", "merged");
  const notes = understanding(home, "orch");
  write(notes, "# Debriefs read\n\n- debrief-S1 abc123 2026-01-01\n");
  utimesSync(notes, new Date(0), new Date(0));
  // Act
  await cleanupDebriefs(Date.now(), { home, readFactoryRoot: root });
  // Assert
  assert.equal(readFileSync(notes, "utf8"), "# Debriefs read\n\n- debrief-S1 abc123 2026-01-01\n");
});

test("the sweep does not judge a slice by its state when no factory root resolves", async () => {
  // Arrange
  const { repo } = fixture();
  const home = scratch("cleanup-home-");
  const dir = liveSlice(repo, home, "sl-3", "merged: 2026-12-01");
  // Act
  const removed = await cleanupDebriefs(Date.now(), { home, readFactoryRoot: async () => null });
  // Assert
  assert.equal(removed, 0);
  assert.equal(existsSync(dir), true);
});

test("the sweep with no debriefs folder removes nothing", async () => {
  // Arrange
  const { root } = fixture();
  // Act
  const removed = await cleanupDebriefs(Date.now(), { home: scratch("cleanup-home-"), readFactoryRoot: root });
  // Assert
  assert.equal(removed, 0);
});
