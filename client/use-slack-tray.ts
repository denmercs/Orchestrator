import { useCallback, useEffect, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import { type Digest, dismissSlackItem, getSlackDrawer, refreshSlackDrawer } from "../shared/slack-drawer";
import { headerSubtitle, markSeen, refreshLabel, workspaceName } from "./slack-drawer-model";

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
  // Keys that were already seen when the panel opened; rows outside it are highlighted as unread.
  const [seenBefore] = useState<ReadonlySet<string>>(seenKeys);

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

  // What the open panel shows counts as seen the next time it opens.
  useEffect(() => {
    seenKeys = markSeen(seenKeys, items);
  }, [items]);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    await load(() => refreshRpc({}));
    setRefreshing(false);
  }, [load, refreshRpc]);

  const dismiss = useCallback((key: string) => load(() => dismissRpc({ key })), [load, dismissRpc]);

  return {
    digest,
    items,
    seenBefore,
    refresh,
    refreshing: refreshing || digest?.status === "running",
    dismiss,
    subtitle: headerSubtitle(digest, unreachable, workspaceName(items), refreshing),
    refreshLabel: refreshLabel(digest),
  };
}

export type SlackTrayState = ReturnType<typeof useSlackTray>;
