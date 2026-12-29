import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/react-native";
import type {
  JiraBoardColumn,
  JiraIssue,
  JiraPullRequest,
  JiraSprint,
} from "../../shared/orchestration";
import { type BoardItem, type JiraColumnGroup, groupJiraColumns } from "../board-model";
import { Draggable, JiraCard, Pill } from "./jira-card";
import {
  ALL_DEVELOPERS,
  activeColumn,
  activeDeveloper as pickActiveDeveloper,
  applyMovedColumns,
  boardMeta,
  columnAtPoint,
  developerCounts,
  groupCardsByEpic,
  issuesForDeveloper,
} from "../orchestration-dashboard-model";
import { DeveloperPicker } from "./pickers";
import { PreviewList } from "./preview-list";
import type { DashboardStyles } from "./styles";

export function JiraBoard({
  title,
  boardPicker,
  sprint,
  issues,
  columns,
  sessions,
  prsByKey,
  prColors,
  defaultDeveloper,
  onDeveloperChange,
  groupByEpic,
  onGroupByEpicChange,
  compact,
  selectedColumn,
  expanded,
  startingId,
  styles,
  onSelectColumn,
  onMoveIssue,
  onMoved,
  onToggle,
  onOpen,
  onOpenJira,
  onStart,
}: {
  title: string;
  boardPicker: ReactNode;
  sprint: JiraSprint | null;
  issues: JiraIssue[];
  columns: JiraBoardColumn[];
  sessions: BoardItem[];
  prsByKey: Map<string, JiraPullRequest[]>;
  prColors: { foreground: string; muted: string };
  defaultDeveloper: string;
  onDeveloperChange: (developer: string) => void;
  groupByEpic: boolean;
  onGroupByEpicChange: (next: boolean) => void;
  compact: boolean;
  selectedColumn: string | null;
  expanded: Record<string, boolean>;
  startingId: string | null;
  styles: DashboardStyles;
  onSelectColumn: (name: string) => void;
  onMoveIssue: (key: string, column: JiraBoardColumn) => Promise<{ ok: boolean; error: string | null }>;
  onMoved: () => void;
  onToggle: (id: string) => void;
  onOpen: (item: BoardItem) => void;
  onOpenJira: (item: BoardItem) => void;
  onStart: (item: BoardItem) => void;
}) {
  const toast = useToast();
  // Columns a card was just moved to, shown right away and dropped once Jira's answer reloads.
  const [moved, setMoved] = useState<Record<string, JiraBoardColumn>>({});
  // biome-ignore lint/correctness/useExhaustiveDependencies: `issues` is the trigger: the just-moved cards are dropped once Jira reloads the issue list, though the body never reads it
  useEffect(() => {
    setMoved({});
  }, [issues]);
  const shownIssues = useMemo(() => applyMovedColumns(issues, moved), [issues, moved]);
  const columnRefs = useRef(new Map<string, View>());
  const columnRects = useRef(new Map<string, { x: number; y: number; width: number; height: number }>());
  const [drag, setDrag] = useState<{ key: string; dx: number; dy: number; over: string | null } | null>(
    null,
  );
  const [developer, setDeveloper] = useState(defaultDeveloper || ALL_DEVELOPERS);
  // Settings load after the first render; adopt the saved default once it arrives.
  useEffect(() => {
    setDeveloper(defaultDeveloper || ALL_DEVELOPERS);
  }, [defaultDeveloper]);
  const developers = useMemo(() => developerCounts(issues), [issues]);
  const activeDeveloper = pickActiveDeveloper(developers, developer);
  const visibleIssues = useMemo(
    () => issuesForDeveloper(shownIssues, activeDeveloper),
    [shownIssues, activeDeveloper],
  );
  const groups = useMemo(
    () => groupJiraColumns(visibleIssues, columns, sessions),
    [visibleIssues, columns, sessions],
  );
  // The same cards, regrouped under the epic each one rolls up to. Each card keeps its column
  // so it still shows a status.
  const epics = useMemo(
    () => (groupByEpic ? groupCardsByEpic(groups, visibleIssues) : []),
    [groupByEpic, groups, visibleIssues],
  );
  const meta = boardMeta(sprint, visibleIssues.length);
  const active = activeColumn(groups, selectedColumn);

  async function move(item: BoardItem, from: string, to: string) {
    const column = columns.find((entry) => entry.name === to);
    if (!column || from === to) {
      return;
    }
    setMoved((current) => ({ ...current, [item.key]: column }));
    const result = await onMoveIssue(item.key, column).catch((cause: unknown) => ({
      ok: false,
      error: cause instanceof Error ? cause.message : null,
    }));
    if (!result.ok) {
      setMoved(({ [item.key]: _failed, ...rest }) => rest);
      toast.error(result.error ?? `Could not move ${item.key} to ${to}.`);
      return;
    }
    toast.show(`${item.key} → ${to}`, { variant: "success" });
    onMoved();
  }

  // Drop targets are measured when a drag starts, so scrolling and resizing never go stale.
  function measureColumns() {
    columnRects.current.clear();
    for (const [name, node] of columnRefs.current) {
      node.measureInWindow((x, y, width, height) => {
        columnRects.current.set(name, { x, y, width, height });
      });
    }
  }

  function columnAt(x: number, y: number) {
    return columnAtPoint(columnRects.current, x, y);
  }

  function card(item: BoardItem, column: string) {
    return (
      <JiraCard
        key={item.id}
        item={item}
        column={column}
        columns={columns.map((entry) => entry.name)}
        prs={prsByKey.get(item.key) ?? []}
        prColors={prColors}
        styles={styles}
        starting={startingId === item.id}
        onOpen={onOpen}
        onOpenJira={onOpenJira}
        onStart={onStart}
        onMove={(to) => void move(item, column, to)}
      />
    );
  }

  function cards(group: JiraColumnGroup, draggable = false) {
    const id = `jira:${group.name}`;
    return (
      <PreviewList
        items={group.items}
        expanded={compact || Boolean(expanded[id])}
        empty="Empty"
        styles={styles}
        onToggle={() => onToggle(id)}
        renderItem={(item) =>
          draggable ? (
            <Draggable
              key={item.id}
              style={drag?.key === item.key ? [styles.dragging, { transform: [{ translateX: drag.dx }, { translateY: drag.dy }] }] : null}
              onStart={() => {
                measureColumns();
                setDrag({ key: item.key, dx: 0, dy: 0, over: group.name });
              }}
              onMove={(dx, dy, x, y) => setDrag({ key: item.key, dx, dy, over: columnAt(x, y) })}
              onEnd={(x, y) => {
                setDrag(null);
                const to = x === null || y === null ? null : columnAt(x, y);
                if (to) {
                  void move(item, group.name, to);
                }
              }}
            >
              {card(item, group.name)}
            </Draggable>
          ) : (
            card(item, group.name)
          )
        }
      />
    );
  }

  const columnRef = (name: string) => (node: View | null) => {
    if (node) {
      columnRefs.current.set(name, node);
    } else {
      columnRefs.current.delete(name);
    }
  };
  const dropStyle = (name: string) =>
    drag && drag.over === name ? styles.dropTarget : null;

  return (
    <View style={styles.panel}>
      <View style={[styles.sectionHead, styles.jiraHead]}>
        <Text style={styles.panelTitle}>{title}</Text>
        <View style={[styles.jiraHeadRight, styles.jiraHead]}>
          <Text style={styles.panelMeta}>{meta}</Text>
          <Pressable
            accessibilityRole="switch"
            accessibilityState={{ checked: groupByEpic }}
            accessibilityLabel="Group by epic"
            onPress={() => onGroupByEpicChange(!groupByEpic)}
            style={[styles.picker, styles.pickerButton, groupByEpic ? styles.laneTabSelected : null]}
          >
            <Text style={groupByEpic ? styles.laneTabSelectedText : styles.pickerButtonText}>
              By epic
            </Text>
          </Pressable>
          {boardPicker}
          {developers.length > 1 ? (
            <DeveloperPicker
              options={[[ALL_DEVELOPERS, issues.length] as const, ...developers]}
              selected={activeDeveloper}
              styles={styles}
              onSelect={(name) => {
                setDeveloper(name);
                onDeveloperChange(name === ALL_DEVELOPERS ? "" : name);
              }}
            />
          ) : null}
        </View>
      </View>
      {sprint?.goal ? <Text style={styles.sectionHint}>{sprint.goal}</Text> : null}
      {groupByEpic ? (
        <View style={styles.epicGroups}>
          {epics.map((epic) => {
            const id = `jira-epic:${epic.key ?? "none"}`;
            const total = epic.issues.length;
            const todo = total - epic.done - epic.inProgress;
            return (
              <View key={id} style={styles.familyCard}>
                <View style={styles.familySummary}>
                  {epic.key ? <Text style={styles.waitKey}>{epic.key}</Text> : null}
                  <Text style={styles.familySummaryTitle} numberOfLines={1}>
                    {epic.title}
                  </Text>
                  <Text style={styles.panelMeta}>
                    {epic.done}/{total} done{epic.inProgress ? ` · ${epic.inProgress} in progress` : ""}
                  </Text>
                  {epic.url ? (
                    <Pill label="Open in Jira" styles={styles} onPress={() => void openExternalUrl(epic.url ?? "")} />
                  ) : null}
                </View>
                <View style={styles.epicTrack}>
                  <View style={[styles.epicTrackDone, { flex: epic.done }]} />
                  <View style={[styles.epicTrackActive, { flex: epic.inProgress }]} />
                  <View style={{ flex: todo }} />
                </View>
                <PreviewList
                  items={epic.cards}
                  expanded={Boolean(expanded[id])}
                  empty="Empty"
                  styles={styles}
                  onToggle={() => onToggle(id)}
                  renderItem={({ item, column }) => card(item, column)}
                />
              </View>
            );
          })}
        </View>
      ) : compact ? (
        <View style={styles.mobileBoard}>
          <View style={styles.laneTabs}>
            {groups.map((group) => {
              const selected = group.name === active?.name;
              return (
                <Pressable
                  key={group.name}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  accessibilityLabel={`${group.name}, ${group.items.length} issues`}
                  disabled={group.items.length === 0}
                  onPress={() => onSelectColumn(group.name)}
                  style={selected ? styles.laneTabSelected : styles.laneTab}
                >
                  <Text style={selected ? styles.laneTabSelectedText : styles.laneTabText}>
                    {group.name}
                  </Text>
                  <Text style={selected ? styles.laneTabSelectedCount : styles.laneTabCount}>
                    {group.items.length}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          {active ? <View style={styles.mobileLane}>{cards(active)}</View> : null}
        </View>
      ) : (
        <View style={styles.jiraColumns}>
          {groups.map((group) =>
            group.items.length === 0 ? (
              // Empty columns stay collapsed so the populated ones get the room.
              <View
                key={group.name}
                ref={columnRef(group.name)}
                collapsable={false}
                accessibilityLabel={`${group.name}, empty`}
                style={[styles.jiraColCollapsed, dropStyle(group.name)]}
              >
                <Text style={styles.kanbanCount}>0</Text>
                <Text style={styles.jiraColCollapsedTitle}>{group.name}</Text>
              </View>
            ) : (
              <View
                key={group.name}
                ref={columnRef(group.name)}
                collapsable={false}
                style={[
                  styles.jiraCol,
                  dropStyle(group.name),
                  group.items.some((item) => item.key === drag?.key) ? styles.raised : null,
                ]}
              >
                <View style={styles.kanbanHead}>
                  <Text style={styles.kanbanTitle}>{group.name}</Text>
                  <Text style={styles.kanbanCount}>{group.items.length}</Text>
                </View>
                {cards(group, true)}
              </View>
            ),
          )}
        </View>
      )}
    </View>
  );
}
