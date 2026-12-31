import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { openExternalUrl, usePaseo, useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, useToast } from "@getpaseo/plugin/client/react-native";
import {
  deleteEpicInitiative,
  planHarnessPhaseRpc,
  openPhasePlanRpc,
  refreshPhasePlanRpc,
  type EpicBoard,
  type EpicStory,
} from "../../shared/orchestration";
import { contextSessionsRpc, type ContextStatus } from "../../shared/context";
import { needsYou } from "../../shared/gates";
import { initiativeStatus, stepBar } from "../../shared/story-steps";
import { fileInitiativeRpc } from "../../shared/factory-file";
import { stopInitiativeLoop } from "../../shared/initiative-loop";
import { LoadingState } from "../loading-state";
import { SelectedStoryPanel } from "../selected-story-panel";
import { SkeletonBar, SkeletonRows } from "../skeleton";
import {
  BADGE_TONES,
  contextAgents,
  edgesFor,
  emptyLine,
  H,
  iconOf,
  kindTone,
  mergedProgress,
  nodeContext,
  nodeKind,
  sectionAction,
  sectionLine,
  sectionNote,
  statusGroups,
  toneOf,
  type Theme,
  W,
} from "../epic-board-model";
import { ActionMenu, Button, IconButton, Segmented, type MenuEntry } from "./controls";
import { ContextBarView, StepBarView } from "./node-bars";
import type { Styles } from "./styles";

type Navigation = PluginSurfaceProps["navigation"];

// One initiative's current phase as its dependency graph (or grouped list when compact), with its
// loop and plan actions. Each panel folds to its header row with the chevron.
export function InitiativePanel({
  board,
  theme,
  styles,
  compact,
  navigation,
  selected,
  folded,
  onToggleFold,
  onSelect,
  onPicker,
  onChanged,
  onDetails,
  onEditPolicy,
}: {
  board: EpicBoard;
  theme: Theme;
  styles: Styles;
  compact: boolean;
  navigation: Navigation;
  selected: string | null;
  folded: boolean;
  onToggleFold(): void;
  onSelect(id: string | null): void;
  onPicker(): void;
  onChanged(): void;
  onDetails(): void;
  onEditPolicy?(): void;
}) {
  const removeInitiative = useRpc(deleteEpicInitiative);
  const openPlan = useRpc(openPhasePlanRpc);
  const paseo = usePaseo();
  const refreshPlan = useRpc(refreshPhasePlanRpc);
  const fileInitiative = useRpc(fileInitiativeRpc);
  const stopLoop = useRpc(stopInitiativeLoop);
  const planArchitecture = useRpc(planHarnessPhaseRpc);
  const loadContext = useRpc(contextSessionsRpc);
  const toast = useToast();
  const { repo, state, error } = board;
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [listView, setListView] = useState<"status" | "step">("status");
  const [mergedOpen, setMergedOpen] = useState(false);
  const [context, setContext] = useState<ReadonlyMap<string, ContextStatus | null>>(() => new Map());

  // The running stories' context, one batched call per board poll (each poll is a new `state`).
  // A failed read leaves the $ bars off rather than showing stale numbers. A folded section shows
  // no bars, so it asks for nothing.
  const agentKey = state && !folded ? contextAgents(state.stories).join("\n") : "";
  // biome-ignore lint/correctness/useExhaustiveDependencies: `state` is the trigger: each refreshed board state refetches the context bars, though the body reads only agentKey
  useEffect(() => {
    if (!agentKey) {
      setContext((current) => (current.size ? new Map() : current));
      return;
    }
    let cancelled = false;
    const agentIds = agentKey.split("\n");
    loadContext({ agentIds })
      .then((results) => {
        if (!cancelled) setContext(new Map(agentIds.map((id, i) => [id, results[i] ?? null])));
      })
      .catch(() => {
        if (!cancelled) setContext(new Map());
      });
    return () => {
      cancelled = true;
    };
  }, [agentKey, state, loadContext]);

  // Opens the plan in Paseo's browser (desktop app), in the repo's workspace; elsewhere in the
  // system browser. The page reloads itself as architecture.md changes.
  async function showPlan(ref: { repo: string; epic: string }) {
    try {
      const result = await openPlan(ref);
      if (!result.ok || !result.url) {
        toast.error(result.error ?? "Could not open the plan.");
        return;
      }
      const openBrowser = navigation?.openBrowser;
      if (openBrowser) {
        const workspace = await paseo.workspaces.open({ cwd: ref.repo });
        openBrowser({ url: result.url, workspaceId: workspace.id });
      } else {
        await openExternalUrl(result.url);
      }
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Could not open the plan.");
    }
  }

  // The first time a phase's plan appears while the board is open (the architecture session just
  // wrote it), open it once.
  const planShown = useRef(new Map<string, boolean>());
  const planPhase = state ? state.epic.dir : "";
  const hasPlan = Boolean(state?.plan);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `showPlan` is re-created every render and is not a trigger: the effect fires only on the false-to-true `hasPlan` transition recorded in planShown, so repo, planPhase and hasPlan are the real dependencies
  useEffect(() => {
    if (!planPhase) return;
    const before = planShown.current.get(planPhase);
    planShown.current.set(planPhase, hasPlan);
    if (before === false && hasPlan) void showPlan({ repo, epic: planPhase });
  }, [repo, planPhase, hasPlan]);

  // The phase's architecture plan: open its HTML view, or pull Jira status into it (one way).
  async function planAction(kind: "open" | "jira") {
    if (!planPhase || busy !== null) return;
    const ref = { repo, epic: planPhase };
    setBusy(`plan-${kind}:`);
    try {
      if (kind === "open") {
        await showPlan(ref);
        return;
      }
      const result = await refreshPlan(ref);
      if (!result.ok) toast.error(result.error ?? "Could not refresh from Jira.");
      else if (result.keys === 0) toast.show("No Jira keys in this plan yet.");
      else {
        const missing = result.missing.length ? ` Not found: ${result.missing.join(", ")}.` : "";
        toast.show(`Refreshed ${result.keys} keys from Jira, ${result.changed} changed.${missing}`, { variant: "success" });
      }
    } finally {
      setBusy(null);
    }
  }

  // Start files the initiative's stories for the factory manager; Stop only stops new work from starting.
  async function loopAction(kind: "start" | "stop") {
    if (!state || busy !== null) return;
    const ref = { repo, initiative: state.initiativeSlug };
    setBusy(`loop-${kind}:`);
    try {
      if (kind === "stop") {
        const result = await stopLoop(ref);
        if (!result.ok) toast.error(result.error ?? "Could not stop the loop.");
        else toast.show("Loop stopped. Running agents keep going; nothing new starts.");
        return;
      }
      const result = await fileInitiative(ref);
      if (!result.ok) {
        toast.error(result.error ?? "Could not file the stories.");
        return;
      }
      if (result.warning) toast.error(`Filed, but the manager wasn't told: ${result.warning}`);
      toast.show(result.slices.length ? `Filed ${result.slices.length} for the manager: ${result.slices.join(", ")}.` : "Nothing new to file: every story is already started or filed.", { variant: "success" });
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Could not change the loop.");
    } finally {
      setBusy(null);
      onChanged();
    }
  }

  // An empty initiative with no plan: start (or resume) its architecture session.
  async function startPlanning() {
    if (!planPhase || busy !== null) return;
    setBusy("plan-phase:");
    try {
      const result = await planArchitecture({ repo, epic: planPhase });
      if (!result.ok) {
        toast.error(result.error ?? "Could not start the architecture session.");
        return;
      }
      toast.show("Architecture session started.", { variant: "success" });
      if (result.agentId && navigation) navigation.openAgent({ agentId: result.agentId });
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Could not start the architecture session.");
    } finally {
      setBusy(null);
      onChanged();
    }
  }

  // Deleting removes the initiative's files for good (.harness is not in git); its panel goes away
  // on the next refresh.
  async function deleteInitiative() {
    if (busy || !planPhase) return;
    setBusy("delete:");
    try {
      const result = await removeInitiative({ repo, epic: planPhase });
      if (!result.ok) {
        toast.error(result.error ?? "Could not delete the initiative.");
        return;
      }
      toast.show(`Deleted ${result.deleted}`, { variant: "success" });
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Could not delete the initiative.");
    } finally {
      setBusy(null);
      onChanged();
    }
  }

  if (!state) {
    return (
      <View style={styles.panel}>
        <View style={styles.head}>
          <Text style={[styles.panelTitle, styles.flex]}>{board.initiative}</Text>
          <Button label="Initiatives" styles={styles} onPress={onPicker} />
        </View>
        {error ? (
          <Text style={styles.danger}>{error}</Text>
        ) : (
          <LoadingState theme={theme} compact={compact}>
            <SkeletonBar theme={theme} width="40%" height={16} />
            <SkeletonRows theme={theme} rows={4} />
          </LoadingState>
        )}
      </View>
    );
  }

  const stories = state.stories;
  const progress = mergedProgress(stories);
  const left = progress.total - progress.merged;
  const graph = edgesFor(stories, selected, theme);
  const initiative = state.initiative || "Initiative";
  const selectedStory = stories.find((item) => item.id === selected) ?? null;
  const badge = initiativeStatus(state);
  const badgeTone = BADGE_TONES[badge](theme);
  const note = sectionNote(state);
  const empty = stories.length === 0;

  const card = (item: EpicStory, at: { x: number; y: number } | undefined) => {
    const kind = nodeKind(item);
    const tone = kindTone(kind, theme);
    const bar = stepBar(item, item.track, stories);
    const ctx = item.agent ? nodeContext(context.get(item.agent) ?? null) : null;
    const isSelected = item.id === selected;
    return (
      <Pressable
        key={item.id}
        accessibilityRole="button"
        accessibilityState={{ selected: isSelected }}
        accessibilityLabel={`${item.id}, ${item.title}, ${item.shape}, ${bar.sub}${ctx ? `, context ${ctx.label}` : ""}`}
        onPress={() => onSelect(isSelected ? null : item.id)}
        style={[
          styles.node,
          { borderColor: tone },
          at ? { position: "absolute", left: at.x, top: at.y, width: W, height: H } : null,
          isSelected ? styles.nodeSelected : null,
        ]}
      >
        {kind === "merged" ? <View pointerEvents="none" style={[styles.nodeTint, { backgroundColor: tone }]} /> : null}
        <View style={styles.nodeTop}>
          <Text style={[styles.nodeId, styles.cardId, kind === "needs-you" ? { color: tone } : null]}>{item.id}</Text>
          <Text style={[styles.nodeSub, styles.shrink, { color: kind === "needs-you" ? tone : theme.colors.foregroundMuted }]} numberOfLines={1}>
            · {item.shape} · {bar.sub}
          </Text>
        </View>
        <Text style={[styles.nodeTitle, styles.cardTitle, kind === "waiting" ? styles.mutedTitle : null]} numberOfLines={1}>
          {item.title}
        </Text>
        <StepBarView story={item} stories={stories} theme={theme} styles={styles} />
        {ctx ? <ContextBarView context={ctx} theme={theme} styles={styles} /> : null}
      </Pressable>
    );
  };

  const planning = Boolean(state.plan && state.plan.status !== "agreed");
  const canStart = state.loop === "off" && left > 0;
  // One obvious next step; everything else lives in the ⋯ menu.
  const action = sectionAction(state, busy);
  const primary =
    action?.kind === "stop"
      ? { label: action.label, primary: false, onPress: () => void loopAction("stop") }
      : action?.kind === "start"
        ? { label: action.label, primary: true, onPress: () => void loopAction("start") }
        : action?.kind === "plan"
          ? { label: action.label, primary: true, plan: true, onPress: () => void planAction("open") }
          : action?.kind === "start-planning"
            ? { label: action.label, primary: true, onPress: () => void startPlanning() }
            : null;
  const menu: MenuEntry[] = [
    ...(canStart && planning ? [{ label: "Start before planning is done", icon: "Play", onPress: () => void loopAction("start") }] : []),
    ...(state.plan && !(primary && "plan" in primary) ? [{ label: "View plan", icon: "FileText", onPress: () => void planAction("open") }] : []),
    ...(state.plan?.jira ? [{ label: "Refresh from Jira", icon: "RefreshCw", onPress: () => void planAction("jira") }] : []),
    { label: "Initiatives and phases", icon: "FolderOpen", onPress: onPicker },
    "separator",
    { label: "Delete initiative", icon: "Trash2", danger: true, onPress: () => setConfirmDelete(true) },
  ];
  // An open empty section carries its button in the dashed box instead of the header.
  const headerAction = primary && !(empty && !folded) ? primary : null;

  const row = (item: EpicStory, index: number) => {
    const tone = toneOf(item.status, theme);
    const bar = stepBar(item, item.track, stories);
    return (
      <Pressable
        key={item.id}
        accessibilityRole="button"
        accessibilityLabel={`${item.id}, ${item.title}, ${bar.sub}`}
        onPress={() => onSelect(item.id)}
        style={[styles.listRow, index > 0 ? styles.listRowDivider : null, item.status === "todo" && !item.ready ? styles.nodeWaiting : null]}
      >
        <Icon name={iconOf(item)} size={16} color={tone} />
        <View style={styles.listRowText}>
          <View style={styles.listRowTop}>
            <Text style={styles.nodeId}>{item.id}</Text>
            <Text style={[styles.nodeTitle, styles.shrink]} numberOfLines={1}>
              {item.title}
            </Text>
          </View>
          <Text style={[styles.hint, needsYou(item) ? { color: tone } : null]} numberOfLines={1}>
            {bar.sub}
          </Text>
          <StepBarView story={item} stories={stories} theme={theme} styles={styles} />
        </View>
        <Icon name="ChevronRight" size={16} color={theme.colors.foregroundMuted} />
      </Pressable>
    );
  };

  const list =
    listView === "status" ? (
      <View style={styles.steps}>
        {statusGroups(stories).map((group) => {
          const folded = group.key === "merged" && !mergedOpen;
          const label = `${group.label.toUpperCase()} · ${group.stories.length}`;
          return (
            <View key={group.key} style={styles.step}>
              {group.key === "merged" ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: !folded }}
                  onPress={() => setMergedOpen(!mergedOpen)}
                  style={styles.groupToggle}
                >
                  <Icon name={folded ? "ChevronRight" : "ChevronDown"} size={14} color={theme.colors.foregroundMuted} />
                  <Text style={styles.stepLabel}>{label}</Text>
                </Pressable>
              ) : (
                <Text style={styles.stepLabel}>{label}</Text>
              )}
              {folded ? null : <View style={styles.listGroup}>{group.stories.map(row)}</View>}
            </View>
          );
        })}
      </View>
    ) : (
      <View style={styles.steps}>
        {graph.cols.map((col, ci) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the column index is the dependency depth (STEP n), which is the column identity
          <View key={ci} style={styles.step}>
            <Text style={styles.stepLabel}>{ci === 0 ? "STEP 1 · NO DEPENDENCIES" : `STEP ${ci + 1} · AFTER STEP ${ci}`}</Text>
            <View style={styles.listGroup}>{col.map(row)}</View>
          </View>
        ))}
      </View>
    );

  return (
    <View style={styles.screenFill}>
      <View style={[styles.panel, styles.section]}>
        <View style={styles.sectionHead}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: !folded }}
            accessibilityLabel={`${initiative}, ${badge}, ${folded ? "show" : "hide"} stories`}
            onPress={onToggleFold}
            style={styles.sectionToggle}
          >
            <Icon name={folded ? "ChevronRight" : "ChevronDown"} size={16} color={theme.colors.foregroundMuted} />
            <View style={styles.headText}>
              <View style={styles.titleRow}>
                <Text style={[styles.panelTitle, styles.shrink]} numberOfLines={1}>
                  {initiative}
                </Text>
                <Text style={[styles.chip, { color: badgeTone, borderColor: badgeTone }]}>{badge}</Text>
              </View>
              <Text style={styles.muted} numberOfLines={1}>
                {sectionLine(state)}
              </Text>
            </View>
          </Pressable>
          <View style={styles.progress}>
            <Text style={styles.progressText}>
              {progress.merged}/{progress.total} merged
            </Text>
            <View style={styles.track}>
              <View style={[styles.trackFill, { width: `${progress.pct}%`, backgroundColor: theme.colors.statusSuccess }]} />
            </View>
          </View>
          {headerAction ? (
            <Button
              label={headerAction.label}
              primary={headerAction.primary}
              disabled={busy !== null}
              styles={styles}
              onPress={headerAction.onPress}
            />
          ) : null}
          <IconButton icon="MoreHorizontal" label="More actions" theme={theme} styles={styles} onPress={() => setMenuOpen(true)} />
        </View>

        {folded ? null : (
          <View style={styles.sectionBody}>
            {error ? <Text style={styles.danger}>{error}</Text> : null}
            {note ? (
              <View style={styles.noteRow}>
                <View style={[styles.noteDot, { backgroundColor: theme.colors.statusWarning }]} />
                <Text style={[styles.noteText, { color: theme.colors.statusWarning }]}>{note}</Text>
              </View>
            ) : null}
            {state.plan?.warnings.length ? (
              <Text style={styles.hint} numberOfLines={2}>
                Plan gaps: {state.plan.warnings.join(" · ")}
              </Text>
            ) : null}

            {empty ? (
              <View style={styles.emptyBox}>
                <Text style={[styles.muted, styles.shrink]}>{emptyLine(state)}</Text>
                {primary ? (
                  <Button label={primary.label} primary={primary.primary} disabled={busy !== null} styles={styles} onPress={primary.onPress} />
                ) : null}
              </View>
            ) : compact ? (
              <>
                <Segmented<"status" | "step">
                  value={listView}
                  options={[
                    ["status", "By status"],
                    ["step", "By step"],
                  ]}
                  styles={styles}
                  onChange={setListView}
                />
                {list}
              </>
            ) : (
              <>
                <ScrollView horizontal showsHorizontalScrollIndicator contentContainerStyle={styles.graphScroll}>
                  <View style={{ width: graph.width, height: graph.height }}>
                    {graph.segments.map((s, i) => (
                      <View
                        // biome-ignore lint/suspicious/noArrayIndexKey: segments are derived geometry with no id, recomputed from the graph on each render and never reordered in place
                        key={`s${i}`}
                        pointerEvents="none"
                        style={{
                          position: "absolute",
                          left: s.x,
                          top: s.y,
                          width: s.w,
                          height: s.h,
                          backgroundColor: s.color,
                          opacity: s.hot || s.failed ? 1 : 0.75,
                        }}
                      />
                    ))}
                    {graph.arrows.map((a, i) => (
                      <View
                        // biome-ignore lint/suspicious/noArrayIndexKey: arrows are derived geometry with no id, recomputed from the graph on each render and never reordered in place
                        key={`a${i}`}
                        pointerEvents="none"
                        style={[styles.arrowHead, { left: a.x, top: a.y - 5, borderLeftColor: a.color }]}
                      />
                    ))}
                    {stories.map((item) => card(item, graph.pos.get(item.id)))}
                  </View>
                </ScrollView>
                {selectedStory ? (
                  <SelectedStoryPanel
                    repo={repo}
                    state={state}
                    story={selectedStory}
                    theme={theme}
                    compact={compact}
                    navigation={navigation}
                    onDetails={onDetails}
                    onEditPolicy={onEditPolicy}
                    onChanged={onChanged}
                  />
                ) : null}
              </>
            )}
          </View>
        )}
      </View>
      <ActionMenu title={initiative} open={menuOpen} onOpenChange={setMenuOpen} items={menu} theme={theme} styles={styles} />
      <Modal
        title="Delete initiative?"
        icon={<Icon name="Trash2" size={18} color={theme.colors.statusDanger} />}
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
      >
        <Modal.Content>
          <Text style={styles.bannerText}>
            This deletes {initiative} and every phase and story in it from .harness. .harness is not in git, so it can't be undone.
          </Text>
          <View style={styles.modalActions}>
            <Button label="Cancel" styles={styles} onPress={() => setConfirmDelete(false)} />
            <Button
              label={busy === "delete:" ? "Deleting…" : "Delete initiative"}
              danger
              disabled={busy !== null}
              styles={styles}
              onPress={() => {
                setConfirmDelete(false);
                void deleteInitiative();
              }}
            />
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}
