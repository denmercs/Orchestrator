import { useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { selectedTemplateText } from "../standup-model";
import { CompletedModal } from "./completed-modal";
import { FolderModal } from "./folder-modal";
import { PrsPane } from "./prs-pane";
import { createStyles } from "./styles";
import { TemplateModal } from "./template-modal";
import { TodoPane } from "./todo-pane";
import { useStandup } from "./use-standup";

export function StandupSection({
  theme,
  layout,
}: Pick<PluginSurfaceProps, "theme" | "layout">) {
  const standup = useStandup();
  const {
    folderPath,
    templatePath,
    vaultPath,
    detectedLabel,
    templates,
    notePath,
    refreshTemplates,
    openBrowser,
    updateExistingFolder,
    setTemplateOpen,
  } = standup;
  const styles = useMemo(() => createStyles(theme, layout.compact), [theme, layout.compact]);

  return (
    <View style={styles.section}>
      <View style={styles.head}>
        <Text style={styles.title}>Standup</Text>
        <View style={styles.actions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Select standup folder"
            onPress={() => {
              void openBrowser();
            }}
            style={styles.primaryButton}
          >
            <Text style={styles.primaryButtonText}>Select</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Choose an Obsidian template"
            onPress={() => {
              setTemplateOpen(true);
              void refreshTemplates(folderPath || vaultPath);
            }}
            style={styles.secondaryButton}
          >
            <Text style={styles.secondaryButtonText}>Template</Text>
          </Pressable>
          {folderPath ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Update today’s standup note"
              onPress={() => {
                void updateExistingFolder();
              }}
              style={styles.secondaryButton}
            >
              <Text style={styles.secondaryButtonText}>Update note</Text>
            </Pressable>
          ) : null}
        </View>
      </View>
      <View style={styles.body}>
        <View style={styles.main}>
          <Text style={styles.hint}>
            {detectedLabel
              ? `Select opens in the “${detectedLabel}” vault so you can pick a folder.`
              : "Choose a folder. Today’s note is created or updated there."}
          </Text>
          <Text style={styles.path} numberOfLines={2}>
            {folderPath || "No folder selected yet."}
          </Text>
          <Text style={styles.note} numberOfLines={1}>
            Template: {selectedTemplateText(templates, templatePath)}
          </Text>
          {notePath ? (
            <Text style={styles.note} numberOfLines={2}>
              {notePath}
            </Text>
          ) : null}

          <PrsPane theme={theme} compact={layout.compact} styles={styles} standup={standup} />
        </View>

        <TodoPane theme={theme} styles={styles} standup={standup} />
      </View>

      <FolderModal theme={theme} styles={styles} standup={standup} />

      <CompletedModal theme={theme} styles={styles} standup={standup} />

      <TemplateModal theme={theme} styles={styles} standup={standup} />
    </View>
  );
}
