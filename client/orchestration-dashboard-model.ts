import {
  type BoardItem,
  type JiraColumnGroup,
  groupJiraEpics,
} from "./board-model";
import type {
  JiraBoardColumn,
  JiraBoardOption,
  JiraIssue,
  JiraPullRequest,
  JiraSprint,
} from "../shared/orchestration";

// Pure logic for the Orchestration dashboard: no React, no host calls. The views in
// `orchestration-dashboard/` call these so each rule can be tested on plain data.

/** The developer filter value that means "show every developer". */
export const ALL_DEVELOPERS = "__all__";

/** Developers with their issue counts: most-loaded first, "Unassigned" always last. */
export function developerCounts(issues: ReadonlyArray<{ assignee: string }>): [string, number][] {
  const counts = new Map<string, number>();
  for (const issue of issues) {
    counts.set(issue.assignee, (counts.get(issue.assignee) ?? 0) + 1);
  }
  return [...counts.entries()].sort(([leftName, left], [rightName, right]) =>
    leftName === "Unassigned"
      ? 1
      : rightName === "Unassigned"
        ? -1
        : right - left || leftName.localeCompare(rightName),
  );
}

/** The picked developer if they still have issues; otherwise everyone. */
export function activeDeveloper(counts: ReadonlyArray<readonly [string, number]>, picked: string): string {
  return counts.some(([name]) => name === picked) ? picked : ALL_DEVELOPERS;
}

/** The issues the developer filter keeps. */
export function issuesForDeveloper<T extends { assignee: string }>(issues: T[], developer: string): T[] {
  return developer === ALL_DEVELOPERS ? issues : issues.filter((issue) => issue.assignee === developer);
}

/** What the developer picker shows for a value. */
export function developerLabel(name: string): string {
  return name === ALL_DEVELOPERS ? "Everyone" : name;
}

/** The issues as the board shows them, with a just-moved card already in its new column. */
export function applyMovedColumns(
  issues: JiraIssue[],
  moved: Record<string, JiraBoardColumn>,
): JiraIssue[] {
  return issues.map((issue) => {
    const column = moved[issue.key];
    return column
      ? { ...issue, statusId: column.statusIds[0] ?? null, status: column.statusNames[0] ?? column.name }
      : issue;
  });
}

/** The same cards regrouped under the epic each one rolls up to; each keeps its column. */
export function groupCardsByEpic(groups: JiraColumnGroup[], issues: JiraIssue[]) {
  const placed = new Map(
    groups.flatMap((group) => group.items.map((item) => [item.key, { item, column: group.name }] as const)),
  );
  return groupJiraEpics(issues).map((epic) => ({
    ...epic,
    cards: epic.issues.flatMap((issue) => placed.get(issue.key) ?? []),
  }));
}

/** The line under the board title: sprint, its end date, and how many issues show. */
export function boardMeta(sprint: JiraSprint | null | undefined, count: number): string {
  return sprint
    ? `${sprint.name}${sprint.endDate ? ` · ends ${new Date(sprint.endDate).toLocaleDateString()}` : ""} · ${count} issues`
    : `${count} issues`;
}

/** The column the compact board shows: the selected one with cards, else the first with cards. */
export function activeColumn(groups: JiraColumnGroup[], selected: string | null): JiraColumnGroup | undefined {
  return (
    groups.find((group) => group.name === selected && group.items.length > 0) ??
    groups.find((group) => group.items.length > 0) ??
    groups[0]
  );
}

export type ColumnRect = { x: number; y: number; width: number; height: number };

/** The column whose measured rectangle holds the point, or null. */
export function columnAtPoint(
  rects: Iterable<readonly [string, ColumnRect]>,
  x: number,
  y: number,
): string | null {
  for (const [name, rect] of rects) {
    if (x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height) {
      return name;
    }
  }
  return null;
}

/** A card's phase chip; null when the column already names it. */
export function cardStatus(phaseLabel: string, column: string): string | null {
  return phaseLabel.toLowerCase() === column.toLowerCase() ? null : phaseLabel;
}

/** The columns a card can move to: all but its own. */
export function moveTargets(columns: string[], column: string): string[] {
  return columns.filter((name) => name !== column);
}

/** How many rows a preview list shows before it folds the rest. */
export const PREVIEW_LIMIT = 5;

/** The rows a preview list shows, how many it folds, and the toggle's label. */
export function previewSlice<T>(items: T[], expanded: boolean): { visible: T[]; hidden: number; label: string } {
  const hidden = items.length - PREVIEW_LIMIT;
  const visible = expanded || hidden <= 0 ? items : items.slice(0, PREVIEW_LIMIT);
  const label = expanded ? "Collapse" : `More · ${hidden}`;
  return { visible, hidden, label };
}

/** The pull request badge on a card. */
export function prStatusLabel(pr: Pick<JiraPullRequest, "status">): string {
  return pr.status === "DRAFT" ? "Draft" : "Open";
}

/** A repository's short name: its last path segment. */
export function repoShortName(repo: string): string | undefined {
  return repo.split("/").pop();
}

/** The board to select after the list loads: the current one if listed, else the Quickpress board, else the first. */
export function pickDefaultBoard(boards: ReadonlyArray<Pick<JiraBoardOption, "id" | "name">>, current: string): string {
  if (boards.some((board) => board.id === current)) {
    return current;
  }
  const quickpress = boards.find((board) => board.name.toLowerCase().includes("quickpress"));
  return quickpress?.id ?? boards[0]?.id ?? current;
}

/** What the board picker button shows. */
export function boardPickerLabel(
  boards: ReadonlyArray<Pick<JiraBoardOption, "id" | "name">>,
  selectedId: string,
): string {
  const selected = boards.find((board) => board.id === selectedId) ?? boards[0];
  return selected ? selected.name : "No matching boards";
}

/** Ids of agents still live, sorted and comma-joined so the string only changes when the set does. */
export function liveAgentIds(
  agents: ReadonlyArray<{ id: string; archivedAt?: string | null; status: string }>,
): string {
  return agents
    .filter((agent) => !agent.archivedAt && agent.status !== "closed")
    .map((agent) => agent.id)
    .sort()
    .join(",");
}

/** `id:key` for each issue not yet done (done work has merged), comma-joined. */
export function openIssueRefs(issues: ReadonlyArray<Pick<JiraIssue, "id" | "key" | "statusCategory">>): string {
  return issues
    .filter((issue) => issue.statusCategory.toLowerCase() !== "done")
    .map((issue) => `${issue.id}:${issue.key}`)
    .join(",");
}

/** The inverse of `openIssueRefs`. */
export function parseIssueRefs(refs: string): { id: string; key: string }[] {
  return refs.split(",").map((ref) => {
    const [id = "", key = ""] = ref.split(":");
    return { id, key };
  });
}

/** Pull requests grouped under their issue key. */
export function groupPrsByKey(prs: JiraPullRequest[]): Map<string, JiraPullRequest[]> {
  const map = new Map<string, JiraPullRequest[]>();
  for (const pr of prs) {
    map.set(pr.issueKey, [...(map.get(pr.issueKey) ?? []), pr]);
  }
  return map;
}

/** Every agent-session card: each phase's, then the merged ones. */
export function sessionItems(board: { phases: ReadonlyArray<{ items: BoardItem[] }>; merged: BoardItem[] }): BoardItem[] {
  return [...board.phases.flatMap((phase) => phase.items), ...board.merged];
}
