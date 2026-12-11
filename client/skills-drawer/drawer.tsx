import { useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import { ScrollView } from "@getpaseo/plugin/client/react-native";
import { DRAWER_TABS, repoPipelineNotice, type DrawerTab } from "../pipeline-drawer-model";
import { LoadingState } from "../loading-state";
import { SkeletonRows } from "../skeleton";
import { ContextTab } from "./context-tab";
import { PhasesTab } from "./phases-tab";
import { SourcesTab } from "./sources-tab";
import { createStyles, type Theme } from "./styles";
import { usePipeline } from "./use-pipeline";

// Header trigger for the Skills drawer. The four dots stand for the belt's phases; all green for now.
export function StoryPipelineButton({
  theme,
  pipelineOn,
  open,
  onPress,
}: {
  theme: Theme;
  pipelineOn: boolean;
  open: boolean;
  onPress(): void;
}) {
  const styles = useMemo(() => createStyles(theme, false), [theme]);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      accessibilityLabel={`Story pipeline, belt ${pipelineOn ? "on" : "off"}`}
      onPress={onPress}
      style={[styles.pipeButton, open ? styles.pipeButtonOn : null]}
    >
      <View style={styles.pipeDots}>
        {[0, 1, 2, 3].map((i) => (
          <View key={i} style={styles.pipeDot} />
        ))}
      </View>
      <Text style={styles.pipeButtonText}>Story pipeline</Text>
    </Pressable>
  );
}

export function SkillsDrawer({
  theme,
  compact,
  open,
  tab,
  onTab,
  onClose,
}: {
  theme: Theme;
  compact: boolean;
  open: boolean;
  tab: DrawerTab;
  onTab(tab: DrawerTab): void;
  onClose(): void;
}) {
  const styles = useMemo(() => createStyles(theme, compact), [theme, compact]);
  const pipeline = usePipeline(open);

  if (!open) {
    return null;
  }
  const values = pipeline.values;
  const enabled = values?.enabled ?? false;

  return (
    <View style={styles.overlay}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Close skills"
        onPress={onClose}
        style={styles.backdrop}
      />
      <View style={styles.drawer} accessibilityViewIsModal>
        <View style={styles.header}>
          <Text style={styles.title}>Story pipeline</Text>
          <View style={styles.headerActions}>
            <Pressable accessibilityRole="button" disabled={pipeline.loading} onPress={() => void pipeline.reload()}>
              <Text style={styles.headerButtonText}>{pipeline.loading ? "Loading…" : "Reload"}</Text>
            </Pressable>
            <Pressable accessibilityRole="button" accessibilityLabel="Close" onPress={onClose}>
              <Text style={styles.headerButtonText}>×</Text>
            </Pressable>
          </View>
        </View>
        <Text style={styles.hint}>
          {enabled ? (
            <>
              Starting a story runs <Text style={styles.hintStrong}>Plan</Text> in a fresh agent; each phase hands off
              when it writes <Text style={styles.hintMono}>{"<phase>-done"}</Text> to{" "}
              <Text style={styles.hintMono}>.harness/state.md</Text>
            </>
          ) : (
            "Pipeline off: Start keeps the single-agent session. Changes here are still saved."
          )}
        </Text>
        {pipeline.error ? <Text style={[styles.hint, styles.danger]}>{pipeline.error}</Text> : null}
        {pipeline.repoErrors.map((entry) => (
          <Text key={entry.file} style={[styles.hint, styles.danger]} accessibilityLabel={`${entry.file} is ignored: ${entry.error}`}>
            {repoPipelineNotice(entry)}
          </Text>
        ))}
        <View style={styles.tabRow}>
          <View style={styles.segmented}>
            {DRAWER_TABS.map((t) => (
              <Pressable
                key={t.id}
                accessibilityRole="tab"
                accessibilityState={{ selected: tab === t.id }}
                onPress={() => onTab(t.id)}
                style={[styles.segment, tab === t.id ? styles.segmentActive : null]}
              >
                <Text style={tab === t.id ? styles.chipTextActive : styles.headerButtonText}>{t.label}</Text>
              </Pressable>
            ))}
          </View>
          <Pressable
            accessibilityRole="switch"
            accessibilityState={{ checked: enabled }}
            accessibilityLabel="Use the Story pipeline when starting stories"
            disabled={!values}
            onPress={() => void pipeline.save({ enabled: !enabled })}
            style={[styles.switchTrack, enabled ? styles.switchTrackOn : null]}
          >
            <View style={[styles.switchThumb, enabled ? styles.switchThumbOn : null]} />
          </Pressable>
        </View>
        <ScrollView style={styles.flex1} contentContainerStyle={styles.bodyContent}>
          {tab === "context" ? (
            <ContextTab styles={styles} />
          ) : !values ? (
            pipeline.settingsError ? (
              <Text style={[styles.muted, styles.danger]}>{pipeline.settingsError}</Text>
            ) : (
              <LoadingState theme={theme} compact={compact}>
                <SkeletonRows theme={theme} rows={5} />
              </LoadingState>
            )
          ) : tab === "phases" ? (
            <PhasesTab pipeline={pipeline} values={values} styles={styles} />
          ) : (
            <SourcesTab pipeline={pipeline} values={values} styles={styles} />
          )}
        </ScrollView>
      </View>
    </View>
  );
}
