import assert from "node:assert/strict";
import { test } from "node:test";
import type { StandupTodo } from "../../shared/orchestration";
import {
  browserPathText,
  errorMessage,
  folderRows,
  groupByDate,
  kindLabel,
  mergedLabel,
  personalPreview,
  prKeyText,
  prRepoText,
  splitMergedPrs,
  selectedTemplateText,
  splitTodos,
  suggestedTemplateName,
  templateRows,
  todoDateLabel,
  todoPlaceholder,
  visiblePrs,
  withAddedTodo,
  withRemovedTodo,
  withToggledTodo,
} from "./standup-model";
import type { FolderListing, MergedPr, TemplateListing } from "./standup-model";

function todo(id: string, date: string, done = false): StandupTodo {
  return { id, date, done, text: `todo ${id}`, kind: "todo" };
}

test("groupByDate splits items at a day boundary and keeps their order", () => {
  const groups = groupByDate([todo("a", "2026-12-11"), todo("b", "2026-12-11"), todo("c", "2026-12-10")]);

  assert.deepEqual(
    groups.map((group) => [group.date, group.items.map((item) => item.id)]),
    [
      ["2026-12-11", ["a", "b"]],
      ["2026-12-10", ["c"]],
    ],
  );
});

test("groupByDate keeps a date that reappears after another as a separate group", () => {
  const groups = groupByDate([todo("a", "2026-12-11"), todo("b", "2026-12-10"), todo("c", "2026-12-11")]);

  assert.deepEqual(
    groups.map((group) => [group.date, group.items.map((item) => item.id)]),
    [
      ["2026-12-11", ["a"]],
      ["2026-12-10", ["b"]],
      ["2026-12-11", ["c"]],
    ],
  );
});

test("groupByDate returns no groups for empty input", () => {
  assert.deepEqual(groupByDate([]), []);
});

test("splitTodos separates open from done items and counts the done ones", () => {
  const result = splitTodos([
    todo("a", "2026-12-11"),
    todo("b", "2026-12-11", true),
    todo("c", "2026-12-10", true),
    todo("d", "2026-12-10"),
  ]);

  assert.deepEqual(
    result.openGroups.map((group) => [group.date, group.items.map((item) => item.id)]),
    [
      ["2026-12-11", ["a"]],
      ["2026-12-10", ["d"]],
    ],
  );
  assert.deepEqual(
    result.completedGroups.map((group) => [group.date, group.items.map((item) => item.id)]),
    [
      ["2026-12-11", ["b"]],
      ["2026-12-10", ["c"]],
    ],
  );
  assert.equal(result.completedCount, 2);
});

test("splitTodos has nothing completed when every item is open", () => {
  const result = splitTodos([todo("a", "2026-12-11")]);

  assert.equal(result.completedCount, 0);
  assert.deepEqual(result.completedGroups, []);
});

test("kindLabel names each kind of todo item", () => {
  assert.deepEqual(
    (["todo", "blocker", "note"] as const).map((kind) => kindLabel(kind)),
    ["Todo", "Blocker", "Note"],
  );
});

test("todoPlaceholder prompts differently for each kind", () => {
  assert.equal(todoPlaceholder("todo"), "What needs to get done?");
  assert.equal(todoPlaceholder("blocker"), "What’s blocking today?");
  assert.equal(todoPlaceholder("note"), "Additional note for the file");
});

test("todoDateLabel marks today's date and leaves other dates plain", () => {
  assert.equal(todoDateLabel("2026-12-11", "2026-12-11"), "TODAY · 2026-12-11");
  assert.equal(todoDateLabel("2026-12-10", "2026-12-11"), "2026-12-10");
});

const editable = [todo("a", "2026-12-11"), todo("b", "2026-12-11", true), todo("c", "2026-12-10")];

test("withAddedTodo keeps only today's items and appends the new open one", () => {
  const next = withAddedTodo(editable, "2026-12-11", "blocker", "waiting on review");

  assert.deepEqual(next, [
    todo("a", "2026-12-11"),
    todo("b", "2026-12-11", true),
    { kind: "blocker", text: "waiting on review", done: false },
  ]);
});

test("withAddedTodo starts a fresh list when today has no items yet", () => {
  assert.deepEqual(withAddedTodo([todo("c", "2026-12-10")], "2026-12-11", "todo", "first"), [
    { kind: "todo", text: "first", done: false },
  ]);
});

test("withToggledTodo flips only the target within the target's date", () => {
  const next = withToggledTodo(editable, editable[0]);

  assert.deepEqual(
    next.map((item) => [item.id, item.done]),
    [
      ["a", true],
      ["b", true],
    ],
  );
});

test("withToggledTodo reopens a done target", () => {
  const next = withToggledTodo(editable, editable[1]);

  assert.deepEqual(
    next.map((item) => [item.id, item.done]),
    [
      ["a", false],
      ["b", false],
    ],
  );
});

test("withRemovedTodo drops the target and keeps only its date's other items", () => {
  const next = withRemovedTodo(editable, editable[0]);

  assert.deepEqual(
    next.map((item) => item.id),
    ["b"],
  );
});

test("errorMessage uses an Error's message and the fallback for anything else", () => {
  assert.equal(errorMessage(new Error("boom"), "fallback"), "boom");
  assert.equal(errorMessage("boom", "fallback"), "fallback");
  assert.equal(errorMessage(undefined, "fallback"), "fallback");
});

function pr(key: string, number = "1", repo = "acme/web"): MergedPr {
  return { key, number, repo, title: `pr ${key}`, url: "https://example.test/pr", mergedAt: "" };
}

function story(key: string): { key: string; projectKey: string } {
  return { key, projectKey: key.split("-")[0] };
}

test("splitMergedPrs sends a PR to work by exact story key", () => {
  const { workPrs, personalPrs } = splitMergedPrs([pr("DCE-1"), pr("OTHER-9")], [story("DCE-1")]);

  assert.deepEqual(workPrs.map((item) => item.key), ["DCE-1"]);
  assert.deepEqual(personalPrs.map((item) => item.key), ["OTHER-9"]);
});

test("splitMergedPrs sends a PR to work by project prefix even without a matching story", () => {
  const { workPrs, personalPrs } = splitMergedPrs([pr("DCE-77"), pr("ZZZ-1")], [story("DCE-1")]);

  assert.deepEqual(workPrs.map((item) => item.key), ["DCE-77"]);
  assert.deepEqual(personalPrs.map((item) => item.key), ["ZZZ-1"]);
});

test("splitMergedPrs treats a PR with an empty key as personal", () => {
  const { workPrs, personalPrs } = splitMergedPrs([pr("")], [story("DCE-1")]);

  assert.deepEqual(workPrs, []);
  assert.equal(personalPrs.length, 1);
});

test("splitMergedPrs makes everything personal when there are no work items", () => {
  const { workPrs, personalPrs } = splitMergedPrs([pr("DCE-1")], []);

  assert.deepEqual(workPrs, []);
  assert.equal(personalPrs.length, 1);
});

test("mergedLabel adds the date when there is one", () => {
  assert.equal(mergedLabel("2026-12-11"), "MERGED TODAY · 2026-12-11");
  assert.equal(mergedLabel(""), "MERGED TODAY");
});

test("personalPreview shows no toggle when everything fits in the preview", () => {
  assert.deepEqual(personalPreview(3, false), { limit: 3, toggleText: null });
});

test("personalPreview collapsed limits to three and offers to show the rest", () => {
  assert.deepEqual(personalPreview(4, false), { limit: 3, toggleText: "Show all 4 (+1 more)" });
});

test("personalPreview expanded has no limit and offers to collapse", () => {
  assert.deepEqual(personalPreview(4, true), { limit: undefined, toggleText: "Show top 3" });
});

test("visiblePrs cuts to the limit and shows everything without one", () => {
  const prs = [pr("A-1"), pr("A-2"), pr("A-3"), pr("A-4")];

  assert.deepEqual(visiblePrs(prs, 3).map((item) => item.key), ["A-1", "A-2", "A-3"]);
  assert.equal(visiblePrs(prs, undefined).length, 4);
});

test("prKeyText falls back to the PR number when there is no story key", () => {
  assert.equal(prKeyText(pr("DCE-1", "12")), "DCE-1");
  assert.equal(prKeyText(pr("", "12")), "#12");
});

test("prRepoText shows the repo name without its owner, and only the number without a repo", () => {
  assert.equal(prRepoText(pr("DCE-1", "12", "acme/web")), "web #12");
  assert.equal(prRepoText(pr("DCE-1", "12", "")), "#12");
});

const vault: TemplateListing = {
  templates: [
    { name: "Standup", path: "/vault/T/standup.md" },
    { name: "Weekly", path: "/vault/T/weekly.md" },
  ],
  suggestedPath: "/vault/T/standup.md",
};

test("selectedTemplateText names the chosen template, else its path, else the built-in", () => {
  assert.equal(selectedTemplateText(vault, "/vault/T/weekly.md"), "Weekly");
  assert.equal(selectedTemplateText(vault, "/elsewhere/x.md"), "/elsewhere/x.md");
  assert.equal(selectedTemplateText(vault, ""), "Built-in standup");
});

test("suggestedTemplateName is the suggested template's name, Standup when it is missing, null when none", () => {
  assert.equal(suggestedTemplateName(vault), "Standup");
  assert.equal(suggestedTemplateName({ ...vault, suggestedPath: "/gone.md" }), "Standup");
  assert.equal(
    suggestedTemplateName({
      templates: [{ name: "Weekly", path: "/vault/T/weekly.md" }],
      suggestedPath: "/vault/T/weekly.md",
    }),
    "Weekly",
  );
  assert.equal(suggestedTemplateName({ ...vault, suggestedPath: null }), null);
});

test("templateRows lists the built-in first and marks selected and suggested rows", () => {
  assert.deepEqual(
    templateRows(vault, "/vault/T/weekly.md").map((row) => [row.path, row.label]),
    [
      ["", "Built-in standup"],
      ["/vault/T/standup.md", "Standup · suggested"],
      ["/vault/T/weekly.md", "Weekly · selected"],
    ],
  );
  assert.deepEqual(
    templateRows(vault, "/vault/T/standup.md").map((row) => row.label),
    ["Built-in standup", "Standup · selected", "Weekly"],
  );
});

test("templateRows returns the selected flag with each row", () => {
  assert.deepEqual(
    templateRows(vault, "/vault/T/weekly.md").map((row) => [row.path, row.selected]),
    [
      ["", false],
      ["/vault/T/standup.md", false],
      ["/vault/T/weekly.md", true],
    ],
  );
});

test("templateRows never suggests the built-in, even when the suggestion is empty", () => {
  assert.deepEqual(
    templateRows({ templates: [], suggestedPath: "" }, "/x.md").map((row) => row.label),
    ["Built-in standup"],
  );
  assert.deepEqual(
    templateRows({ templates: [], suggestedPath: "" }, "").map((row) => row.label),
    ["Built-in standup · selected"],
  );
});

test("folderRows and browserPathText read the listing, with a loading fallback", () => {
  const listing: FolderListing = {
    path: "/vault",
    parent: "/",
    entries: [{ name: "Daily", path: "/vault/Daily" }],
  };

  assert.deepEqual(folderRows(listing), [{ name: "Daily", path: "/vault/Daily" }]);
  assert.equal(browserPathText(listing), "/vault");
  assert.deepEqual(folderRows(null), []);
  assert.equal(browserPathText(null), "Loading…");
});
