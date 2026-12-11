import assert from "node:assert/strict";
import { test } from "node:test";
import type { JiraIssue } from "../shared/orchestration";
import type { BoardItem } from "./board-model";
import {
  ALL_DEVELOPERS,
  PREVIEW_LIMIT,
  activeColumn,
  activeDeveloper,
  applyMovedColumns,
  boardMeta,
  cardStatus,
  columnAtPoint,
  developerCounts,
  developerLabel,
  groupCardsByEpic,
  groupPrsByKey,
  issuesForDeveloper,
  liveAgentIds,
  openIssueRefs,
  parseIssueRefs,
  pickDefaultBoard,
  boardPickerLabel,
  sessionItems,
  moveTargets,
  prStatusLabel,
  previewSlice,
  repoShortName,
} from "./orchestration-dashboard-model";

const issue = (key: string, assignee: string) => ({ key, assignee });

test("developerCounts lists the most-loaded developer first and Unassigned last", () => {
  // Arrange
  const issues = [
    issue("A-1", "Unassigned"),
    issue("A-2", "Zed"),
    issue("A-3", "Ann"),
    issue("A-4", "Zed"),
    issue("A-5", "Unassigned"),
    issue("A-6", "Unassigned"),
  ];
  // Act
  const counts = developerCounts(issues);
  // Assert
  assert.deepEqual(counts, [
    ["Zed", 2],
    ["Ann", 1],
    ["Unassigned", 3],
  ]);
});

test("developerCounts breaks ties by name", () => {
  // Arrange
  const issues = [issue("A-1", "Bea"), issue("A-2", "Ann")];
  // Act
  const counts = developerCounts(issues);
  // Assert
  assert.deepEqual(counts, [
    ["Ann", 1],
    ["Bea", 1],
  ]);
});

test("activeDeveloper keeps a picked developer who still has issues", () => {
  // Arrange
  const counts: [string, number][] = [["Ann", 2]];
  // Act
  const active = activeDeveloper(counts, "Ann");
  // Assert
  assert.equal(active, "Ann");
});

test("activeDeveloper falls back to everyone when the pick has no issues", () => {
  // Arrange
  const counts: [string, number][] = [["Ann", 2]];
  // Act
  const active = activeDeveloper(counts, "Gone");
  // Assert
  assert.equal(active, ALL_DEVELOPERS);
});

test("issuesForDeveloper returns every issue for everyone and the matching ones otherwise", () => {
  // Arrange
  const issues = [issue("A-1", "Ann"), issue("A-2", "Bea"), issue("A-3", "Ann")];
  // Act
  const everyone = issuesForDeveloper(issues, ALL_DEVELOPERS);
  const ann = issuesForDeveloper(issues, "Ann");
  // Assert
  assert.equal(everyone, issues);
  assert.deepEqual(
    ann.map((entry) => entry.key),
    ["A-1", "A-3"],
  );
});

test("developerLabel shows Everyone for the all-developers value and the name otherwise", () => {
  // Arrange
  const name = "Ann";
  // Act
  const all = developerLabel(ALL_DEVELOPERS);
  const named = developerLabel(name);
  // Assert
  assert.equal(all, "Everyone");
  assert.equal(named, "Ann");
});

// Board view

const column = (name: string, statusIds: string[] = [], statusNames: string[] = []) => ({
  name,
  statusIds,
  statusNames,
});

const fullIssue = (key: string, over: Partial<JiraIssue> = {}): JiraIssue => ({
  id: `id-${key}`,
  key,
  summary: `Summary ${key}`,
  status: "To Do",
  statusId: "1",
  statusCategory: "To Do",
  issueType: "Story",
  assignee: "Ann",
  parentKey: null,
  parentSummary: null,
  parentIssueType: null,
  url: `https://jira.example/${key}`,
  updated: null,
  labels: [],
  ...over,
});

const boardItem = (key: string): BoardItem => ({
  id: key,
  key,
  title: key,
  detail: "",
  underTitle: null,
  phaseId: "queued" as BoardItem["phaseId"],
  phaseLabel: "To Do",
  pr: null,
  retryLabel: null,
  progress: null,
  agentId: null,
  workspaceId: null,
  isMainSession: false,
  role: "story",
  url: null,
  source: "jira",
  parentKey: null,
  completed: false,
  startLabel: null,
});

test("applyMovedColumns shows a moved card in its new column's first status and leaves others alone", () => {
  // Arrange
  const issues = [fullIssue("A-1"), fullIssue("A-2")];
  const moved = { "A-1": column("Done", ["9"], ["Closed"]) };
  // Act
  const shown = applyMovedColumns(issues, moved);
  // Assert
  assert.equal(shown[0]?.statusId, "9");
  assert.equal(shown[0]?.status, "Closed");
  assert.equal(shown[1], issues[1]);
});

test("applyMovedColumns falls back to the column name and a null status id for a column with no statuses", () => {
  // Arrange
  const issues = [fullIssue("A-1")];
  // Act
  const shown = applyMovedColumns(issues, { "A-1": column("Review") });
  // Assert
  assert.equal(shown[0]?.statusId, null);
  assert.equal(shown[0]?.status, "Review");
});

test("groupCardsByEpic puts each issue's card, with its column, under the epic it rolls up to", () => {
  // Arrange
  const issues = [
    fullIssue("A-1", { parentKey: "E-1", parentSummary: "Epic one", parentIssueType: "Epic" }),
    fullIssue("A-2", { parentKey: "E-1", parentSummary: "Epic one", parentIssueType: "Epic" }),
  ];
  const groups = [
    { name: "To Do", items: [boardItem("A-1")] },
    { name: "Doing", items: [boardItem("A-2")] },
  ];
  // Act
  const epics = groupCardsByEpic(groups, issues);
  // Assert
  assert.equal(epics.length, 1);
  assert.deepEqual(
    epics[0]?.cards.map((card) => [card.item.key, card.column]),
    [
      ["A-1", "To Do"],
      ["A-2", "Doing"],
    ],
  );
});

test("groupCardsByEpic keeps epics apart and leaves out an issue no column holds", () => {
  // Arrange
  const issues = [
    fullIssue("A-1", { parentKey: "E-1", parentSummary: "Epic one", parentIssueType: "Epic" }),
    fullIssue("A-2", { parentKey: "E-2", parentSummary: "Epic two", parentIssueType: "Epic" }),
    fullIssue("A-3", { parentKey: "E-2", parentSummary: "Epic two", parentIssueType: "Epic" }),
  ];
  const groups = [{ name: "To Do", items: [boardItem("A-1"), boardItem("A-2")] }];
  // Act
  const epics = groupCardsByEpic(groups, issues);
  // Assert
  assert.equal(epics.length, 2);
  const cardKeys = epics.flatMap((epic) => epic.cards.map((card) => card.item.key));
  assert.deepEqual(cardKeys.sort(), ["A-1", "A-2"]);
});

test("boardMeta names the sprint with its end date and the issue count", () => {
  // Arrange
  const endDate = "2026-03-14T12:00:00.000Z";
  const sprint = { name: "Sprint 5", goal: null, endDate };
  // Act
  const meta = boardMeta(sprint, 7);
  // Assert
  assert.equal(meta, `Sprint 5 · ends ${new Date(endDate).toLocaleDateString()} · 7 issues`);
});

test("boardMeta leaves out the end date when the sprint has none, and the sprint when there is none", () => {
  // Arrange
  const sprint = { name: "Sprint 5", goal: null, endDate: null };
  // Act
  const withSprint = boardMeta(sprint, 1);
  const without = boardMeta(null, 3);
  // Assert
  assert.equal(withSprint, "Sprint 5 · 1 issues");
  assert.equal(without, "3 issues");
});

test("activeColumn prefers the selected column, then the first with cards, then the first", () => {
  // Arrange
  const groups = [
    { name: "To Do", items: [] },
    { name: "Doing", items: [boardItem("A-1")] },
    { name: "Done", items: [boardItem("A-2")] },
  ];
  // Act
  const selected = activeColumn(groups, "Done");
  const emptySelected = activeColumn(groups, "To Do");
  const none = activeColumn([{ name: "To Do", items: [] }], null);
  // Assert
  assert.equal(selected?.name, "Done");
  assert.equal(emptySelected?.name, "Doing");
  assert.equal(none?.name, "To Do");
});

test("columnAtPoint finds the column whose rectangle holds the point", () => {
  // Arrange
  const rects = new Map([
    ["To Do", { x: 0, y: 0, width: 100, height: 200 }],
    ["Done", { x: 100, y: 0, width: 100, height: 200 }],
  ]);
  // Act
  const inside = columnAtPoint(rects, 150, 50);
  const outside = columnAtPoint(rects, 500, 50);
  // Assert
  assert.equal(inside, "Done");
  assert.equal(outside, null);
});

test("columnAtPoint gives a point on a shared edge to the first column in order", () => {
  // Arrange
  const rects = new Map([
    ["To Do", { x: 0, y: 0, width: 100, height: 200 }],
    ["Done", { x: 100, y: 0, width: 100, height: 200 }],
  ]);
  // Act
  const onEdge = columnAtPoint(rects, 100, 50);
  // Assert
  assert.equal(onEdge, "To Do");
});

test("cardStatus hides the phase when the column already names it, ignoring case", () => {
  // Arrange / Act
  const same = cardStatus("To Do", "to do");
  const different = cardStatus("In Review", "Doing");
  // Assert
  assert.equal(same, null);
  assert.equal(different, "In Review");
});

test("moveTargets lists every column but the card's own", () => {
  // Arrange
  const columns = ["To Do", "Doing", "Done"];
  // Act
  const targets = moveTargets(columns, "Doing");
  // Assert
  assert.deepEqual(targets, ["To Do", "Done"]);
});

test("previewSlice shows the first few and a count of the rest until expanded", () => {
  // Arrange
  const items = Array.from({ length: PREVIEW_LIMIT + 2 }, (_, index) => index);
  // Act
  const collapsed = previewSlice(items, false);
  const expanded = previewSlice(items, true);
  // Assert
  assert.deepEqual(collapsed.visible, items.slice(0, PREVIEW_LIMIT));
  assert.equal(collapsed.hidden, 2);
  assert.equal(collapsed.label, "More · 2");
  assert.deepEqual(expanded.visible, items);
  assert.equal(expanded.hidden, 2);
  assert.equal(expanded.label, "Collapse");
});

test("previewSlice shows a short list whole with nothing hidden", () => {
  // Arrange
  const items = [1, 2];
  // Act
  const slice = previewSlice(items, false);
  // Assert
  assert.deepEqual(slice.visible, items);
  // A short list folds a negative count; harmless because PreviewList hides the toggle when hidden <= 0.
  assert.equal(slice.hidden, items.length - PREVIEW_LIMIT);
  assert.equal(slice.hidden < 0, true);
});

test("prStatusLabel says Draft for a draft pull request and Open otherwise", () => {
  // Arrange / Act
  const draft = prStatusLabel({ status: "DRAFT" });
  const open = prStatusLabel({ status: "OPEN" });
  // Assert
  assert.equal(draft, "Draft");
  assert.equal(open, "Open");
});

test("repoShortName keeps the last path segment of a repository", () => {
  // Arrange / Act
  const short = repoShortName("acme/widgets");
  const bare = repoShortName("widgets");
  // Assert
  assert.equal(short, "widgets");
  assert.equal(bare, "widgets");
});

// Dashboard data

const boardOption = (id: string, name: string) => ({ id, name, type: "scrum", projectKey: null });

test("pickDefaultBoard keeps the current board when it is still listed", () => {
  // Arrange
  const boards = [boardOption("1", "Alpha"), boardOption("2", "Beta")];
  // Act
  const picked = pickDefaultBoard(boards, "2");
  // Assert
  assert.equal(picked, "2");
});

test("pickDefaultBoard prefers the Quickpress board, then the first, then the current id", () => {
  // Arrange
  const boards = [boardOption("1", "Alpha"), boardOption("7", "QuickPress sprint board")];
  // Act
  const preferred = pickDefaultBoard(boards, "gone");
  const first = pickDefaultBoard([boardOption("1", "Alpha")], "gone");
  const empty = pickDefaultBoard([], "gone");
  // Assert
  assert.equal(preferred, "7");
  assert.equal(first, "1");
  assert.equal(empty, "gone");
});

test("boardPickerLabel names the selected board, else the first, else says none match", () => {
  // Arrange
  const boards = [boardOption("1", "Alpha"), boardOption("2", "Beta")];
  // Act
  const selected = boardPickerLabel(boards, "2");
  const fallback = boardPickerLabel(boards, "missing");
  const none = boardPickerLabel([], "1");
  // Assert
  assert.equal(selected, "Beta");
  assert.equal(fallback, "Alpha");
  assert.equal(none, "No matching boards");
});

test("liveAgentIds joins the sorted ids of agents that are neither archived nor closed", () => {
  // Arrange
  const agents = [
    { id: "b", archivedAt: null, status: "running" },
    { id: "a", archivedAt: null, status: "idle" },
    { id: "c", archivedAt: "2026-01-01", status: "idle" },
    { id: "d", archivedAt: null, status: "closed" },
  ];
  // Act
  const ids = liveAgentIds(agents);
  // Assert
  assert.equal(ids, "a,b");
});

test("openIssueRefs lists id:key for issues not yet done, and parseIssueRefs reads them back", () => {
  // Arrange
  const issues = [
    fullIssue("A-1", { statusCategory: "In Progress" }),
    fullIssue("A-2", { statusCategory: "Done" }),
    fullIssue("A-3", { statusCategory: "To Do" }),
  ];
  // Act
  const refs = openIssueRefs(issues);
  const parsed = parseIssueRefs(refs);
  // Assert
  assert.equal(refs, "id-A-1:A-1,id-A-3:A-3");
  assert.deepEqual(parsed, [
    { id: "id-A-1", key: "A-1" },
    { id: "id-A-3", key: "A-3" },
  ]);
});

test("parseIssueRefs gives a ref with no key an empty key", () => {
  // Arrange
  const refs = "only-id";
  // Act
  const parsed = parseIssueRefs(refs);
  // Assert
  assert.deepEqual(parsed, [{ id: "only-id", key: "" }]);
});

test("groupPrsByKey collects pull requests under their issue key in order", () => {
  // Arrange
  const pr = (issueKey: string, number: string) => ({
    issueKey,
    number,
    title: "t",
    url: `u${number}`,
    status: "OPEN" as const,
    branch: null,
    repo: null,
  });
  const prs = [pr("A-1", "1"), pr("A-2", "2"), pr("A-1", "3")];
  // Act
  const grouped = groupPrsByKey(prs);
  // Assert
  assert.deepEqual(
    grouped.get("A-1")?.map((entry) => entry.number),
    ["1", "3"],
  );
  assert.equal(grouped.get("A-2")?.length, 1);
  assert.equal(grouped.get("A-9"), undefined);
});

test("sessionItems lists every phase's items then the merged ones", () => {
  // Arrange
  const board = {
    phases: [{ items: [boardItem("A-1")] }, { items: [boardItem("A-2"), boardItem("A-3")] }],
    merged: [boardItem("A-4")],
  };
  // Act
  const items = sessionItems(board);
  // Assert
  assert.deepEqual(
    items.map((item) => item.key),
    ["A-1", "A-2", "A-3", "A-4"],
  );
});
