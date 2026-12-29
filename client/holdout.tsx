import { useCallback, useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { holdoutRpc, type RepoComparison } from "../shared/holdout";
import { holdoutRows } from "./holdout-model";

type Theme = PluginSurfaceProps["theme"];

const POLL_MS = 60_000;

// Each repo's memory-vs-holdout numbers, polled every minute. Null until the first read; a failed read keeps the last good result.
function useHoldout() {
  const paseo = usePaseo();
  const load = useRpc(holdoutRpc);
  const [repos, setRepos] = useState<RepoComparison[] | null>(null);

  const refresh = useCallback(async () => {
    try {
      const { projects } = await paseo.projects.list();
      const result = await load({ repos: projects.map((project) => project.projectRootPath) });
      setRepos(result.repos);
    } catch {
      // Keep the last result; the next poll retries.
    }
  }, [paseo, load]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  return repos;
}

const repoName = (repo: string) => repo.split(/[\\/]/).filter(Boolean).pop() ?? repo;

// One card on the Initiatives tab, shown only when some repo has an armed merged story. Read-only: not a gate.
export function HoldoutCard({ theme, compact }: { theme: Theme; compact: boolean }) {
  const styles = useMemo(() => createStyles(theme, compact), [theme, compact]);
  const repos = useHoldout();
  if (!repos || repos.length === 0) return null;
  return (
    <View style={styles.card}>
      <Text style={styles.title}>Memory vs holdout</Text>
      {repos.map((repo) => {
        const { head, rows, off } = holdoutRows(repo);
        return (
          <View key={repo.repo} style={styles.block}>
            <Text style={styles.repo}>{repoName(repo.repo)}</Text>
            {off && (
              <View style={styles.off}>
                <Text style={styles.offTitle}>{off.title}</Text>
                {off.missed.map((line) => (
                  <Text key={line} style={styles.offLine}>{line}</Text>
                ))}
              </View>
            )}
            <View style={styles.row}>
              <Text style={[styles.label, styles.head]} />
              <Text style={[styles.value, styles.head]}>{head.memory}</Text>
              <Text style={[styles.value, styles.head]}>{head.holdout}</Text>
            </View>
            {rows.map((row) => (
              <View key={row.label} style={styles.row}>
                <Text style={styles.label}>{row.label}</Text>
                <Text style={styles.value}>{row.memory}</Text>
                <Text style={styles.value}>{row.holdout}</Text>
              </View>
            ))}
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
    block: { gap: 2 },
    repo: { fontSize: 13, fontWeight: "600" as const, color: c.foreground },
    off: { gap: 1, paddingVertical: 2 },
    offTitle: { fontSize: 12.5, fontWeight: "600" as const, color: c.foreground },
    offLine: { fontSize: 12, color: c.foregroundMuted },
    row: { flexDirection: "row" as const, gap: 10 },
    label: { flex: 1.2, fontSize: 12.5, color: c.foreground },
    value: { flex: 1, fontSize: 12.5, color: c.foreground },
    head: { fontSize: 11.5, color: c.foregroundMuted },
  };
}
