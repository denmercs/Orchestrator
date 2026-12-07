import { useCallback, useEffect, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import { type Digest, dismissSlackItem, getSlackDrawer, refreshSlackDrawer } from "../shared/slack-drawer";
import { headerSubtitle, markSeen, refreshLabel, unreadCount, workspaceName } from "./slack-drawer-model";

const READ_POLL_MS = 60_000;

// Item keys the user has seen. Module-level so it survives the panel remounting; memory only, never written to disk.
let seenKeys: ReadonlySet<string> = new Set();

export function useSlackTray() {
  const read = useRpc(getSlackDrawer);
  const refreshRpc = useRpc(refreshSlackDrawer);
  const dismissRpc = useRpc(dismissSlackItem);
  const [digest, setDigest] = useState<Digest | null>(null);
  const [unreachable, setUnreachable] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [open, setOpen] = useState(false);
  // Keys that were already seen before the tray was last opened; rows outside it are highlighted as unread.
  const [seenBefore, setSeenBefore] = useState<ReadonlySet<string>>(seenKeys);
  const [, bump] = useState(0);

  // True when the call worked.
  const load = useCallback(async (call: () => Promise<Digest>): Promise<boolean> => {
    try {
      const next = await call();
      setDigest(next);
      setUnreachable(false);
      return true;
    } catch {
      setUnreachable(true);
      return false;
    }
  }, []);

  useEffect(() => {
    void load(() => read({}));
    const timer = setInterval(() => void load(() => read({})), READ_POLL_MS);
    return () => clearInterval(timer);
  }, [load, read]);

  const items = digest?.items ?? [];

  const toggle = useCallback(() => {
    if (!open) {
      setSeenBefore(seenKeys);
      seenKeys = markSeen(seenKeys, items);
    }
    setOpen(!open);
    bump((n) => n + 1);
  }, [open, items]);

  const collapse = useCallback(() => setOpen(false), []);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    await load(() => refreshRpc({}));
    setRefreshing(false);
  }, [load, refreshRpc]);

  const dismiss = useCallback((key: string) => load(() => dismissRpc({ key })), [load, dismissRpc]);

  return {
    digest,
    items,
    unread: unreadCount(items, open ? seenBefore : seenKeys),
    open,
    toggle,
    collapse,
    seenBefore,
    refresh,
    refreshing: refreshing || digest?.status === "running",
    dismiss,
    subtitle: headerSubtitle(digest, unreachable, workspaceName(items), refreshing),
    refreshLabel: refreshLabel(digest),
  };
}

export type SlackTrayState = ReturnType<typeof useSlackTray>;
