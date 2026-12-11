import { Pressable, Text, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { FlatList, Icon, Modal } from "@getpaseo/plugin/client/react-native";
import { suggestedTemplateName, templateRows } from "../standup-model";
import type { StandupStyles } from "./styles";
import type { Standup } from "./use-standup";

export function TemplateModal({
  theme,
  styles,
  standup,
}: {
  theme: PluginSurfaceProps["theme"];
  styles: StandupStyles;
  standup: Standup;
}) {
  const { templateOpen, setTemplateOpen, templates, templatePath, chooseTemplate } = standup;
  return (
    <Modal
      title="Obsidian template"
      icon={<Icon name="FileText" size={18} color={theme.colors.foreground} />}
      open={templateOpen}
      onOpenChange={setTemplateOpen}
    >
      <Modal.Content
        scrollable={false}
        style={{ backgroundColor: theme.colors.surface1 }}
        contentContainerStyle={{ padding: 0, gap: 0 }}
      >
        <View style={styles.browser}>
          <Text style={styles.hint}>
            New notes use this template. Existing notes are left as they are, except for the
            Shipped section.
          </Text>
          {templates.suggestedPath ? (
            <Text style={styles.hint}>
              Suggested for this folder:{" "}
              {suggestedTemplateName(templates)}
            </Text>
          ) : null}
          <FlatList
            style={styles.folderList}
            data={templateRows(templates, templatePath)}
            keyExtractor={(item) => item.path || "built-in"}
            renderItem={({ item }) => {
              const selected = item.path === templatePath;
              return (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  accessibilityLabel={`Use template ${item.name}`}
                  onPress={() => {
                    void chooseTemplate(item.path);
                  }}
                  style={styles.folderRow}
                >
                  <Text style={styles.folderName}>
                    {item.label}
                  </Text>
                </Pressable>
              );
            }}
            ListEmptyComponent={<Text style={styles.hint}>No vault templates found.</Text>}
          />
        </View>
      </Modal.Content>
    </Modal>
  );
}
