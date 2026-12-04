// Slack drawer: a read-only list of Slack messages that need the user, in the Explorer (right-hand) pane.
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { openExternalUrl, useRpc } from "@getpaseo/plugin/client";
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import {
  type Digest,
  type SlackItem,
  dismissSlackItem,
  getSlackDrawer,
  itemKey,
  refreshSlackDrawer,
} from "../shared/slack-drawer";
import { KIND_LABEL, ago, groupByKind, statusLine } from "./slack-drawer-model";

export const SLACK_DRAWER_PANEL = "slack-drawer";
const READ_POLL_MS = 60_000;

type Theme = PluginWorkspacePanelProps["theme"];
type Styles = ReturnType<typeof createStyles>;

function createStyles(theme: Theme, compact: boolean) {
  const c = theme.colors;
  return {
    root: { flex: 1, backgroundColor: c.surface0, padding: compact ? 10 : 12 },
    header: { flexDirection: "row" as const, alignItems: "center" as const, justifyContent: "space-between" as const },
    title: { color: c.foreground, fontSize: 15, fontWeight: "600" as const },
    status: { color: c.foregroundMuted, fontSize: 12, marginTop: 4, marginBottom: 8 },
    error: { color: c.statusDanger },
    button: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 6, backgroundColor: c.surface2 },
    buttonText: { color: c.foreground, fontSize: 12 },
    group: { color: c.foregroundMuted, fontSize: 11, fontWeight: "600" as const, marginTop: 10, marginBottom: 6, textTransform: "uppercase" as const },
    row: { flexDirection: "row" as const, padding: 10, borderRadius: 8, backgroundColor: c.surface1, marginBottom: 6, borderWidth: 1, borderColor: c.border },
    rowBody: { flex: 1 },
    rowTop: { flexDirection: "row" as const, justifyContent: "space-between" as const },
    from: { color: c.foreground, fontSize: 13, fontWeight: "600" as const, flexShrink: 1 },
    time: { color: c.foregroundMuted, fontSize: 12, marginLeft: 8 },
    channel: { color: c.foregroundMuted, fontSize: 12, marginTop: 2 },
    summary: { color: c.foreground, fontSize: 13, marginTop: 4 },
    dismiss: { paddingLeft: 10, justifyContent: "center" as const },
    dismissText: { color: c.foregroundMuted, fontSize: 16 },
    empty: { color: c.foregroundMuted, fontSize: 13, marginTop: 24, textAlign: "center" as const },
  };
}

function ItemRow({ item, styles, onDismiss }: { item: SlackItem; styles: Styles; onDismiss: () => void }) {
  const where = item.kind === "dm" ? "Direct message" : `#${item.channel.replace(/^#/, "")}`;
  return (
    <View style={styles.row}>
      <Pressable
        style={styles.rowBody}
        accessibilityRole="link"
        accessibilityLabel={`Open in Slack: ${item.from}, ${where}. ${item.summary}`}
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
        <Text style={styles.channel} numberOfLines={1}>
          {where}
        </Text>
        <Text style={styles.summary}>{item.summary}</Text>
      </Pressable>
      <Pressable style={styles.dismiss} accessibilityRole="button" accessibilityLabel="Dismiss from drawer" onPress={onDismiss}>
        <Text style={styles.dismissText}>×</Text>
      </Pressable>
    </View>
  );
}

export function SlackDrawerPanel({ theme, layout }: PluginWorkspacePanelProps) {
  const styles = useMemo(() => createStyles(theme, layout.compact), [theme, layout.compact]);
  const read = useRpc(getSlackDrawer);
  const refresh = useRpc(refreshSlackDrawer);
  const dismiss = useRpc(dismissSlackItem);
  const [digest, setDigest] = useState<Digest | null>(null);
  const [unreachable, setUnreachable] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(
    async (call: () => Promise<Digest>) => {
      try {
        setDigest(await call());
        setUnreachable(false);
      } catch {
        setUnreachable(true);
      }
    },
    [],
  );

  useEffect(() => {
    void load(() => read({}));
    const timer = setInterval(() => void load(() => read({})), READ_POLL_MS);
    return () => clearInterval(timer);
  }, [load, read]);

  const busy = refreshing || digest?.status === "running";
  const onRefresh = async () => {
    setRefreshing(true);
    await load(() => refresh({}));
    setRefreshing(false);
  };

  return (
    <View style={styles.root}>
      <View style={styles.header}>
        <Text style={styles.title}>Slack</Text>
        <Pressable style={styles.button} accessibilityRole="button" accessibilityLabel="Check Slack now" disabled={busy} onPress={onRefresh}>
          <Text style={styles.buttonText}>{busy ? "Checking…" : "Refresh"}</Text>
        </Pressable>
      </View>
      <Text style={[styles.status, digest?.status === "error" ? styles.error : null]}>
        {digest ? statusLine(digest) : unreachable ? "Could not reach Orchestrator" : "Loading…"}
      </Text>
      <ScrollView>
        {digest && digest.items.length === 0 && digest.fetchedAt ? <Text style={styles.empty}>Nothing needs you right now.</Text> : null}
        {digest
          ? groupByKind(digest.items).map((group) => (
              <View key={group.kind}>
                <Text style={styles.group}>
                  {KIND_LABEL[group.kind]} · {group.items.length}
                </Text>
                {group.items.map((item) => (
                  <ItemRow key={itemKey(item)} item={item} styles={styles} onDismiss={() => void load(() => dismiss({ key: itemKey(item) }))} />
                ))}
              </View>
            ))
          : null}
      </ScrollView>
    </View>
  );
}
