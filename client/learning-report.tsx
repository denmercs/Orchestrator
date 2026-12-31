import { useCallback, useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { learningReportRpc, type RepoLearningReport } from "../shared/learning-report";
import { learningRows } from "./learning-report-model";

type Theme = PluginSurfaceProps["theme"];

const POLL_MS = 60_000;

// Each repo's learning report, polled every minute. Null until the first read; a failed read keeps the last good result.
function useLearningReport() {
  const paseo = usePaseo();
  const load = useRpc(learningReportRpc);
  const [repos, setRepos] = useState<RepoLearningReport[] | null>(null);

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

// One card under the holdout card, shown only when some repo has something learned. Read-only: no buttons.
export function LearningCard({ theme, compact }: { theme: Theme; compact: boolean }) {
  const styles = useMemo(() => createStyles(theme, compact), [theme, compact]);
  const reports = useLearningReport();
  const rows = useMemo(() => learningRows(reports ?? []), [reports]);
  if (rows.length === 0) return null;
  return (
    <View style={styles.card}>
      <Text style={styles.title}>What the loop learned</Text>
      {rows.map((row) => (
        <View key={row.repo} style={styles.block}>
          <Text style={styles.repo}>{repoName(row.repo)}</Text>
          {row.notice ? <Text style={styles.line}>{row.notice}</Text> : null}
          {[...row.targets, ...row.settings, ...row.promotions].map((line) => (
            <Text key={line} style={styles.line}>{line}</Text>
          ))}
          <Text style={styles.line}>{row.memory}</Text>
          <Text style={styles.line}>{row.mistakes}</Text>
          {row.corrections.map((line) => (
            <Text key={line} style={styles.line}>{line}</Text>
          ))}
          {row.trend.map((t) => (
            <View key={t.label} style={styles.row}>
              <Text style={styles.label}>{t.label}</Text>
              <Text style={styles.value}>{t.shift}</Text>
            </View>
          ))}
          {row.spark ? (
            <svg width={80} height={20} role="img" aria-label="Cost trend">
              <path d={row.spark} stroke={theme.colors.foregroundMuted} strokeWidth={1.5} fill="none" />
            </svg>
          ) : null}
        </View>
      ))}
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
    line: { fontSize: 12, color: c.foregroundMuted },
    row: { flexDirection: "row" as const, gap: 10 },
    label: { flex: 1.2, fontSize: 12.5, color: c.foreground },
    value: { flex: 1, fontSize: 12.5, color: c.foreground },
  };
}
