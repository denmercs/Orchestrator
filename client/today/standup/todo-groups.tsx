import { Pressable, Text, View } from "react-native";
import type { StandupTodo } from "../../../shared/orchestration";
import { kindLabel, todoDateLabel, type TodoGroup } from "../standup-model";
import type { StandupStyles } from "./styles";

export function TodoGroups({
  groups,
  today,
  styles,
  onToggle,
  onRemove,
}: {
  groups: TodoGroup[];
  today: string;
  styles: StandupStyles;
  onToggle: (item: StandupTodo) => void;
  onRemove: (item: StandupTodo) => void;
}) {
  return groups.map((group) => (
    <View key={group.date}>
      <Text style={styles.todoDate}>
        {todoDateLabel(group.date, today)} · {group.items.length}
      </Text>
      {group.items.map((item) => (
        <View key={item.id} style={styles.todoRow}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ checked: item.done }}
            accessibilityLabel={`${item.done ? "Mark incomplete" : "Mark done"}: ${item.text}`}
            onPress={() => {
              onToggle(item);
            }}
            style={item.done ? styles.todoCheckDone : styles.todoCheck}
          >
            <Text style={item.done ? styles.todoCheckDoneText : styles.todoCheckText}>
              {item.done ? "✓" : ""}
            </Text>
          </Pressable>
          <View style={styles.todoBody}>
            <Text style={item.kind === "blocker" ? styles.todoKindDanger : styles.todoKind}>
              {kindLabel(item.kind)}
            </Text>
            <Text style={item.done ? styles.todoTextDone : styles.todoText}>{item.text}</Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Remove ${item.kind} ${item.text}`}
            onPress={() => {
              onRemove(item);
            }}
            style={styles.todoRemove}
          >
            <Text style={styles.todoRemoveText}>Remove</Text>
          </Pressable>
        </View>
      ))}
    </View>
  ));
}
