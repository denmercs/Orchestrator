import assert from "node:assert/strict";
import { test } from "node:test";
import type { EpicBoard, JiraIssue } from "./orchestration";
import { TABS, tabCounts } from "./dashboard-tabs";

const boards = (n: number) => Array.from({ length: n }, () => ({}) as EpicBoard);
const issues = (n: number) => Array.from({ length: n }, () => ({}) as JiraIssue);

test("the dashboard has four tabs in order: Workstreams, Today, Todos, Board", () => {
  assert.deepEqual(
    TABS.map((tab) => [tab.id, tab.label]),
    [
      ["initiatives", "Workstreams"],
      ["today", "Today"],
      ["todos", "Todos"],
      ["board", "Board"],
    ],
  );
});

test("with every source loaded, tabs count boards and sprint issues; Today and Todos stay null", () => {
  assert.deepEqual(tabCounts({ boards: boards(3), sprintIssues: issues(5) }), {
    initiatives: 3,
    today: null,
    todos: null,
    board: 5,
  });
});

test("loaded but empty sources count 0, not null", () => {
  assert.deepEqual(tabCounts({ boards: [], sprintIssues: [] }), {
    initiatives: 0,
    today: null,
    todos: null,
    board: 0,
  });
});

const allNull = { initiatives: null, today: null, todos: null, board: null };

test("boards not loaded gives a null Initiatives count", () => {
  assert.equal(tabCounts({ boards: null, sprintIssues: issues(5) }).initiatives, null);
});

test("no sprint loaded gives a null Board count", () => {
  assert.equal(tabCounts({ boards: boards(3), sprintIssues: null }).board, null);
});

test("with no source loaded, every count is null", () => {
  assert.deepEqual(tabCounts({ boards: null, sprintIssues: null }), allNull);
});
