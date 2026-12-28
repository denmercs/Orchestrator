import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginScreenProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { openExternalUrl, usePaseo, useRpc, useSettings } from "@getpaseo/plugin/client";
import { copyText, useToast } from "@getpaseo/plugin/client/react-native";
import { badgeLabel, controlBadge } from "../shared/control-room";
import { harnessSettings } from "../shared/settings";
import { CONTROL_ROOM_POLL_MS } from "../shared/timing";
import { onceOpener, openControlRoom, urlWhenReady } from "./control-room-model";

export const CONTROL_ROOM_SCREEN = "control-room";

type Badge = { url: string; needsYou: number; running: number; connected: boolean };

function useBadge() {
  const read = useRpc(controlBadge);
  const [badge, setBadge] = useState<Badge | null>(null);
  const mounted = useRef(true);
  const refresh = useCallback(async () => {
    try {
      const next = await read({});
      if (mounted.current) setBadge(next);
    } catch {
      if (mounted.current) setBadge(null);
    }
  }, [read]);
  useEffect(() => {
    mounted.current = true;
    void refresh();
    const timer = setInterval(() => void refresh(), CONTROL_ROOM_POLL_MS);
    return () => {
      mounted.current = false;
      clearInterval(timer);
    };
  }, [refresh]);
  return badge;
}

export function ControlRoomBadge({ theme, openScreen }: PluginSidebarItemProps) {
  const badge = useBadge();
  const c = theme.colors;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Control Room"
      onPress={() => openScreen({ screenId: CONTROL_ROOM_SCREEN })}
      style={{ paddingVertical: 8, paddingHorizontal: 12 }}
    >
      <Text style={{ fontSize: 12.5, color: badge && badge.needsYou > 0 ? c.foreground : c.foregroundMuted }}>
        {badge ? badgeLabel(badge.needsYou, badge.running) : "Control Room"}
      </Text>
    </Pressable>
  );
}

export function ControlRoomScreen({ theme, navigation }: PluginScreenProps) {
  const badge = useBadge();
  const paseo = usePaseo();
  const settings = useSettings(harnessSettings);
  const toast = useToast();
  const c = theme.colors;
  const harnessRepo = settings.status === "ready" ? settings.values.repo : "";
  const styles = useMemo(
    () => ({
      page: { gap: 12, padding: 16 },
      title: { fontSize: 16, fontWeight: "600" as const, color: c.foreground },
      url: { fontSize: 13, color: c.foreground },
      row: { flexDirection: "row" as const, gap: 8 },
      button: { borderWidth: 1, borderColor: c.border, borderRadius: 8, paddingVertical: 8, paddingHorizontal: 12 },
      buttonText: { fontSize: 13, color: c.foreground },
    }),
    [c],
  );

  async function openUrl(url: string) {
    try {
      const workspace = harnessRepo ? await paseo.workspaces.open({ cwd: harnessRepo }) : null;
      await openControlRoom({
        url,
        workspaceId: workspace ? workspace.id : null,
        openBrowser: navigation?.openBrowser,
        openExternal: openExternalUrl,
      });
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Could not open the Control Room.");
    }
  }

  const open = () => (badge ? openUrl(badge.url) : undefined);
  // Opening the screen opens the page, once; the 10 s badge poll must not reopen it.
  const latestOpen = useRef(openUrl);
  latestOpen.current = openUrl;
  const opener = useRef(onceOpener((url) => void latestOpen.current(url)));
  useEffect(() => opener.current(urlWhenReady(badge ? badge.url : null, settings.status === "loading")), [badge, settings.status]);

  async function copy() {
    if (!badge) return;
    try {
      await copyText(badge.url);
      toast.show("Copied the Control Room link.", { variant: "success" });
    } catch {
      toast.error("Could not copy the link.");
    }
  }

  return (
    <View style={styles.page}>
      <Text style={styles.title}>Control Room</Text>
      <Text selectable style={styles.url}>
        {badge ? badge.url : "Starting the Control Room…"}
      </Text>
      <View style={styles.row}>
        <Pressable accessibilityRole="button" accessibilityLabel="Copy" disabled={!badge} onPress={() => void copy()} style={styles.button}>
          <Text style={styles.buttonText}>Copy</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Open in system browser"
          disabled={!badge}
          onPress={() => void (badge && openExternalUrl(badge.url))}
          style={styles.button}
        >
          <Text style={styles.buttonText}>Open in system browser</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel="Open in Paseo" disabled={!badge} onPress={() => void open()} style={styles.button}>
          <Text style={styles.buttonText}>Open in Paseo</Text>
        </Pressable>
      </View>
    </View>
  );
}

export function contributeControlRoom(client: import("@getpaseo/plugin/client").PluginClientContext) {
  const offScreen = client.addScreen({ id: CONTROL_ROOM_SCREEN, title: "Control Room", Component: ControlRoomScreen });
  const offItem = client.addSidebarFooterItem({ id: "control-room", title: "Control Room", Component: ControlRoomBadge });
  return async () => {
    await Promise.all([offScreen(), offItem()]);
  };
}
