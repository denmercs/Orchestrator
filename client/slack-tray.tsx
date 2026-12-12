// Slack tray: the "Needs your reply" and Recent lists that opens above the Sulti text box.
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/react-native";
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { type SlackItem, itemKey } from "../shared/slack-drawer";
import { type Chip, CHIPS, ago, avatarColor, countBlue, filterItems, initials, isHttps, rowLinkLabel, rowMeta, rowText, SLACK_BLUE, splitSections, whereLine } from "./slack-drawer-model";
import { draftKeyForRow, draftPlacement, focusAfterDraft, REPLY_FOOTER, type ReplyDraft, trayEntries } from "./slack-reply-model";
import { rephraseA11y, rephrasePill } from "./voice/sulti-panel-model";
import type { SlackReplyState } from "./use-slack-reply";
import type { SlackTrayState } from "./use-slack-tray";

type Theme = PluginWorkspacePanelProps["theme"];

// `hitSlop` works on iOS and Android only; react-native-web drops it. On desktop the × is 24 by 24 and each ghost
// button is just its padding, about 32 high (WCAG 2.5.8 needs 24px). On native the × gains 10 on every side (44 by 44)
// and each ghost button gains 4 above and 8 below (about 44 high) and nothing sideways, so the two never overlap. The 4
// above stays inside the meta row's 5px top margin, so it does not reach the row link; the 8 below stays inside the
// row's 12px bottom padding. The row's 28px right gutter keeps the × slop off the time and the text. A 44px desktop
// target would overlap the row link and the time, so desktop stays at the AA size.
const HIT_SLOP_X = { top: 10, bottom: 10, left: 10, right: 10 };
const HIT_SLOP_GHOST = { top: 4, bottom: 8, left: 0, right: 0 };

const CHIP_LABEL: Record<Chip, string> = { all: "All", dm: "DMs", threads: "Threads", mentions: "Mentions" };

function createStyles(theme: Theme) {
  const c = theme.colors;
  const row = { flexDirection: "row" as const, alignItems: "center" as const };
  const pill = { ...row, height: 30, paddingHorizontal: 12, borderRadius: 15, borderWidth: 1, borderColor: c.border, justifyContent: "center" as const };
  return {
    root: { flex: 1, borderWidth: 1, borderColor: c.border, borderRadius: 8, backgroundColor: c.surface0 },
    header: { ...row, gap: 10, paddingTop: 14, paddingRight: 12, paddingBottom: 10, paddingLeft: 16 },
    tile: { width: 32, height: 32, borderRadius: 8, backgroundColor: c.surface2, alignItems: "center" as const, justifyContent: "center" as const },
    headerText: { flex: 1 },
    title: { color: c.foreground, fontSize: 15, fontWeight: "600" as const },
    subtitle: { color: c.foregroundMuted, fontSize: 12, marginTop: 2 },
    error: { color: c.statusDanger },
    refresh: { width: 40, height: 40, borderRadius: 10, alignItems: "center" as const, justifyContent: "center" as const },
    search: { ...row, height: 40, marginTop: 12, marginHorizontal: 16, paddingHorizontal: 12, gap: 8, borderRadius: 10, backgroundColor: c.surface1, borderWidth: 1, borderColor: c.border },
    searchInput: { flex: 1, color: c.foreground, backgroundColor: "transparent", fontSize: 13, padding: 0, outlineWidth: 0 },
    list: { paddingTop: 6, paddingBottom: 10 },
    chips: { ...row, flexWrap: "wrap" as const, gap: 6, paddingTop: 12, paddingHorizontal: 16, paddingBottom: 4 },
    chip: { height: 34, paddingHorizontal: 14, borderRadius: 17, borderWidth: 1, borderColor: c.border, justifyContent: "center" as const },
    chipOn: { backgroundColor: c.foreground, borderColor: c.foreground },
    chipText: { color: c.foreground, fontSize: 13, fontWeight: "500" as const },
    chipTextOn: { color: c.surface0, fontWeight: "600" as const },
    group: { color: c.foregroundMuted, fontSize: 11, fontWeight: "600" as const, letterSpacing: 0.88, textTransform: "uppercase" as const, paddingTop: 10, paddingHorizontal: 20, paddingBottom: 6 },
    groupRecent: { paddingTop: 16 },
    row: { flexDirection: "row" as const, marginVertical: 2, marginHorizontal: 8, padding: 12, borderRadius: 10, gap: 12 },
    rowUnread: { backgroundColor: c.surface1 },
    avatar: { width: 36, height: 36, borderRadius: 18, alignItems: "center" as const, justifyContent: "center" as const },
    avatarText: { color: "#FFFFFF", fontSize: 13, fontWeight: "600" as const },
    rowBody: { flex: 1 },
    // Lines 1 to 3 leave a right gutter for the absolutely placed × and unread dot.
    rowLines: { paddingRight: 28 },
    rowTop: { ...row, alignItems: "baseline" as const, justifyContent: "space-between" as const },
    draftTop: { ...row, justifyContent: "space-between" as const },
    draftClose: { width: 24, height: 24, alignItems: "center" as const, justifyContent: "center" as const },
    from: { color: c.foreground, fontSize: 14, fontWeight: "600" as const, flex: 1 },
    time: { color: c.foregroundMuted, fontSize: 12, marginLeft: 8 },
    where: { color: c.foregroundMuted, fontSize: 12, marginTop: 3, fontFamily: "monospace" },
    summary: { color: c.foregroundMuted, fontSize: 13, lineHeight: 19, marginTop: 3 },
    summaryUnread: { color: c.foreground },
    dismiss: { position: "absolute" as const, top: 10, right: 4, width: 24, height: 24, alignItems: "center" as const, justifyContent: "center" as const },
    dismissText: { color: c.foregroundMuted, fontSize: 16 },
    dot: { position: "absolute" as const, top: 37, right: 12, width: 8, height: 8, borderRadius: 4, backgroundColor: SLACK_BLUE },
    meta: { ...row, justifyContent: "space-between" as const, marginTop: 5 },
    count: { ...row, gap: 6 },
    countText: { fontSize: 12 },
    inline: { ...row },
    ghost: { paddingHorizontal: 8, paddingVertical: 8 },
    ghostText: { color: c.foregroundMuted, fontSize: 12 },
    draftBox: { marginVertical: 2, marginHorizontal: 8, padding: 12, borderRadius: 10, backgroundColor: c.surface1, borderWidth: 1, borderColor: c.border },
    draftTo: { color: c.foregroundMuted, fontSize: 12, fontWeight: "600" as const, flex: 1 },
    draftInput: { color: c.foreground, backgroundColor: c.surface0, borderWidth: 1, borderColor: c.border, borderRadius: 10, padding: 8, minHeight: 56, fontSize: 13, marginTop: 8 },
    draftActions: { ...row, flexWrap: "wrap" as const, marginTop: 8, gap: 6 },
    pill,
    pillText: { color: c.foreground, fontSize: 12 },
    detached: { color: c.foregroundMuted, fontSize: 12, marginTop: 4 },
    off: { opacity: 0.5 },
    footer: { ...row, gap: 6, borderTopWidth: 1, borderTopColor: c.border, paddingTop: 12, paddingHorizontal: 16, paddingBottom: 14 },
    footerText: { color: c.foregroundMuted, fontSize: 12, flex: 1 },
    empty: { color: c.foregroundMuted, fontSize: 13, marginTop: 16, textAlign: "center" as const },
  };
}

export interface SlackTrayProps {
  theme: Theme;
  tray: SlackTrayState;
  reply: SlackReplyState;
  onAskSulti: (item: SlackItem) => void;
}

export function SlackTray({ theme, tray, reply, onAskSulti }: SlackTrayProps) {
  const styles = useMemo(() => createStyles(theme), [theme]);
  const toast = useToast();
  const [chip, setChip] = useState<Chip>("all");
  const [query, setQuery] = useState("");
  const rows = filterItems(tray.items, chip, query);
  const sections = splitSections(rows);
  const draft = reply.draft;
  // The draft's input holds focus: its key is kept so a draft that closes cannot leave a stale flag for the next one.
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  // Adjust state while rendering (not in an effect) when the draft changes, so a new draft never starts out focused.
  const [lastDraftKey, setLastDraftKey] = useState<string | null>(null);
  const draftKey = draft?.key ?? null;
  if (lastDraftKey !== draftKey) {
    setLastDraftKey(draftKey);
    setFocusedKey(focusAfterDraft(focusedKey, lastDraftKey, draftKey));
  }
  // Focus anywhere in the draft box keeps the draft in place. A blur from the input to a control (the mousedown
  // that starts a click) must not show a released state, so the release waits one tick and a hold cancels it.
  const releaseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelRelease = () => {
    if (releaseTimer.current !== null) clearTimeout(releaseTimer.current);
    releaseTimer.current = null;
  };
  const hold = (key: string) => {
    cancelRelease();
    setFocusedKey(key);
  };
  const release = () => {
    cancelRelease();
    releaseTimer.current = setTimeout(() => setFocusedKey(null), 0);
  };
  useEffect(() => cancelRelease, []);
  const previousWhere = useRef<"none" | "row" | "above">("none");
  const placement = draftPlacement(draft, rows, { focused: !!draft && focusedKey === draft.key, previous: previousWhere.current });
  useEffect(() => {
    previousWhere.current = placement.where;
  });
  const entries = trayEntries(sections, draft, placement);
  const muted = theme.colors.foregroundMuted;

  const renderDraft = (current: ReplyDraft, note: string | null) => {
    const pillState = rephrasePill(current.rephrase, current.text);
    const hasText = current.text.trim().length > 0;
    const rephrasing = current.rephrase.kind === "busy";
    const canOpen = !!current.permalink && isHttps(current.permalink);
    return (
      <View style={styles.draftBox}>
        <View style={styles.draftTop}>
          <Text style={styles.draftTo} numberOfLines={1}>
            To {current.to} · {current.where}
          </Text>
          <Pressable accessibilityRole="button" style={styles.draftClose} accessibilityLabel="Close reply" hitSlop={HIT_SLOP_X} onFocus={() => hold(current.key)} onBlur={release} onPress={reply.close}>
            <Text style={styles.dismissText}>×</Text>
          </Pressable>
        </View>
        {note ? <Text style={styles.detached}>{note}</Text> : null}
        <TextInput
          style={styles.draftInput}
          value={current.text}
          onChangeText={reply.setText}
          placeholder="Write your reply"
          placeholderTextColor={muted}
          multiline
          onFocus={() => hold(current.key)}
          onBlur={release}
          accessibilityLabel="Slack reply draft"
        />
        <View style={styles.draftActions}>
          <Pressable style={[styles.pill, pillState.disabled ? styles.off : null]} accessibilityRole="button" accessibilityLabel={rephraseA11y(current.rephrase, "reply")} disabled={pillState.disabled} onFocus={() => hold(current.key)} onBlur={release} onPress={() => void reply.rephrase()}>
            <Text style={styles.pillText}>{pillState.label}</Text>
          </Pressable>
          <Pressable style={[styles.pill, hasText && !rephrasing ? null : styles.off]} accessibilityRole="button" accessibilityLabel="Copy reply" disabled={!hasText || rephrasing} onFocus={() => hold(current.key)} onBlur={release} onPress={() => void reply.copy()}>
            <Text style={styles.pillText}>{current.copied ? "Copied" : "Copy"}</Text>
          </Pressable>
          <Pressable style={[styles.pill, hasText && canOpen && !rephrasing ? null : styles.off]} accessibilityRole="button" accessibilityLabel="Copy reply and open in Slack" disabled={!hasText || !canOpen || rephrasing} onFocus={() => hold(current.key)} onBlur={release} onPress={() => void reply.openInSlack()}>
            <Text style={styles.pillText}>Open in Slack</Text>
          </Pressable>
        </View>
      </View>
    );
  };

  const renderRow = (item: SlackItem, inRecent: boolean) => {
    const key = itemKey(item);
    const unread = !inRecent && !tray.seenBefore.has(key);
    const where = whereLine(item);
    const meta = rowMeta(item, !inRecent);
    const countColor = meta.tone === "blue" ? countBlue(theme.colors.surface0) : muted;
    return (
      <View style={[styles.row, unread ? styles.rowUnread : null]}>
        <View style={[styles.avatar, { backgroundColor: avatarColor(item.from) }]}>
          <Text style={styles.avatarText}>{initials(item.from)}</Text>
        </View>
        <View style={styles.rowBody}>
          <Pressable
            style={styles.rowLines}
            accessibilityRole="link"
            accessibilityLabel={rowLinkLabel(item, unread)}
            disabled={!item.permalink || !isHttps(item.permalink)}
            onPress={() => {
              if (item.permalink && isHttps(item.permalink)) openExternalUrl(item.permalink).catch(() => toast.error("Could not open Slack."));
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
            <Text style={[styles.summary, unread ? styles.summaryUnread : null]} numberOfLines={2}>
              {rowText(item)}
            </Text>
          </Pressable>
          <View style={styles.meta}>
            <View style={styles.count}>
              {meta.replies ? (
                <>
                  <Icon name="MessageCircle" size={13} color={countColor} />
                  <Text style={[styles.countText, { color: countColor }]}>{meta.replies}</Text>
                </>
              ) : null}
            </View>
            <View style={styles.inline}>
              <Pressable style={styles.ghost} hitSlop={HIT_SLOP_GHOST} accessibilityRole="button" accessibilityLabel={`Ask Sulti about ${item.from}`} onPress={() => onAskSulti(item)}>
                <Text style={styles.ghostText}>Ask Sulti</Text>
              </Pressable>
              <Text style={styles.ghostText} aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
                ·
              </Text>
              <Pressable style={styles.ghost} hitSlop={HIT_SLOP_GHOST} accessibilityRole="button" accessibilityLabel={`Reply to ${item.from}`} onPress={() => reply.open(item)}>
                <Text style={styles.ghostText}>Reply</Text>
              </Pressable>
            </View>
          </View>
        </View>
        {unread ? <View style={styles.dot} aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants" /> : null}
        <Pressable style={styles.dismiss} hitSlop={HIT_SLOP_X} accessibilityRole="button" accessibilityLabel={`Dismiss ${item.from} from tray`} onPress={async () => {
          // The draft closes only if the dismiss worked, so a failed dismiss does not lose the text. Its key is read now: the draft may follow to another row during the await.
          const draftKey = draftKeyForRow(draft, key);
          if (!(await tray.dismiss(key))) {
            toast.error("Could not dismiss. Try again.");
            return;
          }
          if (draftKey) reply.closeIfDraft(draftKey);
        }}>
          <Text style={styles.dismissText}>×</Text>
        </Pressable>
      </View>
    );
  };

  return (
    <View style={styles.root}>
      <View style={styles.header}>
        <View style={styles.tile}>
          <Icon name="Hash" size={16} color={theme.colors.foreground} />
        </View>
        <View style={styles.headerText}>
          <Text style={styles.title}>Slack</Text>
          <Text style={[styles.subtitle, tray.subtitle.isError ? styles.error : null]} numberOfLines={1}>
            {tray.subtitle.text}
          </Text>
        </View>
        <Pressable style={[styles.refresh, tray.refreshing ? styles.off : null]} accessibilityRole="button" accessibilityLabel={tray.refreshLabel} disabled={tray.refreshing} onPress={() => void tray.refresh()}>
          <Icon name="RefreshCw" size={18} color={muted} />
        </Pressable>
      </View>
      <View style={styles.search}>
        <Icon name="Search" size={16} color={muted} />
        <TextInput
          style={styles.searchInput}
          value={query}
          onChangeText={setQuery}
          placeholder="Search DMs and threads"
          placeholderTextColor={muted}
          accessibilityLabel="Search Slack items"
        />
      </View>
      <View style={styles.chips}>
        {CHIPS.map((value) => (
          <Pressable key={value} style={[styles.chip, value === chip ? styles.chipOn : null]} accessibilityRole="button" accessibilityState={{ selected: value === chip }} onPress={() => setChip(value)}>
            <Text style={[styles.chipText, value === chip ? styles.chipTextOn : null]}>{CHIP_LABEL[value]}</Text>
          </Pressable>
        ))}
      </View>
      <ScrollView keyboardShouldPersistTaps="handled">
        {/* One flat, keyed list of siblings: moving the draft is a keyed move, so its input stays mounted. */}
        <View style={styles.list}>
          {entries.map((entry) => {
            if (entry.kind === "title") {
              return (
                <Text key={entry.key} style={[styles.group, entry.section === "recent" ? styles.groupRecent : null]}>
                  {entry.section === "needs" ? "Needs your reply" : "Recent"}
                </Text>
              );
            }
            if (entry.kind === "row") return <View key={entry.key}>{renderRow(entry.item, entry.muted)}</View>;
            return <View key={entry.key}>{draft ? renderDraft(draft, entry.note) : null}</View>;
          })}
        </View>
        {rows.length === 0 ? <Text style={styles.empty}>Nothing here right now. You're all caught up.</Text> : null}
      </ScrollView>
      <View style={styles.footer}>
        <Icon name="Check" size={13} color={muted} />
        <Text style={styles.footerText}>{REPLY_FOOTER}</Text>
      </View>
    </View>
  );
}
