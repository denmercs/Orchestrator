import { Pressable, Text, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/react-native";
import { SkeletonRows } from "../../skeleton";
import { kindLabel, todoPlaceholder } from "../standup-model";
import type { StandupStyles } from "./styles";
import { TodoGroups } from "./todo-groups";
import type { Standup } from "./use-standup";

export function TodoPane({
  theme,
  styles,
  standup,
}: {
  theme: PluginSurfaceProps["theme"];
  styles: StandupStyles;
  standup: Standup;
}) {
  const {
    folderPath,
    todoKind,
    setTodoKind,
    todoDraft,
    setTodoDraft,
    todoBusy,
    todosSettled,
    openGroups,
    today,
    completedCount,
    setCompletedOpen,
    addTodo,
    toggleTodo,
    removeTodo,
  } = standup;
  return (
    <View style={styles.todoPane}>
      <Text style={styles.todoTitle}>Todo notes</Text>
      <Text style={styles.hint}>
        {folderPath
          ? "New items go into today’s note. Open items from earlier notes stay listed."
          : "Select a folder to write todos into the daily note."}
      </Text>
      <View style={styles.todoSplit}>
        <View style={styles.todoComposer}>
          <View style={styles.kindRow}>
            {(["todo", "blocker", "note"] as const).map((kind) => {
              const selected = todoKind === kind;
              return (
                <Pressable
                  key={kind}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  accessibilityLabel={`Add as ${kind}`}
                  onPress={() => {
                    setTodoKind(kind);
                  }}
                  style={selected ? styles.kindSelected : styles.kindButton}
                >
                  <Text style={selected ? styles.kindSelectedText : styles.kindText}>
                    {kindLabel(kind)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <TextInput
            accessibilityLabel="Todo note text"
            placeholder={todoPlaceholder(todoKind)}
            placeholderTextColor={theme.colors.foregroundMuted}
            value={todoDraft}
            onChangeText={setTodoDraft}
            multiline
            textAlignVertical="top"
            blurOnSubmit={false}
            style={styles.todoInput}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Add ${todoKind} to today’s note`}
            disabled={!folderPath || todoBusy || todoDraft.trim().length === 0}
            onPress={() => {
              void addTodo();
            }}
            style={styles.primaryButton}
          >
            <Text style={styles.primaryButtonText}>
              {todoBusy ? "Saving…" : `Add ${todoKind}`}
            </Text>
          </Pressable>
        </View>
        <ScrollView style={styles.todoList} contentContainerStyle={styles.todoListContent}>
          {!todosSettled ? (
            <SkeletonRows theme={theme} rows={3} />
          ) : openGroups.length === 0 ? (
            <Text style={styles.hint}>No open todo notes in any daily file.</Text>
          ) : (
            <TodoGroups
              groups={openGroups}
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
          {completedCount > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Show ${completedCount} completed todo notes`}
              onPress={() => {
                setCompletedOpen(true);
              }}
              style={styles.completedRow}
            >
              <Text style={styles.completedText}>Completed · {completedCount}</Text>
              <Icon name="ChevronRight" size={14} color={theme.colors.foregroundMuted} />
            </Pressable>
          ) : null}
        </ScrollView>
      </View>
    </View>
  );
}
