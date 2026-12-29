import { useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { openExternalUrl, usePaseo, useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/react-native";
import type { EpicBoardState, EpicStory } from "../../shared/orchestration";
import { gateAct } from "../../shared/gates";
import { debriefOpenRpc, debriefStartRpc } from "../../shared/orchestration";
import { SessionLog } from "../session-log";
import { SessionMap } from "../session-map";
import { labelOf, toneOf, type Theme } from "../epic-board-model";
import { Button } from "./controls";
import type { Styles } from "./styles";

type Navigation = PluginSurfaceProps["navigation"];

export function StoryDrawerView({
  story,
  state,
  board,
  onChanged,
  theme,
  styles,
  onClose,
  onSelect,
  navigation,
}: {
  story: EpicStory;
  state: EpicBoardState;
  // The board key (boardKey), for gate actions.
  board: string;
  onChanged(): void;
  theme: Theme;
  styles: Styles;
  onClose(): void;
  onSelect(id: string): void;
  navigation: Navigation;
}) {
  const tone = toneOf(story.status, theme);
  const neededBy = state.stories.filter((item) => item.dependsOn.includes(story.id));
  const prUrl = story.pr && state.repoUrl ? `${state.repoUrl}/pull/${story.pr}` : "";
  const gate = useRpc(gateAct);
  const startDebrief = useRpc(debriefStartRpc);
  const openDebriefPage = useRpc(debriefOpenRpc);
  const paseo = usePaseo();
  const toast = useToast();
  const [retrying, setRetrying] = useState(false);
  const [debriefing, setDebriefing] = useState(false);
  const debriefable = Boolean(story.workspace && story.path);
  const blocked = story.status === "blocked";

  // Retry a blocked story (see CONTEXT.md, "Gate action"), then re-read the boards.
  async function retry() {
    if (retrying) return;
    setRetrying(true);
    try {
      const result = await gate({ board, storyId: story.id, action: "retry" });
      if (!result.ok) toast.error(result.error ?? "Could not retry.");
      else toast.show(`Retrying ${story.id}.`, { variant: "success" });
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Could not retry.");
    } finally {
      setRetrying(false);
      onChanged();
    }
  }

  // The story's recorded workspace, else the folder holding its story file opened as one; null if neither works.
  async function workspaceFor(item: EpicStory): Promise<string | null> {
    if (item.workspace) return item.workspace;
    const cwd = item.path ? item.path.slice(0, Math.max(item.path.lastIndexOf("/"), 0)) : "";
    if (!cwd) return null;
    try {
      return (await paseo.workspaces.open({ cwd })).id;
    } catch {
      return null;
    }
  }

  // Opens the rendered page in Paseo's browser, in the story's workspace; elsewhere in the system browser.
  async function openDebrief() {
    if (!story.path) return;
    try {
      const result = await openDebriefPage({ path: story.path });
      if (!result.ok || !result.url) {
        toast.error(result.error ?? "Could not open the Debrief.");
        return;
      }
      const workspaceId = navigation?.openBrowser ? await workspaceFor(story) : null;
      if (navigation?.openBrowser && workspaceId) navigation.openBrowser({ url: result.url, workspaceId });
      else await openExternalUrl(result.url);
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Could not open the Debrief.");
    }
  }

  // Ask for a Debrief of this story's worktree; the page is rendered once its agent's turn ends.
  async function debrief() {
    if (debriefing || !story.path) return;
    setDebriefing(true);
    try {
      const result = await startDebrief({ path: story.path });
      if (!result.ok) toast.error(result.error ?? "Could not start the Debrief.");
      else toast.show(`Debrief started; Open debrief appears here when the page is ready.`, { variant: "success" });
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Could not start the Debrief.");
    } finally {
      setDebriefing(false);
    }
  }

  return (
    <View style={styles.overlay}>
      <Pressable accessibilityRole="button" accessibilityLabel="Close story" onPress={onClose} style={styles.backdrop} />
      <View style={styles.drawer} accessibilityViewIsModal>
        <View style={styles.drawerHead}>
          <Text style={[styles.badge, { color: tone, borderColor: tone }]}>{labelOf(story.status)}</Text>
          <Text style={styles.nodeId}>{story.id}</Text>
          <View style={styles.flex} />
          <Button label="Close" styles={styles} onPress={onClose} />
        </View>
        <ScrollView contentContainerStyle={styles.drawerBody}>
          <Text style={styles.drawerTitle}>{story.title}</Text>
          {story.status === "blocked" && story.blockedReason ? (
            <Text style={styles.reason}>{story.blockedReason}</Text>
          ) : null}
          {story.skillWarnings ? <Text style={styles.reason}>Skill warnings: {story.skillWarnings}</Text> : null}
          {story.status === "awaiting-approval" ? (
            <Text style={styles.muted}>The plan is ready. Open its session to ask questions, push back, or approve it.</Text>
          ) : null}
          {blocked || prUrl || debriefable || story.debrief || (navigation && (story.agent || story.workspace)) ? (
            <View style={styles.actions}>
              {blocked ? (
                <Button label={retrying ? "Retrying…" : "Retry"} disabled={retrying} styles={styles} onPress={() => void retry()} />
              ) : null}
              {navigation && story.agent && story.status !== "merged" ? (
                <Button label="Open session" primary styles={styles} onPress={() => navigation.openAgent({ agentId: story.agent })} />
              ) : null}
              {/* Opening the session already opens its workspace, so this only shows before a session exists. */}
              {navigation && !story.agent && story.workspace && story.status !== "merged" ? (
                <Button label="Open workspace" styles={styles} onPress={() => navigation.openWorkspace({ workspaceId: story.workspace })} />
              ) : null}
              {debriefable ? (
                <Button label={debriefing ? "Starting Debrief…" : "Debrief"} disabled={debriefing} styles={styles} onPress={() => void debrief()} />
              ) : null}
              {story.debrief && story.path ? <Button label="Open debrief" primary styles={styles} onPress={() => void openDebrief()} /> : null}
              {prUrl ? (
                <Button
                  label={`Open PR #${story.pr}${story.ci ? ` · CI ${story.ci}` : ""}`}
                  styles={styles}
                  onPress={() => void openExternalUrl(prUrl)}
                />
              ) : null}
            </View>
          ) : null}

          {story.discoveredFrom ? (
            <View style={styles.related}>
              <Text style={styles.sectionLabel}>FOUND WHILE WORKING ON</Text>
              <View style={styles.actions}>
                <Button label={story.discoveredFrom} styles={styles} onPress={() => onSelect(story.discoveredFrom)} />
              </View>
            </View>
          ) : null}
          {story.dependsOn.length ? (
            <View style={styles.related}>
              <Text style={styles.sectionLabel}>DEPENDS ON</Text>
              <View style={styles.actions}>
                {story.dependsOn.map((id) => {
                  const dep = state.stories.find((item) => item.id === id);
                  return (
                    <Button
                      key={id}
                      label={dep ? `${id} · ${labelOf(dep.status)}` : id}
                      styles={styles}
                      onPress={() => dep && onSelect(id)}
                    />
                  );
                })}
              </View>
            </View>
          ) : null}
          {neededBy.length ? (
            <View style={styles.related}>
              <Text style={styles.sectionLabel}>NEEDED BY</Text>
              <View style={styles.actions}>
                {neededBy.map((item) => (
                  <Button key={item.id} label={item.id} styles={styles} onPress={() => onSelect(item.id)} />
                ))}
              </View>
            </View>
          ) : null}

          <SessionMap storyId={story.id} initiative={state.initiativeSlug} workspace={story.workspace} theme={theme} />

          <SessionLog
            storyId={story.id}
            initiative={state.initiativeSlug}
            workspace={story.workspace}
            currentAgent={story.status === "merged" ? "" : story.agent}
            theme={theme}
            navigation={navigation}
          />
        </ScrollView>
      </View>
    </View>
  );
}
