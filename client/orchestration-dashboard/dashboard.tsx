import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  groupPrsByKey,
  liveAgentIds,
  openIssueRefs,
  parseIssueRefs,
  pickDefaultBoard,
  sessionItems,
} from "../orchestration-dashboard-model";
import { createStyles } from "./styles";
import { JiraBoard } from "./jira-board";
import { BoardPicker } from "./pickers";
import { Pressable, ScrollView, Text, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { openExternalUrl, usePaseo, useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  getJiraBoard,
  listJiraBoards,
  listJiraPullRequests,
  moveJiraIssue,
  listOrchestrationParents,
  registerMcpScopeRpc,
  listOrchestrationSchedules,
  type JiraBoardColumn,
  type JiraBoardOption,
  type JiraIssue,
  type JiraPullRequest,
  type JiraSprint,
} from "../../shared/orchestration";
import {
  agentRunnerSettings,
  profilesFromConfigGet,
  resolveRunnerConfig,
} from "../../shared/agent-runner";
import { tabCounts, type TabId } from "../../shared/dashboard-tabs";
import { gatesOf } from "../../shared/gates";
import { pipelineSettings, startPipelineStory } from "../../shared/pipeline";
import { getBranchInitials } from "../../shared/naming";
import { dashboardSettings, jiraBoardSettings } from "../../shared/settings";
import { PR_POLL_MS } from "../../shared/timing";
import {
  type BoardItem,
  type ParentLink,
  createBoardModel,
} from "../board-model";
import { AlertsBell } from "../alerts-bell";
import { DashboardHeader, TabBar } from "../dashboard-shell";
import { InitiativePanels, StoryDrawer, useEpicBoards } from "../epic-board";
import { LoadingState } from "../loading-state";
import { Skeleton, SkeletonBar, SkeletonCards } from "../skeleton";
import { ProdPulsePanel, ProdPulseSkeleton, useProdPulse } from "../today/prod-pulse-panel";
import { pulseTabState } from "../today/prod-pulse-model";
import { StatsStrip } from "../needs-you";
import type { DrawerTab } from "../pipeline-drawer-model";
import { SkillsDrawer, StoryPipelineButton } from "../skills-drawer/drawer";
import { startJiraSession } from "../start-jira-session";
import { StandupSection } from "../today/standup/standup-section";
import { StartInput } from "../start-input";
import { useOrchestrationCatalog } from "../use-orchestration-catalog";

export function OrchestrationDashboard({ theme, layout, navigation }: PluginSurfaceProps) {
  const paseo = usePaseo();
  const { agents, workspaces, error } = useOrchestrationCatalog();
  const listSchedules = useRpc(listOrchestrationSchedules);
  const listParents = useRpc(listOrchestrationParents);
  const loadJiraBoard = useRpc(getJiraBoard);
  const loadJiraBoards = useRpc(listJiraBoards);
  const loadJiraPrs = useRpc(listJiraPullRequests);
  const moveIssue = useRpc(moveJiraIssue);
  const boardSettings = useSettings(jiraBoardSettings);
  const runner = useSettings(agentRunnerSettings);
  const pipeline = useSettings(pipelineSettings);
  const pipelineOn = pipeline.status === "ready" && pipeline.values.enabled;
  const startPipeline = useRpc(startPipelineStory);
  const registerScope = useRpc(registerMcpScopeRpc);
  const loadInitials = useRpc(getBranchInitials);
  const defaultBoardId = boardSettings.status === "ready" ? boardSettings.values.defaultBoardId : "";
  const boardFilter = boardSettings.status === "ready" ? boardSettings.values.boardFilter : null;
  const [schedules, setSchedules] = useState<
    Awaited<ReturnType<typeof listSchedules>>["schedules"]
  >([]);
  const [parentLinks, setParentLinks] = useState<ParentLink[]>([]);
  const [jiraBoards, setJiraBoards] = useState<JiraBoardOption[]>([]);
  const [selectedBoardId, setSelectedBoardId] = useState("1");
  const [boardMenuOpen, setBoardMenuOpen] = useState(false);
  const [jiraIssues, setJiraIssues] = useState<JiraIssue[]>([]);
  const [jiraColumns, setJiraColumns] = useState<JiraBoardColumn[]>([]);
  const [jiraSprint, setJiraSprint] = useState<JiraSprint | null>(null);
  const [selectedJiraColumn, setSelectedJiraColumn] = useState<string | null>(null);
  const [jiraPrs, setJiraPrs] = useState<JiraPullRequest[]>([]);
  const [jiraError, setJiraError] = useState<string | null>(null);
  // True once the first board fetch settles (either way); never reset, so polls keep the board on screen.
  const [jiraLoaded, setJiraLoaded] = useState(false);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [startingId, setStartingId] = useState<string | null>(null);
  // The initials request, so a Start before it answers waits for it. Null on error: no prefix.
  const initials = useRef<Promise<string | null>>(Promise.resolve(null));
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const { pulse, loaded: pulseLoaded, refresh: refreshPulse } = useProdPulse();
  const epic = useEpicBoards();
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>("phases");
  const [alertsOpen, setAlertsOpen] = useState(false);
  const gates = useMemo(() => gatesOf(epic.boards ?? []), [epic.boards]);
  const dashboard = useSettings(dashboardSettings);
  // Null until the user picks one; until then the stored tab shows once it has loaded.
  const [pickedTab, setPickedTab] = useState<TabId | null>(null);
  const [tabSaveError, setTabSaveError] = useState<string | null>(null);
  const tab: TabId = pickedTab ?? (dashboard.status === "ready" ? dashboard.values.tab : "initiatives");
  const agentIds = useMemo(() => liveAgentIds(agents), [agents]);

  const refreshSchedules = useCallback(async () => {
    try {
      setSchedules((await listSchedules({})).schedules);
    } catch {
      setSchedules([]);
    }
  }, [listSchedules]);

  const refreshParents = useCallback(async () => {
    if (!agentIds) {
      setParentLinks([]);
      return;
    }
    try {
      setParentLinks((await listParents({ agentIds: agentIds.split(",") })).links);
    } catch {
      setParentLinks([]);
    }
  }, [agentIds, listParents]);

  const refreshJiraBoards = useCallback(async () => {
    try {
      const result = await loadJiraBoards({});
      setJiraBoards(result.boards);
      if (result.error) {
        setJiraError(result.error);
      }
      setSelectedBoardId((current) => pickDefaultBoard(result.boards, current));
    } catch (cause) {
      setJiraBoards([]);
      setJiraError(cause instanceof Error ? cause.message : "Unable to list Jira boards");
    }
    // boardFilter is applied on the host; refetch when it changes.
  }, [loadJiraBoards, boardFilter]);

  const saveBoardFilter = useCallback(
    async (next: string) => {
      if (boardSettings.status !== "ready" || next === boardSettings.values.boardFilter) {
        return;
      }
      const saved = await boardSettings.save(
        { ...boardSettings.values, boardFilter: next },
        boardSettings.revision,
      );
      if (!saved) {
        setJiraError(boardSettings.saveError ?? "Could not save board filter.");
      }
    },
    [boardSettings],
  );

  const defaultDeveloper =
    boardSettings.status === "ready" ? boardSettings.values.developer : "";
  const groupByEpic = boardSettings.status === "ready" ? boardSettings.values.groupByEpic : false;
  const saveGroupByEpic = useCallback(
    async (next: boolean) => {
      if (boardSettings.status !== "ready") {
        return;
      }
      const saved = await boardSettings.save(
        { ...boardSettings.values, groupByEpic: next },
        boardSettings.revision,
      );
      if (!saved) {
        setJiraError(boardSettings.saveError ?? "Could not save the board grouping.");
      }
    },
    [boardSettings],
  );
  const saveDefaultDeveloper = useCallback(
    async (next: string) => {
      if (boardSettings.status !== "ready" || next === boardSettings.values.developer) {
        return;
      }
      const saved = await boardSettings.save(
        { ...boardSettings.values, developer: next },
        boardSettings.revision,
      );
      if (!saved) {
        setJiraError(boardSettings.saveError ?? "Could not save the default developer.");
      }
    },
    [boardSettings],
  );

  // The last board picked is the default; until one is picked, QuickPress (or the first board) is.
  useEffect(() => {
    if (defaultBoardId && jiraBoards.some((board) => board.id === defaultBoardId)) {
      setSelectedBoardId(defaultBoardId);
    }
  }, [defaultBoardId, jiraBoards]);

  async function chooseBoard(boardId: string) {
    setSelectedBoardId(boardId);
    setBoardMenuOpen(false);
    if (boardSettings.status !== "ready" || boardId === defaultBoardId) {
      return;
    }
    const saved = await boardSettings.save(
      { ...boardSettings.values, defaultBoardId: boardId },
      boardSettings.revision,
    );
    if (!saved) {
      setJiraError(boardSettings.saveError ?? "Could not save the default board.");
    }
  }

  async function selectTab(next: TabId) {
    setPickedTab(next);
    setTabSaveError(null);
    if (dashboard.status !== "ready" || next === dashboard.values.tab) {
      return;
    }
    const saved = await dashboard.save({ ...dashboard.values, tab: next }, dashboard.revision);
    if (!saved) {
      setTabSaveError(dashboard.saveError ?? "Could not save the selected tab.");
    }
  }

  const selectedJiraBoard = jiraBoards.find((board) => board.id === selectedBoardId) ?? null;

  const refreshJira = useCallback(async () => {
    try {
      const board = await loadJiraBoard({
        boardId: selectedBoardId,
        projectKey: selectedJiraBoard?.projectKey ?? undefined,
      });
      setJiraIssues(board.issues);
      setJiraColumns(board.columns);
      setJiraSprint(board.sprint);
      setJiraError(board.error);
    } catch (cause) {
      setJiraIssues([]);
      setJiraColumns([]);
      setJiraSprint(null);
      setJiraError(cause instanceof Error ? cause.message : "Unable to read Jira board");
    } finally {
      setJiraLoaded(true);
    }
  }, [loadJiraBoard, selectedBoardId, selectedJiraBoard?.projectKey]);

  useEffect(() => {
    void refreshSchedules();
  }, [refreshSchedules]);

  useEffect(() => {
    void refreshParents();
  }, [refreshParents]);

  useEffect(() => {
    void refreshJiraBoards();
  }, [refreshJiraBoards]);

  useEffect(() => {
    initials.current = loadInitials({}).then(
      (result) => result.initials,
      () => null,
    );
  }, [loadInitials]);

  useEffect(() => {
    void refreshJira();
    const timer = setInterval(() => {
      void refreshJira();
    }, PR_POLL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [refreshJira]);

  const board = useMemo(
    () =>
      // The phase board tracks agent sessions only; Jira issues get their own board below.
      createBoardModel(agents, workspaces, schedules, parentLinks),
    [agents, workspaces, schedules, parentLinks],
  );
  // Done work has merged; only look up PRs for issues still moving.
  const openRefs = useMemo(() => openIssueRefs(jiraIssues), [jiraIssues]);
  useEffect(() => {
    if (!openRefs) {
      setJiraPrs([]);
      return;
    }
    let cancelled = false;
    void loadJiraPrs({ issues: parseIssueRefs(openRefs) })
      .then((result) => {
        if (!cancelled) {
          setJiraPrs(result.prs);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setJiraPrs([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [loadJiraPrs, openRefs]);
  const prsByKey = useMemo(() => groupPrsByKey(jiraPrs), [jiraPrs]);

  const sessions = useMemo(() => sessionItems(board), [board]);
  const styles = useMemo(() => createStyles(theme, layout.compact), [theme, layout.compact]);

  function toggleExpanded(id: string) {
    setExpanded((current) => ({ ...current, [id]: !current[id] }));
  }

  function openItem(item: BoardItem) {
    if (item.agentId && navigation) {
      navigation.openAgent({ agentId: item.agentId });
      return;
    }
    if (item.workspaceId && navigation) {
      navigation.openWorkspace({ workspaceId: item.workspaceId });
      return;
    }
    if (item.url) {
      void openExternalUrl(item.url);
    }
  }

  function openInJira(item: BoardItem) {
    if (item.url) {
      void openExternalUrl(item.url);
    }
  }

  async function startItem(item: BoardItem) {
    if (startingId || !item.startLabel) {
      return;
    }
    setStartingId(item.id);
    setSessionError(null);
    try {
      const profileId = runner.status === "ready" ? runner.values.profileId : "";
      const { config: agentConfig } = resolveRunnerConfig(
        profilesFromConfigGet(await paseo.config.get()),
        profileId,
      );
      const started = await startJiraSession(
        paseo,
        item,
        pipelineOn ? startPipeline : undefined,
        agentConfig,
        registerScope,
        initials.current,
      );
      if (started.warnings.length > 0) {
        setSessionError(`Started, with warnings: ${started.warnings.join(" ")}`);
      }
      if (navigation) {
        navigation.openAgent({ agentId: started.agentId });
      }
    } catch (cause) {
      setSessionError(cause instanceof Error ? cause.message : "Unable to start session");
    } finally {
      setStartingId(null);
    }
  }

  const boardPicker =
    jiraBoards.length > 0 || boardFilter !== null ? (
      <BoardPicker
        boards={jiraBoards}
        selectedId={selectedBoardId}
        open={boardMenuOpen}
        filter={boardFilter ?? ""}
        theme={theme}
        styles={styles}
        onFilterChange={(next) => void saveBoardFilter(next)}
        onOpenChange={setBoardMenuOpen}
        onSelect={(boardId) => {
          void chooseBoard(boardId);
        }}
      />
    ) : null;

  const header = (
    <DashboardHeader
      theme={theme}
      compact={layout.compact}
      trailing={
        <AlertsBell
          theme={theme}
          compact={layout.compact}
          gates={gates}
          navigation={navigation}
          open={alertsOpen}
          onOpenChange={setAlertsOpen}
          onOpenGate={(gate) => {
            setAlertsOpen(false);
            void selectTab("initiatives");
            epic.reveal(gate.board, gate.storyId);
          }}
          onActed={epic.refresh}
        />
      }
    >
      <StoryPipelineButton
        theme={theme}
        pipelineOn={pipelineOn}
        open={skillsOpen}
        onPress={() => setSkillsOpen((open) => !open)}
      />
    </DashboardHeader>
  );

  let body: ReactNode;
  switch (tab) {
    case "initiatives":
      body = (
        <>
          <StartInput
            theme={theme}
            compact={layout.compact}
            navigation={navigation}
            onStarted={epic.refresh}
          />

          <StatsStrip theme={theme} compact={layout.compact} boards={epic.boards} gates={gates} />

          {error ? <Text style={styles.danger}>{error}</Text> : null}

          <InitiativePanels
            epic={epic}
            theme={theme}
            compact={layout.compact}
            navigation={navigation}
            onEditPolicy={() => {
              setDrawerTab("context");
              setSkillsOpen(true);
            }}
          />
        </>
      );
      break;
    case "today":
      body = <StandupSection theme={theme} layout={layout} />;
      break;
    case "todos":
      body = <Text style={styles.muted}>Todos are in the Today tab for now.</Text>;
      break;
    case "board":
      body = (
        <>
          {jiraError ? <Text style={styles.danger}>{jiraError}</Text> : null}
          {sessionError ? <Text style={styles.danger}>{sessionError}</Text> : null}
          {/* Lives in the Jira panel once a board loads; here so a board can still be chosen before then. */}
          {!jiraLoaded && !jiraError ? (
            <LoadingState theme={theme} compact={layout.compact}>
              <Skeleton>
                <SkeletonBar theme={theme} width="40%" height={16} />
              </Skeleton>
              <SkeletonCards theme={theme} count={3} compact={layout.compact} />
            </LoadingState>
          ) : jiraColumns.length === 0 ? (
            boardPicker
          ) : (
            <JiraBoard
              title={selectedJiraBoard?.name ?? "Jira board"}
              boardPicker={boardPicker}
              sprint={jiraSprint}
              issues={jiraIssues}
              columns={jiraColumns}
              sessions={sessions}
              prsByKey={prsByKey}
              prColors={{ foreground: theme.colors.foreground, muted: theme.colors.foregroundMuted }}
              defaultDeveloper={defaultDeveloper}
              onDeveloperChange={(next) => void saveDefaultDeveloper(next)}
              groupByEpic={groupByEpic}
              onGroupByEpicChange={(next) => void saveGroupByEpic(next)}
              compact={layout.compact}
              selectedColumn={selectedJiraColumn}
              expanded={expanded}
              startingId={startingId}
              styles={styles}
              onSelectColumn={setSelectedJiraColumn}
              onMoveIssue={(key, column) => moveIssue({ key, column })}
              onMoved={() => void refreshJira()}
              onToggle={toggleExpanded}
              onOpen={openItem}
              onOpenJira={openInJira}
              onStart={startItem}
            />
          )}
        </>
      );
      break;
    case "pulse": {
      const pulseState = pulseTabState({ pulse, loaded: pulseLoaded });
      body =
        pulseState.kind === "loading" ? (
          <LoadingState theme={theme} compact={layout.compact}>
            <ProdPulseSkeleton theme={theme} compact={layout.compact} />
          </LoadingState>
        ) : pulseState.kind === "empty" ? (
          <Text style={styles.muted}>{pulseState.text}</Text>
        ) : (
          <ProdPulsePanel
            pulse={pulseState.pulse}
            theme={theme}
            compact={layout.compact}
            onRefresh={refreshPulse}
          />
        );
      break;
    }
  }

  return (
    <View style={styles.screen}>
      {header}
      {/* Below the header (zIndex 10), so an outside press closes the alerts popover. */}
      {alertsOpen ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close alerts"
          onPress={() => setAlertsOpen(false)}
          style={styles.alertsBackdrop}
        />
      ) : null}
      <TabBar
        theme={theme}
        compact={layout.compact}
        active={tab}
        counts={tabCounts({ boards: epic.boards, sprintIssues: jiraColumns.length > 0 ? jiraIssues : null, pulse })}
        onSelect={(next) => void selectTab(next)}
      />
      {/* Keyed by tab so each body starts at the top. */}
      <ScrollView key={tab} style={styles.screen} contentContainerStyle={styles.content}>
        {tabSaveError ? <Text style={styles.danger}>{tabSaveError}</Text> : null}
        {body}
      </ScrollView>
      <StoryDrawer epic={epic} theme={theme} compact={layout.compact} navigation={navigation} />
      <SkillsDrawer
        theme={theme}
        compact={layout.compact}
        open={skillsOpen}
        tab={drawerTab}
        onTab={setDrawerTab}
        onClose={() => setSkillsOpen(false)}
      />
    </View>
  );
}
