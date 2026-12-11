import { Pressable, Text, View } from "react-native";
import { openExternalUrl } from "@getpaseo/plugin/client";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { LoadingState } from "../../loading-state";
import { Skeleton, SkeletonBar, SkeletonRows } from "../../skeleton";
import { mergedLabel } from "../standup-model";
import { MergedList } from "./merged-list";
import type { StandupStyles } from "./styles";
import type { Standup } from "./use-standup";

export function PrsPane({
  theme,
  compact,
  styles,
  standup,
}: {
  theme: PluginSurfaceProps["theme"];
  compact: boolean;
  styles: StandupStyles;
  standup: Standup;
}) {
  const { prsSettled, work, merged, workPrs, personalPrs, preview, personalExpanded, setPersonalExpanded } =
    standup;
  return (
    <>
      {!prsSettled ? (
        <LoadingState theme={theme} compact={compact}>
          {(["40%", "35%"] as const).map((width) => (
            <View key={width} style={styles.group}>
              <Skeleton>
                <SkeletonBar theme={theme} width={width} height={16} />
              </Skeleton>
              <SkeletonRows theme={theme} rows={3} />
            </View>
          ))}
        </LoadingState>
      ) : (
        <>
          <View style={styles.group}>
            <Text style={styles.groupTitle}>Work · DCE</Text>
            <Text style={styles.label}>STORIES · {work.items.length}</Text>
            {work.error ? <Text style={styles.danger}>{work.error}</Text> : null}
            {work.items.length === 0 && !work.error ? (
              <Text style={styles.hint}>No DCE stories assigned to you.</Text>
            ) : (
              work.items.map((item) => (
                <Pressable
                  key={item.key}
                  accessibilityRole="button"
                  accessibilityLabel={`Open ${item.key} ${item.summary}`}
                  onPress={() => {
                    void openExternalUrl(item.url);
                  }}
                  style={styles.prRow}
                >
                  <Text style={styles.prKey}>{item.key}</Text>
                  <Text style={styles.prTitle} numberOfLines={2}>
                    {item.summary}
                  </Text>
                  <Text style={item.statusCategory === "done" ? styles.note : styles.workStatus}>
                    {item.status}
                  </Text>
                </Pressable>
              ))
            )}
            <MergedList
              label={mergedLabel(merged.date)}
              prs={workPrs}
              error={merged.error}
              empty="No DCE pull requests merged today."
              styles={styles}
            />
          </View>

          <View style={styles.groupDivider} />

          <View style={styles.group}>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: personalExpanded }}
              accessibilityLabel={`${personalExpanded ? "Collapse" : "Expand"} personal projects`}
              onPress={() => {
                setPersonalExpanded((value) => !value);
              }}
              style={styles.groupToggle}
            >
              <Text style={styles.groupTitle}>
                {personalExpanded ? "▾" : "▸"} Personal projects
              </Text>
            </Pressable>
            <MergedList
              label={mergedLabel(merged.date)}
              prs={personalPrs}
              limit={preview.limit}
              error={merged.error}
              empty="No personal pull requests merged today."
              styles={styles}
            />
            {preview.toggleText !== null ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  personalExpanded ? "Show fewer personal pull requests" : "Show all personal pull requests"
                }
                onPress={() => {
                  setPersonalExpanded((value) => !value);
                }}
              >
                <Text style={styles.note}>
                  {preview.toggleText}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </>
      )}
    </>
  );
}
