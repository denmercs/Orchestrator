// Landed: every merged story of the listed repos' initiatives, newest first.
import { join } from "node:path";
import type { LandedRow } from "../shared/control-room";
import { plainName, readCoverageSnapshot, snapshotSummary } from "./coverage-snapshot";
import { PHASES_DIR, dirsIn, initiativesDir, readStoryFiles } from "./harness-layout";
import { git } from "./plugin-live";

export type NumstatFile = { path: string; added: number | null; removed: number | null };

export function parseNumstat(out: string): NumstatFile[] {
  return out.split(/\r?\n/).filter(Boolean).map((line) => {
    const [added, removed, ...path] = line.split("\t");
    return { path: path.join("\t"), added: added === "-" ? null : Number(added), removed: removed === "-" ? null : Number(removed) };
  });
}

const numstatCache = new Map<string, Promise<NumstatFile[] | null>>();

/** The files a merge commit brought in: `git diff --numstat <m>^1 <m>`. Null when git can't say; binary files have null lines. Cached by repo and commit. */
export function mergeNumstat(repo: string, commit: string): Promise<NumstatFile[] | null> {
  const key = `${repo}\0${commit}`;
  let answer = numstatCache.get(key);
  if (!answer) {
    answer = git(repo, ["diff", "--numstat", `${commit}^1`, commit]).then(parseNumstat, () => null);
    numstatCache.set(key, answer);
  }
  return answer;
}

/** What an unmerged story's worktree changed against its base: `git diff --numstat <base>` there. Null when git can't say. */
export const worktreeNumstat = (worktree: string, base: string): Promise<NumstatFile[] | null> => git(worktree, ["diff", "--numstat", base]).then(parseNumstat, () => null);

export type LandedDeps = {
  repos: string[];
  numstat?: (repo: string, commit: string) => Promise<NumstatFile[] | null>;
  liveOf?: (repo: string, commit: string | null) => Promise<LandedRow["live"]>;
};

export async function buildLanded(deps: LandedDeps): Promise<LandedRow[]> {
  const numstat = deps.numstat ?? mergeNumstat;
  const cache = new Map<string, Promise<NumstatFile[] | null>>();
  const files = (repo: string, commit: string) => {
    const key = `${repo}\0${commit}`;
    let found = cache.get(key);
    if (!found) {
      found = numstat(repo, commit);
      cache.set(key, found);
    }
    return found;
  };
  const rows: LandedRow[] = [];
  for (const repo of deps.repos) {
    for (const initiative of dirsIn(initiativesDir(repo))) {
      const initiativeDir = join(initiativesDir(repo), initiative);
      for (const phaseDir of dirsIn(join(initiativeDir, PHASES_DIR))) {
        for (const { id, meta } of readStoryFiles(join(initiativeDir, PHASES_DIR, phaseDir))) {
          if (meta.status !== "merged") continue;
          const commit = meta.merge_commit || null;
          const changed = commit ? await files(repo, commit) : null;
          const snapshot = readCoverageSnapshot(initiativeDir, id);
          const summary = snapshot ? snapshotSummary(snapshot) : null;
          const pr = Number.parseInt(meta.pr ?? "", 10);
          rows.push({
            repo,
            initiative,
            phaseDir,
            id,
            title: meta.title || id,
            pr: Number.isFinite(pr) ? pr : null,
            mergedAt: meta.merged_at || null,
            commit,
            files: changed ? changed.length : null,
            paths: changed ? changed.map((f) => f.path) : [],
            tests: summary?.tests ?? null,
            untestedChangedLines: summary ? summary.untestedChanged : null,
            live: deps.liveOf ? await deps.liveOf(repo, commit) : "unknown",
          });
        }
      }
    }
  }
  return rows.sort((a, b) => (b.mergedAt ?? "").localeCompare(a.mergedAt ?? ""));
}

/** Search match: id, PR (`#355` or `355`), commit prefix (4+ hex), a changed path, and every title word. */
export function matchLanded(row: LandedRow, paths: string[], query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if (row.id.toLowerCase() === q) return true;
  if (row.pr !== null && q.replace(/^#/, "") === String(row.pr)) return true;
  if (row.commit && /^[0-9a-f]{4,}$/.test(q) && row.commit.toLowerCase().startsWith(q)) return true;
  if (paths.some((p) => p.toLowerCase().includes(q))) return true;
  const title = row.title.toLowerCase();
  return q.split(/\s+/).every((word) => title.includes(word));
}

export function filterLanded(rows: LandedRow[], opts: { phase?: string; q?: string }): LandedRow[] {
  return rows.filter((r) => (!opts.phase || r.phaseDir === opts.phase) && matchLanded(r, r.paths, opts.q ?? ""));
}

/** The api/landed answer: `repo` narrows only to a listed repo and `initiative` only as a plain name; anything else is ignored. */
export async function resolveLanded(deps: LandedDeps & { repo?: string; initiative?: string; phase?: string; q?: string }): Promise<LandedRow[]> {
  const repos = deps.repo && deps.repos.includes(deps.repo) ? [deps.repo] : deps.repos;
  const rows = await buildLanded({ ...deps, repos });
  const initiative = plainName(deps.initiative) ? deps.initiative : undefined;
  return filterLanded(initiative ? rows.filter((r) => r.initiative === initiative) : rows, { phase: plainName(deps.phase) ? deps.phase : undefined, q: deps.q });
}
