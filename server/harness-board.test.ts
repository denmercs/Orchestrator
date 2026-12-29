import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { boardPhase, loadHarnessBoard } from "./harness-board";
import { readStories } from "./harness-layout";

const ROOT = resolve("/repos/app");
const phase = (n: number, stories: number, merged: number) => ({
  id: String(n),
  title: `Phase ${n}`,
  path: `.harness/initiatives/search/phases/${n}-p`,
  stories,
  merged,
});
const initiative = (...epics: ReturnType<typeof phase>[]) => ({
  slug: "search",
  title: "Search",
  tracker: "local" as const,
  loop: "off" as const,
  epics,
});
const NONE = { repo: "", epic: "" };

test("shows the first phase that isn't fully merged", () => {
  assert.equal(boardPhase(ROOT, initiative(phase(1, 2, 2), phase(2, 3, 1), phase(3, 1, 0)), NONE), phase(2, 0, 0).path);
});

test("a phase with no stories yet is still being planned, so it counts as unfinished", () => {
  assert.equal(boardPhase(ROOT, initiative(phase(1, 2, 2), phase(2, 0, 0)), NONE), phase(2, 0, 0).path);
});

test("falls back to the last phase when every phase is merged", () => {
  assert.equal(boardPhase(ROOT, initiative(phase(1, 2, 2), phase(2, 1, 1)), NONE), phase(2, 0, 0).path);
});

test("the picked phase wins when it belongs to this initiative", () => {
  const picked = { repo: "/repos/app/", epic: phase(1, 0, 0).path };
  assert.equal(boardPhase(ROOT, initiative(phase(1, 2, 2), phase(2, 3, 1)), picked), phase(1, 0, 0).path);
});

test("a phase picked in another repo or initiative doesn't move this board", () => {
  const items = initiative(phase(1, 2, 2), phase(2, 3, 1));
  assert.equal(boardPhase(ROOT, items, { repo: "/repos/other", epic: phase(1, 0, 0).path }), phase(2, 0, 0).path);
  assert.equal(boardPhase(ROOT, items, { repo: ROOT, epic: ".harness/initiatives/other/phases/1-p" }), phase(2, 0, 0).path);
});

test("an initiative with no phases has no board", () => {
  assert.equal(boardPhase(ROOT, initiative(), NONE), null);
});

test("a board story carries the path of its story file, so the drawer can name it", () => {
  const epicDir = mkdtempSync(join(tmpdir(), "board-path-"));
  try {
    mkdirSync(join(epicDir, "stories"));
    writeFileSync(join(epicDir, "stories", "01-first.md"), "---\nid: S1\ntitle: First\n---\n");
    assert.deepEqual(readStories(epicDir).map((story) => story.path), [join(epicDir, "stories", "01-first.md")]);
  } finally {
    rmSync(epicDir, { recursive: true, force: true });
  }
});

test("a board story is marked debrief only when its rendered page exists", async () => {
  const parent = mkdtempSync(join(tmpdir(), "board-debrief-"));
  try {
    const repo = join(parent, "orch");
    const home = join(parent, "home");
    const epic = ".harness/initiatives/search/phases/1-p";
    mkdirSync(join(repo, epic, "stories"), { recursive: true });
    writeFileSync(join(repo, epic, "phase.md"), "---\nphase: 1\ntitle: P\n---\n");
    writeFileSync(join(repo, epic, "stories", "01-a.md"), "---\nid: S1\ntitle: A\n---\n");
    writeFileSync(join(repo, epic, "stories", "02-b.md"), "---\nid: S2\ntitle: B\n---\n");
    const page = join(home, ".orchestrator", "debriefs", "orch", "search-S1");
    mkdirSync(page, { recursive: true });
    writeFileSync(join(page, "debrief.html"), "<html></html>");
    // A folder with only a record is not a page to open.
    mkdirSync(join(home, ".orchestrator", "debriefs", "orch", "search-S2"), { recursive: true });
    writeFileSync(join(home, ".orchestrator", "debriefs", "orch", "search-S2", "debrief.json"), "{}");

    const board = await loadHarnessBoard({ repo, epic }, home);

    assert.equal(board.error, null);
    assert.deepEqual(board.state?.stories.map((story) => [story.id, story.debrief]), [["S1", true], ["S2", false]]);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
