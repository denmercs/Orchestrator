// Slack panel: the Slack tray with its reply box, in the Explorer (right-hand) pane.
import { useMemo } from "react";
import { View } from "react-native";
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { SlackTray } from "./slack-tray";
import { useSlackReply } from "./use-slack-reply";
import { useSlackTray } from "./use-slack-tray";

export const SLACK_PANEL = "slack-panel";

export function SlackPanel({ theme, layout }: PluginWorkspacePanelProps) {
  const style = useMemo(() => ({ flex: 1, backgroundColor: theme.colors.surface0, padding: layout.compact ? 10 : 12 }), [theme, layout.compact]);
  const tray = useSlackTray();
  const reply = useSlackReply(tray.items);
  return (
    <View style={style}>
      <SlackTray theme={theme} tray={tray} reply={reply} />
    </View>
  );
}
