import type { EpicBoard, JiraIssue } from "./orchestration";

export const TAB_IDS = ["initiatives", "today", "todos", "board"] as const;

export type TabId = (typeof TAB_IDS)[number];

export const TABS: readonly { id: TabId; label: string }[] = [
  { id: "initiatives", label: "Workstreams" },
  { id: "today", label: "Today" },
  { id: "todos", label: "Todos" },
  { id: "board", label: "Board" },
];

// Each source is null while it hasn't loaded.
export type TabCountsInput = {
  boards: readonly EpicBoard[] | null;
  sprintIssues: readonly JiraIssue[] | null;
};

export function tabCounts(input: TabCountsInput): Record<TabId, number | null> {
  const { boards, sprintIssues } = input;
  return {
    initiatives: boards?.length ?? null,
    today: null,
    todos: null,
    board: sprintIssues?.length ?? null,
  };
}
