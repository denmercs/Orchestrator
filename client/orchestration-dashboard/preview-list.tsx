import type { ReactNode } from "react";
import { Pressable, Text } from "react-native";
import { previewSlice } from "../orchestration-dashboard-model";
import type { DashboardStyles } from "./styles";

export function PreviewList<T>({
  items,
  expanded,
  empty,
  styles,
  onToggle,
  renderItem,
}: {
  items: T[];
  expanded: boolean;
  empty: string;
  styles: DashboardStyles;
  onToggle: () => void;
  renderItem: (item: T) => ReactNode;
}) {
  if (items.length === 0) {
    return <Text style={styles.muted}>{empty}</Text>;
  }
  const { visible, hidden, label } = previewSlice(items, expanded);
  return (
    <>
      {visible.map(renderItem)}
      {hidden > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          accessibilityLabel={expanded ? "Collapse list" : `Show ${hidden} more items`}
          onPress={onToggle}
        >
          <Text style={styles.moreToggle}>{label}</Text>
        </Pressable>
      ) : null}
    </>
  );
}
