import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { usePaseo, useRpc, useSettings } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/react-native";
import { getEpicBoards, type EpicBoard } from "../shared/orchestration";
import { harnessSettings } from "../shared/settings";
import { LoadingState } from "./loading-state";
import { SkeletonCards } from "./skeleton";
import {
  boardKey,
  findSelected,
  kindTone,
  pollDelay,
  SEGMENT_STYLES,
  showFold,
  toggleFold,
  type NodeKind,
  type Selection,
  type Theme,
} from "./epic-board-model";

// Every initiative's current phase (see server/harness-layout.ts) as its dependency graph: one
// card per story, arrows from a dependency to the stories that need it. Initiatives are occasional
// work; day-to-day epics come from Jira. Each graph starts open and folds to its header row.

type Navigation = PluginSurfaceProps["navigation"];
import { ActionMenu, Button, type MenuEntry } from "./epic-board/controls";
import { InitiativePanel } from "./epic-board/initiative-panel";
import { HarnessPicker } from "./epic-board/harness-picker";
import { StoryDrawerView } from "./epic-board/story-drawer";
import { createStyles, type Styles } from "./epic-board/styles";

export type EpicBoards = {
  boards: EpicBoard[] | null;
  error: string | null;
  selected: Selection | null;
  select(board: EpicBoard, story: string | null): void;
  folded: ReadonlySet<string>;
  toggleFold(board: EpicBoard): void;
  // Unfolds a panel and opens one of its stories, by keys (an alert names them without the board).
  reveal(board: string, story: string): void;
  refresh(): Promise<void>;
  // Wide layouts show the selected story inline; its drawer opens only on Details.
  details: boolean;
  showDetails(open: boolean): void;
};

// The initiative boards as data: the latest read, polled, plus which story is open and which
// panels are folded. Held by the dashboard so the header can read it and the views can come and go
// without losing selection or folds.
export function useEpicBoards(): EpicBoards {
  const paseo = usePaseo();
  const loadBoards = useRpc(getEpicBoards);
  const settings = useSettings(harnessSettings);
  const [boards, setBoards] = useState<EpicBoard[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Selection | null>(null);
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());
  const [details, setDetails] = useState(false);

  // Actions refresh on their own, so a slow older read can land after a newer one; only the
  // newest result is kept (a deleted initiative must not come back).
  const reads = useRef({ started: 0, applied: 0 });
  const refresh = useCallback(async () => {
    const id = ++reads.current.started;
    try {
      const { projects } = await paseo.projects.list();
      const result = await loadBoards({ repos: projects.map((project) => project.projectRootPath) });
      if (id < reads.current.applied) return;
      reads.current.applied = id;
      setBoards(result.boards);
      setError(null);
    } catch (cause) {
      if (id < reads.current.applied) return;
      setError(cause instanceof Error ? cause.message : "Unable to read the initiatives");
    }
  }, [paseo, loadBoards]);

  // The next poll waits for the last one, so a slow read (the first `gh` lookup per repo) can't
  // stack up requests.
  const delay = useRef(pollDelay(null));
  useEffect(() => {
    delay.current = pollDelay(boards);
  }, [boards]);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      await refresh();
      if (!stopped) timer = setTimeout(() => void tick(), delay.current);
    };
    void tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [refresh]);

  // Picking a different phase starts with nothing selected.
  const settingsKey = settings.status === "ready" ? `${settings.values.repo}\n${settings.values.epic}` : "";
  // biome-ignore lint/correctness/useExhaustiveDependencies: `settingsKey` is the trigger: picking another phase clears the selection and reloads, though the body never reads it
  useEffect(() => {
    setSelected(null);
    void refresh();
  }, [settingsKey, refresh]);

  const select = useCallback((board: EpicBoard, story: string | null) => {
    setSelected(story ? { board: boardKey(board), story } : null);
    if (!story) setDetails(false);
  }, []);
  const toggle = useCallback((board: EpicBoard) => {
    setFolded((current) => toggleFold(current, boardKey(board)));
  }, []);
  const reveal = useCallback((board: string, story: string) => {
    setFolded((current) => showFold(current, board));
    setSelected({ board, story });
  }, []);

  return { boards, error, selected, select, folded, toggleFold: toggle, reveal, refresh, details, showDetails: setDetails };
}

type ViewProps = { epic: EpicBoards; theme: Theme; compact: boolean; navigation: Navigation };

// One panel per initiative, for the dashboard's scroll view, or the picker while choosing a phase.
// `onEditPolicy` opens where the context policy is edited (the Story pipeline drawer).
export function InitiativePanels({ epic, theme, compact, navigation, onEditPolicy }: ViewProps & { onEditPolicy?(): void }) {
  const styles = useMemo(() => createStyles(theme, compact), [theme, compact]);
  const settings = useSettings(harnessSettings);
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  // Nothing shows until a repo is picked, so the dashboard stays quiet by default.
  const [repoFilter, setRepoFilter] = useState<string | null>(null);
  const [repoMenu, setRepoMenu] = useState(false);
  const { boards, error, selected, refresh } = epic;

  // Picking or creating a phase shows it on its initiative's board.
  async function pointAt(next: Partial<{ repo: string; epic: string }>) {
    if (settings.status !== "ready") return;
    const saved = await settings.save({ ...settings.values, ...next }, settings.revision);
    if (saved) setEditing(false);
    else toast.error(settings.saveError ?? "Could not save the initiative repo.");
    void refresh();
  }

  if (editing) {
    return (
      <View style={styles.panel}>
        <HarnessPicker
          styles={styles}
          theme={theme}
          active={settings.status === "ready" ? settings.values : null}
          onPicked={(next) => void pointAt(next)}
          onOpenAgent={navigation ? (agentId) => navigation.openAgent({ agentId }) : null}
          onCancel={() => {
            setEditing(false);
            void refresh();
          }}
        />
      </View>
    );
  }

  // First load only: once boards arrive, later refreshes keep them on screen; errors keep their text.
  if (boards === null && !error) {
    return (
      <LoadingState theme={theme} compact={compact}>
        <SkeletonCards theme={theme} count={2} height={compact ? 120 : 160} compact />
      </LoadingState>
    );
  }

  if (!boards?.length) {
    return (
      <View style={[styles.panel, styles.folded]}>
        <Text style={styles.foldedTitle}>Workstreams</Text>
        <Text style={[error ? styles.danger : styles.muted, styles.flex]} numberOfLines={1}>
          {error ?? "not set up"}
        </Text>
        <Button label="Initiatives" styles={styles} onPress={() => setEditing(true)} />
      </View>
    );
  }

  const repoName = (repo: string) => repo.split(/[\\/]/).pop() || repo;
  const repos = [...new Set(boards.map((board) => board.repo))];
  const chosen = repoFilter && repos.includes(repoFilter) ? repoFilter : null;
  const repoChoices: MenuEntry[] = [
    { label: "None", icon: chosen ? "Folder" : "Check", onPress: () => setRepoFilter(null) },
    ...repos.map((repo) => ({
      label: repoName(repo),
      icon: chosen === repo ? "Check" : "Folder",
      onPress: () => setRepoFilter(repo),
    })),
  ];
  const repoPicker = (
    <>
      <View style={styles.headRow}>
        <Text style={[styles.panelTitle, styles.flex]} numberOfLines={1}>
          Workstreams
        </Text>
        <Button label={`${chosen ? repoName(chosen) : "None"} ▾`} styles={styles} onPress={() => setRepoMenu(true)} />
      </View>
      <ActionMenu title="Show workstreams from" open={repoMenu} onOpenChange={setRepoMenu} items={repoChoices} theme={theme} styles={styles} />
    </>
  );

  if (!chosen) {
    return (
      <View style={[styles.panel, styles.noRepo]}>
        {repoPicker}
        <Text style={styles.muted}>Pick a repo to see its workstreams.</Text>
      </View>
    );
  }

  return (
    <View style={styles.screenFill}>
      {repoPicker}
      {error ? (
        <Text style={styles.danger} numberOfLines={2}>
          Couldn't refresh the initiatives, showing the last read: {error}
        </Text>
      ) : null}
      <Legend theme={theme} styles={styles} compact={compact} />
      {boards.filter((board) => board.repo === chosen).map((board) => {
        const key = boardKey(board);
        return (
          <InitiativePanel
            key={key}
            board={board}
            theme={theme}
            styles={styles}
            compact={compact}
            navigation={navigation}
            selected={selected?.board === key ? selected.story : null}
            folded={epic.folded.has(key)}
            onToggleFold={() => epic.toggleFold(board)}
            onSelect={(id) => epic.select(board, id)}
            onPicker={() => setEditing(true)}
            onChanged={() => void refresh()}
            onDetails={() => epic.showDetails(true)}
            onEditPolicy={onEditPolicy}
          />
        );
      })}
    </View>
  );
}

// What the node borders, step bar and $ bar mean. Compact has no arrows, so no arrow sentence.
function Legend({ theme, styles, compact }: { theme: Theme; styles: Styles; compact: boolean }) {
  const c = theme.colors;
  const swatch = (label: string, kind: NodeKind) => (
    <View key={label} style={styles.legendItem}>
      <View
        style={[
          styles.legendSwatch,
          { borderColor: kindTone(kind, theme) },
          kind === "merged" ? { backgroundColor: kindTone(kind, theme) } : null,
        ]}
      />
      <Text style={styles.hint}>{label}</Text>
    </View>
  );
  return (
    <View style={styles.legend}>
      <Text style={styles.legendTitle}>Workstreams</Text>
      {compact ? null : <Text style={styles.hint}>Arrows point from a dependency to the story that needs it</Text>}
      <View style={styles.flex} />
      {swatch("Merged", "merged")}
      {swatch("Ready", "ready")}
      {swatch("Running", "running")}
      {swatch("Needs you", "needs-you")}
      {swatch("Waiting", "waiting")}
      <View style={styles.legendItem}>
        <View style={styles.legendSegments}>
          {(["done", "now", "todo"] as const).map((seg) => (
            <View key={seg} style={[styles.legendSegment, SEGMENT_STYLES[seg](theme)]} />
          ))}
        </View>
        <Text style={styles.hint}>▸ Phases</Text>
      </View>
      <View style={styles.legendItem}>
        <Text style={[styles.hint, { color: c.statusWarning, fontWeight: "600" }]}>$</Text>
        <Text style={styles.hint}>Context used</Text>
      </View>
    </View>
  );
}

// The selected story's drawer, mounted at the screen root so it covers the whole surface. Renders
// nothing while no story is selected; on wide layouts only once the inline panel's Details asks.
export function StoryDrawer({ epic, theme, compact, navigation }: ViewProps) {
  const styles = useMemo(() => createStyles(theme, compact), [theme, compact]);
  const open = findSelected(epic.boards, epic.selected);
  if (!open?.board.state || (!compact && !epic.details)) return null;
  const { board, story } = open;
  return (
    <StoryDrawerView
      story={story}
      state={open.board.state}
      board={boardKey(board)}
      onChanged={() => void epic.refresh()}
      theme={theme}
      styles={styles}
      onClose={() => (compact ? epic.select(board, null) : epic.showDetails(false))}
      onSelect={(id) => epic.select(board, id)}
      navigation={navigation}
    />
  );
}
