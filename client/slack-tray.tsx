// Slack tray: the "Needs your reply" and Recent lists that opens above the Sulti text box.
import { useMemo, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { openExternalUrl } from "@getpaseo/plugin/client";
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { type SlackItem, itemKey } from "../shared/slack-drawer";
import { type Chip, CHIPS, ago, avatarColor, filterItems, initials, repliesLabel, rowText, splitSections, whereLine } from "./slack-drawer-model";
import type { SlackTrayState } from "./use-slack-tray";

type Theme = PluginWorkspacePanelProps["theme"];

const CHIP_LABEL: Record<Chip, string> = { all: "All", dm: "DMs", threads: "Threads", mentions: "Mentions" };

function createStyles(theme: Theme) {
  const c = theme.colors;
  return {
    root: { flex: 1, borderWidth: 1, borderColor: c.border, borderRadius: 8, backgroundColor: c.surface0, padding: 8 },
    header: { flexDirection: "row" as const, alignItems: "center" as const, justifyContent: "space-between" as const },
    title: { color: c.foreground, fontSize: 14, fontWeight: "600" as const },
    status: { color: c.foregroundMuted, fontSize: 11, marginTop: 2, marginBottom: 6 },
    error: { color: c.statusDanger },
    button: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 6, backgroundColor: c.surface2 },
    buttonText: { color: c.foreground, fontSize: 12 },
    search: { color: c.foreground, backgroundColor: c.surface1, borderWidth: 1, borderColor: c.border, borderRadius: 8, paddingHorizontal: 8, paddingVertical: 4, fontSize: 13 },
    chips: { flexDirection: "row" as const, marginVertical: 6 },
    chip: { paddingHorizontal: 10, paddingVertical: 3, borderRadius: 999, borderWidth: 1, borderColor: c.border, marginRight: 6 },
    chipOn: { backgroundColor: c.surface2 },
    chipText: { color: c.foreground, fontSize: 12 },
    group: { color: c.foregroundMuted, fontSize: 11, fontWeight: "600" as const, marginBottom: 6, textTransform: "uppercase" as const },
    row: { flexDirection: "row" as const, padding: 8, borderRadius: 8, backgroundColor: c.surface1, marginBottom: 6, borderWidth: 1, borderColor: c.border },
    rowMuted: { backgroundColor: c.surface0 },
    summaryMuted: { color: c.foregroundMuted },
    rowUnread: { borderColor: c.foreground },
    avatar: { width: 28, height: 28, borderRadius: 14, alignItems: "center" as const, justifyContent: "center" as const, marginRight: 8 },
    avatarText: { color: "#FFFFFF", fontSize: 11, fontWeight: "600" as const },
    rowBody: { flex: 1 },
    rowTop: { flexDirection: "row" as const, justifyContent: "space-between" as const },
    from: { color: c.foreground, fontSize: 13, fontWeight: "600" as const, flexShrink: 1 },
    time: { color: c.foregroundMuted, fontSize: 12, marginLeft: 8 },
    where: { color: c.foregroundMuted, fontSize: 12, marginTop: 2 },
    summary: { color: c.foreground, fontSize: 13, marginTop: 4 },
    actions: { flexDirection: "row" as const, alignItems: "center" as const, marginTop: 6 },
    ask: { paddingHorizontal: 10, paddingVertical: 3, borderRadius: 6, backgroundColor: c.surface2 },
    dismiss: { paddingLeft: 10, justifyContent: "flex-start" as const },
    dismissText: { color: c.foregroundMuted, fontSize: 16 },
    empty: { color: c.foregroundMuted, fontSize: 13, marginTop: 16, textAlign: "center" as const },
  };
}

export interface SlackTrayProps {
  theme: Theme;
  tray: SlackTrayState;
  onAskSulti: (item: SlackItem) => void;
}

export function SlackTray({ theme, tray, onAskSulti }: SlackTrayProps) {
  const styles = useMemo(() => createStyles(theme), [theme]);
  const [chip, setChip] = useState<Chip>("all");
  const [query, setQuery] = useState("");
  const rows = filterItems(tray.items, chip, query);
  const sections = splitSections(rows);

  const renderRow = (item: SlackItem, muted: boolean) => {
          const key = itemKey(item);
          const unread = !muted && !tray.seenBefore.has(key);
          const where = whereLine(item);
          const replies = repliesLabel(item);
          return (
            <View key={key} style={[styles.row, unread ? styles.rowUnread : null, muted ? styles.rowMuted : null]}>
              <View style={[styles.avatar, { backgroundColor: avatarColor(item.from) }]}>
                <Text style={styles.avatarText}>{initials(item.from)}</Text>
              </View>
              <View style={styles.rowBody}>
                <Pressable
                  accessibilityRole="link"
                  accessibilityLabel={`Open in Slack: ${item.from}, ${where}. ${rowText(item)}`}
                  disabled={!item.permalink}
                  onPress={() => {
                    if (item.permalink) void openExternalUrl(item.permalink);
                  }}
                >
                  <View style={styles.rowTop}>
                    <Text style={styles.from} numberOfLines={1}>
                      {item.from}
                    </Text>
                    <Text style={styles.time}>{ago(item.ts)}</Text>
                  </View>
                  <Text style={styles.where} numberOfLines={1}>
                    {where}
                  </Text>
                  <Text style={[styles.summary, muted ? styles.summaryMuted : null]} numberOfLines={2}>
                    {rowText(item)}
                  </Text>
                  {replies ? <Text style={styles.where}>{replies}</Text> : null}
                </Pressable>
                <View style={styles.actions}>
                  <Pressable style={styles.ask} accessibilityRole="button" accessibilityLabel={`Ask Sulti about ${item.from}`} onPress={() => onAskSulti(item)}>
                    <Text style={styles.buttonText}>Ask Sulti</Text>
                  </Pressable>
                </View>
              </View>
              <Pressable style={styles.dismiss} accessibilityRole="button" accessibilityLabel="Dismiss from tray" onPress={() => void tray.dismiss(key)}>
                <Text style={styles.dismissText}>×</Text>
              </Pressable>
            </View>
          );
  };

  return (
    <View style={styles.root}>
      <View style={styles.header}>
        <Text style={styles.title}>Slack</Text>
        <Pressable style={styles.button} accessibilityRole="button" accessibilityLabel="Check Slack now" disabled={tray.refreshing} onPress={() => void tray.refresh()}>
          <Text style={styles.buttonText}>{tray.refreshing ? "Checking…" : "Refresh"}</Text>
        </Pressable>
      </View>
      <Text style={[styles.status, tray.statusIsError ? styles.error : null]}>{tray.status}</Text>
      <TextInput
        style={styles.search}
        value={query}
        onChangeText={setQuery}
        placeholder="Search Slack"
        placeholderTextColor={theme.colors.foregroundMuted}
        accessibilityLabel="Search Slack items"
      />
      <View style={styles.chips}>
        {CHIPS.map((value) => (
          <Pressable key={value} style={[styles.chip, value === chip ? styles.chipOn : null]} accessibilityRole="button" accessibilityState={{ selected: value === chip }} onPress={() => setChip(value)}>
            <Text style={styles.chipText}>{CHIP_LABEL[value]}</Text>
          </Pressable>
        ))}
      </View>
      <ScrollView>
        {rows.length === 0 ? (
          <Text style={styles.empty}>Nothing here right now. You're all caught up.</Text>
        ) : (
          <>
            {sections.needsReply.length > 0 ? (
              <>
                <Text style={styles.group}>Needs your reply · {sections.needsReply.length}</Text>
                {sections.needsReply.map((item) => renderRow(item, false))}
              </>
            ) : null}
            {sections.recent.length > 0 ? (
              <>
                <Text style={styles.group}>Recent · {sections.recent.length}</Text>
                {sections.recent.map((item) => renderRow(item, true))}
              </>
            ) : null}
          </>
        )}
      </ScrollView>
    </View>
  );
}
