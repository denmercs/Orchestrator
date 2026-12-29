import type { ArmStats, RepoComparison } from "../shared/holdout";

const DASH = "—";

// 12500 -> "12.5k", 800 -> "800": a count with at most one decimal.
const compact = (value: number) => (Math.round(value) >= 1000 ? `${Number((value / 1000).toFixed(1))}k` : String(Math.round(value)));
const share = (value: number) => `${Math.round(value * 100)}%`;
const mean = (value: number) => String(Number(value.toFixed(2)));

type Pick = (stats: ArmStats) => number | null;
const ROWS: { label: string; pick: Pick; format: (value: number) => string }[] = [
  { label: "Task success", pick: (s) => s.success, format: share },
  { label: "Tokens", pick: (s) => s.tokens, format: compact },
  { label: "Exploration", pick: (s) => s.exploration, format: compact },
  { label: "Review rounds", pick: (s) => s.rounds, format: mean },
  { label: "CI fixes", pick: (s) => s.fixes, format: mean },
];

// What one repo's block shows: a header naming n per arm, then one line per measure (task success first,
// then tokens, exploration, rounds, CI fixes); an arm with no value shows a dash. `off` is the auto-off notice
// with its missed criteria, or null while memory is on.
export function holdoutRows(repo: RepoComparison) {
  const cell = (stats: ArmStats, pick: Pick, format: (value: number) => string) => {
    const value = pick(stats);
    return value === null ? DASH : format(value);
  };
  return {
    off: repo.off ? { title: `Memory off since ${repo.off.at.slice(0, 10)}`, missed: repo.off.missed } : null,
    head: { memory: `Memory (n ${repo.memory.n})`, holdout: `Holdout (n ${repo.holdout.n})` },
    rows: ROWS.map(({ label, pick, format }) => ({
      label,
      memory: cell(repo.memory, pick, format),
      holdout: cell(repo.holdout, pick, format),
    })),
  };
}
