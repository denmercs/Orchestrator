import { Text } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/react-native";
import { TodoGroups } from "./todo-groups";
import type { StandupStyles } from "./styles";
import type { Standup } from "./use-standup";

export function CompletedModal({
  theme,
  styles,
  standup,
}: {
  theme: PluginSurfaceProps["theme"];
  styles: StandupStyles;
  standup: Standup;
}) {
  const { completedOpen, setCompletedOpen, completedCount, completedGroups, today, toggleTodo, removeTodo } = standup;
  return (
    <Modal
      title={`Completed · ${completedCount}`}
      icon={<Icon name="CheckCircle" size={18} color={theme.colors.foreground} />}
      open={completedOpen}
      onOpenChange={setCompletedOpen}
    >
      <Modal.Content
        scrollable={false}
        style={{ backgroundColor: theme.colors.surface1 }}
        contentContainerStyle={{ padding: 0, gap: 0 }}
      >
        <ScrollView style={styles.folderList} contentContainerStyle={styles.completedModalContent}>
          {completedGroups.length === 0 ? (
            <Text style={styles.hint}>Nothing completed yet.</Text>
          ) : (
            <TodoGroups
              groups={completedGroups}
              today={today}
              styles={styles}
              onToggle={(item) => {
                void toggleTodo(item);
              }}
              onRemove={(item) => {
                void removeTodo(item);
              }}
            />
          )}
        </ScrollView>
      </Modal.Content>
    </Modal>
  );
}
