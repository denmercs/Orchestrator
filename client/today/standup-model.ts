import type { RpcOutput } from "@getpaseo/plugin";
import type {
  listOrchestrationFolders,
  listOrchestrationMergedPrs,
  listOrchestrationStandupWork,
  listOrchestrationTemplates,
  StandupTodo,
  StandupTodoKind,
} from "../../shared/orchestration";

export type FolderListing = RpcOutput<typeof listOrchestrationFolders>;
export type TemplateListing = RpcOutput<typeof listOrchestrationTemplates>;
export type MergedListing = RpcOutput<typeof listOrchestrationMergedPrs>;
export type WorkListing = RpcOutput<typeof listOrchestrationStandupWork>;
export type MergedPr = MergedListing["prs"][number];

export const PERSONAL_PREVIEW_COUNT = 3;

export type TodoGroup = { date: string; items: StandupTodo[] };

/** Groups items by daily note, preserving the server's newest-first order. */
export function groupByDate(items: StandupTodo[]): TodoGroup[] {
  const groups: TodoGroup[] = [];
  for (const item of items) {
    const last = groups.at(-1);
    if (last && last.date === item.date) {
      last.items.push(item);
    } else {
      groups.push({ date: item.date, items: [item] });
    }
  }
  return groups;
}

/** Open items from every daily note stay in view; completed ones move to a modal. */
export function splitTodos(todos: StandupTodo[]): {
  openGroups: TodoGroup[];
  completedGroups: TodoGroup[];
  completedCount: number;
} {
  const openGroups = groupByDate(todos.filter((item) => !item.done));
  const completedGroups = groupByDate(todos.filter((item) => item.done));
  const completedCount = todos.length - openGroups.reduce((sum, group) => sum + group.items.length, 0);
  return { openGroups, completedGroups, completedCount };
}

export function kindLabel(kind: StandupTodoKind): string {
  return kind === "todo" ? "Todo" : kind === "blocker" ? "Blocker" : "Note";
}

export function todoPlaceholder(kind: StandupTodoKind): string {
  if (kind === "blocker") {
    return "What’s blocking today?";
  }
  if (kind === "note") {
    return "Additional note for the file";
  }
  return "What needs to get done?";
}

/** A day heading in the todo list; today's date gets a "TODAY" prefix. */
export function todoDateLabel(date: string, today: string): string {
  return date === today ? `TODAY · ${date}` : date;
}

export type TodoDraft = Pick<StandupTodo, "kind" | "text" | "done">;

/** Items to persist after adding one: today's note plus the new open item. */
export function withAddedTodo(
  todos: StandupTodo[],
  today: string,
  kind: StandupTodoKind,
  text: string,
): TodoDraft[] {
  return [...todos.filter((item) => item.date === today), { kind, text, done: false }];
}

/** Items to persist after flipping the target; only the target's date is rewritten. */
export function withToggledTodo(todos: StandupTodo[], target: StandupTodo): StandupTodo[] {
  return todos
    .filter((item) => item.date === target.date)
    .map((item) => (item.id === target.id ? { ...item, done: !item.done } : item));
}

/** Items to persist after dropping the target; only the target's date is rewritten. */
export function withRemovedTodo(todos: StandupTodo[], target: StandupTodo): StandupTodo[] {
  return todos.filter((item) => item.date === target.date && item.id !== target.id);
}

export function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

/** A PR is work when its key is a known story or shares a story's project; an empty key is personal. */
export function splitMergedPrs(
  prs: MergedPr[],
  workItems: Pick<WorkListing["items"][number], "key" | "projectKey">[],
): { workPrs: MergedPr[]; personalPrs: MergedPr[] } {
  const workProjects = new Set(workItems.map((item) => item.projectKey));
  const workKeys = new Set(workItems.map((item) => item.key));
  const isWork = (pr: MergedPr) =>
    pr.key.length > 0 && (workKeys.has(pr.key) || workProjects.has(pr.key.split("-")[0]));
  return {
    workPrs: prs.filter(isWork),
    personalPrs: prs.filter((pr) => !isWork(pr)),
  };
}

export function mergedLabel(date: string): string {
  return `MERGED TODAY${date ? ` · ${date}` : ""}`;
}

/** The personal list's row limit and its show-more toggle text (null when everything fits). */
export function personalPreview(
  count: number,
  expanded: boolean,
): { limit: number | undefined; toggleText: string | null } {
  return {
    limit: expanded ? undefined : PERSONAL_PREVIEW_COUNT,
    toggleText:
      count > PERSONAL_PREVIEW_COUNT
        ? expanded
          ? "Show top 3"
          : `Show all ${count} (+${count - PERSONAL_PREVIEW_COUNT} more)`
        : null,
  };
}

export function visiblePrs(prs: MergedPr[], limit: number | undefined): MergedPr[] {
  return limit === undefined ? prs : prs.slice(0, limit);
}

export function prKeyText(pr: MergedPr): string {
  return pr.key || `#${pr.number}`;
}

export function prRepoText(pr: MergedPr): string {
  return `${pr.repo ? `${pr.repo.split("/").pop()} ` : ""}#${pr.number}`;
}

type TemplateEntry = TemplateListing["templates"][number];
type FolderEntry = FolderListing["entries"][number];

/** The chosen template's name, else its raw path, else the built-in's name. */
export function selectedTemplateText(listing: TemplateListing, templatePath: string): string {
  const selected = listing.templates.find((template) => template.path === templatePath) ?? null;
  return selected?.name ?? (templatePath ? templatePath : "Built-in standup");
}

/** The suggested template's name ("Standup" if it left the list), or null when none is suggested. */
export function suggestedTemplateName(listing: TemplateListing): string | null {
  if (!listing.suggestedPath) {
    return null;
  }
  return listing.templates.find((template) => template.path === listing.suggestedPath)?.name ?? "Standup";
}

/** Template picker rows: the built-in first, then vault templates, each with its label suffix. */
export function templateRows(
  listing: TemplateListing,
  templatePath: string,
): (TemplateEntry & { label: string; selected: boolean })[] {
  const items: TemplateEntry[] = [{ name: "Built-in standup", path: "" }, ...listing.templates];
  return items.map((item) => {
    const selected = item.path === templatePath;
    const suggested = item.path.length > 0 && item.path === listing.suggestedPath;
    return {
      ...item,
      selected,
      label: `${item.name}${selected ? " · selected" : ""}${suggested && !selected ? " · suggested" : ""}`,
    };
  });
}

export function folderRows(listing: FolderListing | null): FolderEntry[] {
  return listing?.entries ?? [];
}

export function browserPathText(listing: FolderListing | null): string {
  return listing?.path ?? "Loading…";
}
