import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/react-native";
import { vetoCorrectionRpc, vetoListRpc, type VetoItem } from "../shared/veto-list";
import { vetoRow } from "./veto-list-model";

type Theme = PluginSurfaceProps["theme"];

const POLL_MS = 60_000;

const rowKey = (item: VetoItem) => `${item.repo}|${item.id}|${item.kind}`;

// This week's corrections the loop changed (activated, rewritten, promoted), polled every minute. Null until the
// first read; a failed read keeps the last good list.
function useVetoList() {
  const paseo = usePaseo();
  const load = useRpc(vetoListRpc);
  const [items, setItems] = useState<VetoItem[] | null>(null);

  const refresh = useCallback(async () => {
    try {
      const { projects } = await paseo.projects.list();
      const result = await load({ repos: projects.map((project) => project.projectRootPath) });
      setItems(result.items);
    } catch {
      // Keep the last list; the next poll retries.
    }
  }, [paseo, load]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  return { items, refresh };
}

// One card on the Initiatives tab, shown only when there is something to veto. Not a gate: nothing waits on it.
export function VetoListCard({ theme, compact }: { theme: Theme; compact: boolean }) {
  const styles = useMemo(() => createStyles(theme, compact), [theme, compact]);
  const { items, refresh } = useVetoList();
  const veto = useRpc(vetoCorrectionRpc);
  const toast = useToast();
  const [acting, setActing] = useState<ReadonlySet<string>>(() => new Set());

  const onVeto = async (item: VetoItem) => {
    const key = rowKey(item);
    setActing((current) => new Set(current).add(key));
    try {
      const result = await veto({ repo: item.repo, id: item.id });
      if (!result.ok) toast.error(result.error ?? "Could not veto the correction.");
      await refresh();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Could not veto the correction.");
    } finally {
      setActing((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  };

  if (!items || items.length === 0) return null;
  return (
    <View style={styles.card}>
      <Text style={styles.title}>Corrections this week</Text>
      {items.map((item) => {
        const row = vetoRow(item);
        const busy = acting.has(rowKey(item));
        return (
          <View key={rowKey(item)} style={styles.row}>
            <View style={styles.rowText}>
              <Text style={styles.text}>
                <Text style={styles.tag}>{row.tag}</Text>
                {`  ${row.text}`}
              </Text>
              <Text style={styles.meta}>{row.meta}</Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Veto: ${row.text}`}
              accessibilityState={{ disabled: busy }}
              disabled={busy}
              onPress={() => void onVeto(item)}
              style={[styles.button, busy ? styles.buttonBusy : null]}
            >
              <Text style={styles.buttonText}>Veto</Text>
            </Pressable>
          </View>
        );
      })}
    </View>
  );
}

function createStyles(theme: Theme, compact: boolean) {
  const c = theme.colors;
  return {
    card: {
      gap: 8,
      borderWidth: 1,
      borderColor: c.border,
      borderRadius: 10,
      backgroundColor: c.surface1,
      padding: compact ? 10 : 14,
    },
    title: { fontSize: 12, color: c.foregroundMuted },
    row: { flexDirection: "row" as const, alignItems: "center" as const, gap: 10 },
    rowText: { flex: 1, gap: 2 },
    text: { fontSize: 13, color: c.foreground },
    tag: { fontWeight: "600" as const, color: c.foregroundMuted },
    meta: { fontSize: 11.5, color: c.foregroundMuted },
    button: {
      borderWidth: 1,
      borderColor: c.border,
      borderRadius: 6,
      paddingVertical: 4,
      paddingHorizontal: 10,
    },
    buttonBusy: { opacity: 0.5 },
    buttonText: { fontSize: 12, color: c.foreground },
  };
}
