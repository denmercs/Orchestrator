// Sulti panel: the Sulti session's conversation, a text box with Send, and a pill row, in the Explorer (right-hand) pane.
import { useMemo, useRef } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/react-native";
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { cardFromItem } from "./ask-sulti-card-model";
import { SlackTray } from "../slack-tray";
import { useSlackReply } from "../use-slack-reply";
import { useSlackTray } from "../use-slack-tray";
import { bodyState, contextPill, rephraseA11y, rephrasePill, roleLabel, slackPill } from "./sulti-panel-model";
import { useSultiPanel } from "./use-sulti-panel";

export const SULTI_PANEL = "sulti-panel";

type Theme = PluginWorkspacePanelProps["theme"];

function createStyles(theme: Theme, compact: boolean) {
  const c = theme.colors;
  return {
    root: { flex: 1, backgroundColor: c.surface0, padding: compact ? 10 : 12 },
    title: { color: c.foreground, fontSize: 15, fontWeight: "600" as const, marginBottom: 8 },
    body: { flex: 1 },
    note: { color: c.foregroundMuted, fontSize: 13, marginTop: 24, textAlign: "center" as const },
    error: { color: c.statusDanger, fontSize: 12, marginBottom: 6 },
    message: { padding: 10, borderRadius: 8, backgroundColor: c.surface1, borderWidth: 1, borderColor: c.border, marginBottom: 6 },
    who: { color: c.foregroundMuted, fontSize: 11, fontWeight: "600" as const, marginBottom: 2 },
    text: { color: c.foreground, fontSize: 13 },
    status: { color: c.foregroundMuted, fontSize: 12, marginTop: 6 },
    input: { color: c.foreground, backgroundColor: c.surface1, borderWidth: 1, borderColor: c.border, borderRadius: 8, padding: 8, minHeight: 56, marginTop: 8, fontSize: 13 },
    pills: { flexDirection: "row" as const, alignItems: "center" as const, justifyContent: "space-between" as const, marginTop: 8 },
    pill: { flexDirection: "row" as const, alignItems: "center" as const, paddingHorizontal: 10, paddingVertical: 4, borderRadius: 999, backgroundColor: c.surface2 },
    pillIcon: { marginRight: 4 },
    pillText: { color: c.foreground, fontSize: 12 },
    pillOff: { opacity: 0.5 },
    right: { flexDirection: "row" as const, alignItems: "center" as const, gap: 6 },
    send: { paddingHorizontal: 14, paddingVertical: 6, borderRadius: 6, backgroundColor: c.surface2 },
    tray: { height: "40%" as const, marginTop: 8, borderWidth: 1, borderColor: c.border, borderRadius: 8, overflow: "hidden" as const },
    card: { flexDirection: "row" as const, padding: 8, marginTop: 8, borderRadius: 8, backgroundColor: c.surface1, borderWidth: 1, borderColor: c.border },
    cardBody: { flex: 1 },
    cardText: { color: c.foreground, fontSize: 12 },
    cardX: { paddingLeft: 10, justifyContent: "center" as const },
    sendOff: { opacity: 0.5 },
  };
}

export function SultiPanel({ theme, layout, navigation }: PluginWorkspacePanelProps) {
  const styles = useMemo(() => createStyles(theme, layout.compact), [theme, layout.compact]);
  const { reading, text, setText, card, setCard, clearCard, busy, status, sendEnabled, submit, rephrase, rephraseOrUndo, context } = useSultiPanel();
  const tray = useSlackTray();
  const reply = useSlackReply(tray.items);
  const scroll = useRef<ScrollView>(null);
  const body = bodyState(reading);
  const sultiId = reading?.sultiId ?? null;
  const rephrasing = rephrasePill(rephrase, text);
  const slack = slackPill(tray.unread, tray.open);
  const meter = contextPill(context);
  const c = theme.colors;
  const toneColor = { ok: c.statusSuccess, amber: c.statusWarning, red: c.statusDanger, unknown: c.foregroundMuted }[meter.tone];

  return (
    <View style={styles.root}>
      <Text style={styles.title}>Sulti</Text>
      <ScrollView style={styles.body} ref={scroll} onContentSizeChange={() => scroll.current?.scrollToEnd({ animated: false })}>
        {body.kind === "loading" ? <Text style={styles.note}>Loading…</Text> : null}
        {body.kind === "error" ? <Text style={styles.error}>{body.text}</Text> : null}
        {body.kind === "empty" ? <Text style={styles.note}>{body.text}</Text> : null}
        {body.kind === "messages" && body.error ? <Text style={styles.error}>{body.error}</Text> : null}
        {body.kind === "messages"
          ? body.messages.map((message, index) => (
              <View key={index} style={styles.message}>
                <Text style={styles.who}>{roleLabel(message.role)}</Text>
                <Text style={styles.text} selectable>
                  {message.text}
                </Text>
              </View>
            ))
          : null}
      </ScrollView>
      {status ? <Text style={styles.status}>{status}</Text> : null}
      {tray.open ? (
        <View style={styles.tray}>
          <SlackTray
            theme={theme}
            tray={tray}
            reply={reply}
            onAskSulti={(item) => {
              setCard(cardFromItem(item));
              tray.collapse();
            }}
          />
        </View>
      ) : null}
      {card ? (
        <View style={styles.card}>
          <View style={styles.cardBody}>
            <Text style={styles.who} numberOfLines={1}>
              {card.from} · {card.where}
            </Text>
            <Text style={styles.cardText} numberOfLines={2}>
              {card.summary}
            </Text>
          </View>
          <Pressable style={styles.cardX} accessibilityRole="button" accessibilityLabel="Remove Slack item" onPress={clearCard}>
            <Text style={styles.cardText}>×</Text>
          </Pressable>
        </View>
      ) : null}
      <TextInput
        style={styles.input}
        value={text}
        onChangeText={setText}
        placeholder="Message Sulti"
        placeholderTextColor={theme.colors.foregroundMuted}
        multiline
        accessibilityLabel="Message Sulti"
      />
      <View style={styles.pills}>
        <Pressable style={styles.pill} accessibilityRole="button" accessibilityLabel={slack.label} accessibilityState={{ expanded: tray.open }} onPress={tray.toggle}>
          <View style={styles.pillIcon}>
            <Icon name="Hash" size={14} color={theme.colors.foreground} />
          </View>
          <Text style={styles.pillText}>{slack.text}</Text>
        </Pressable>
        {navigation && sultiId ? (
          <Pressable style={styles.pill} accessibilityRole="button" accessibilityLabel="Open Sulti in Paseo chat" onPress={() => navigation.openAgent({ agentId: sultiId })}>
            <Text style={styles.pillText}>↗ Open</Text>
          </Pressable>
        ) : (
          <View />
        )}
        <View style={styles.right}>
          <View style={styles.pill} accessibilityLabel={`Sulti context ${meter.text}`}>
            <Text style={[styles.pillText, { color: toneColor }]}>●</Text>
            <Text style={styles.pillText}> {meter.text}</Text>
          </View>
          <Pressable
            style={[styles.pill, rephrasing.disabled ? styles.pillOff : null]}
            accessibilityRole="button"
            accessibilityLabel={rephraseA11y(rephrase, "message")}
            disabled={rephrasing.disabled}
            onPress={() => void rephraseOrUndo()}
          >
            <Text style={styles.pillText}>{rephrasing.label}</Text>
          </Pressable>
          <Pressable
            style={[styles.send, sendEnabled ? null : styles.sendOff]}
            accessibilityRole="button"
            accessibilityLabel="Send to Sulti"
            disabled={!sendEnabled}
            onPress={() => void submit()}
          >
            <Text style={styles.pillText}>{busy ? "Sending…" : "Send"}</Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}
