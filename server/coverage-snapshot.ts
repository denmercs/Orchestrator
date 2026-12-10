// The per-story coverage snapshot: written when the loop opens a PR, read back by Landed and the Story page.
import type { CoverageAnswer, CoverageFile, CoverageFilters, CoveragePageView, CoverageSnapshot, RerunView, CoverageSnapshotSummary, CoverageView } from "../shared/control-room";
import { DEFAULT_FILTERS, coverageFile, coveragePage } from "../shared/coverage-page";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { coverageView, safeRead } from "./coverage-reader";
import type { RerunStart, createRerunRegistry } from "./coverage-rerun";
import { PHASES_DIR, dirsIn, initiativesDir, readStoryFiles } from "./harness-layout";

const snapshotPath = (initiativeDir: string, storyId: string) => join(initiativeDir, "coverage", `${storyId}.json`);

const headOf = (checkout: string): Promise<string | null> =>
  new Promise((done) => execFile("git", ["rev-parse", "HEAD"], { cwd: checkout }, (error, stdout) => done(error ? null : stdout.trim() || null)));

/** Tests on the changed lines' functions, counted once each: passed of total; null when none has a known last status. */
function countTests(files: CoverageSnapshot["files"]): CoverageSnapshot["tests"] {
  const last = new Map<string, "passed" | "failed" | "skipped" | null>();
  for (const f of files) for (const l of f.lines ?? []) if (l.changed) for (const t of l.tests) last.set(t.id, t.last);
  if (![...last.values()].some((s) => s !== null)) return null;
  return { passed: [...last.values()].filter((s) => s === "passed").length, total: last.size };
}

/** Builds the story's coverage from its worktree and base, writes `<initiativeDir>/coverage/<storyId>.json`, and returns it. A reader error lands in `reason`. */
export async function writeCoverageSnapshot(opts: { initiativeDir: string; storyId: string; checkout: string; base: string | null }): Promise<CoverageSnapshot> {
  const { initiativeDir, storyId, checkout, base } = opts;
  const view = await coverageView({ checkout, base, source: "snapshot" });
  const snapshot: CoverageSnapshot = {
    version: 1,
    storyId,
    writtenAt: new Date().toISOString(),
    headSha: await headOf(checkout),
    base,
    granularity: view.granularity,
    map: view.map,
    reason: view.reason,
    files: view.files,
    tests: countTests(view.files),
    untestedChanged: view.files.reduce((sum, f) => sum + f.untestedChanged, 0),
  };
  mkdirSync(join(initiativeDir, "coverage"), { recursive: true });
  writeFileSync(snapshotPath(initiativeDir, storyId), `${JSON.stringify(snapshot, null, 2)}\n`);
  return snapshot;
}

/** The story's snapshot, or null when none was written or the file is unreadable. */
export function readCoverageSnapshot(initiativeDir: string, storyId: string): CoverageSnapshot | null {
  try {
    const data = JSON.parse(readFileSync(snapshotPath(initiativeDir, storyId), "utf8")) as Partial<CoverageSnapshot> | null;
    return data && data.version === 1 && Array.isArray(data.files) ? ({ ...data, granularity: data.granularity ?? "function" } as CoverageSnapshot) : null;
  } catch {
    return null;
  }
}

/** The fields Landed reads. */
export function snapshotSummary(s: CoverageSnapshot): CoverageSnapshotSummary {
  return { tests: s.tests, untestedChanged: s.untestedChanged, reason: s.reason, writtenAt: s.writtenAt, headSha: s.headSha };
}

/** The paths that differ from the map's commit, from one `git diff --name-only`; null when git cannot say. */
const changedSince = (checkout: string, commit: string): Promise<Set<string> | null> =>
  new Promise((done) => execFile("git", ["diff", "--name-only", "-z", commit], { cwd: checkout, maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => done(error ? null : new Set(stdout.split(String.fromCharCode(0)).filter(Boolean)))));

/** Marks each file of a live read `stale` when it changed after the map's commit; a map with no commit says nothing. */
async function markStale(checkout: string, view: CoverageAnswer): Promise<CoverageAnswer> {
  const commit = view.map?.commit;
  if (!commit) return view;
  const changed = await changedSince(checkout, commit);
  // An unknown commit makes git fail: every file is then stale, as the per-file check said before.
  const files: CoverageFile[] = view.files.map((f) => (!changed || changed.has(f.path) ? { ...f, stale: true } : f));
  return { ...view, files };
}

export type { CoverageAnswer };

export const plainName = (name: string | undefined): name is string => Boolean(name) && name === basename(name as string) && !(name as string).startsWith(".");

const nothing = (reason: string): CoverageAnswer => ({ source: null, granularity: "function", map: null, reason, files: [] });

/** Finds the story's file in the initiative, whichever phase holds it. */
function findStory(initiativeDir: string, storyId: string) {
  for (const phase of dirsIn(join(initiativeDir, PHASES_DIR))) {
    const story = readStoryFiles(join(initiativeDir, PHASES_DIR, phase)).find((s) => s.id === storyId);
    if (story) return story;
  }
  return null;
}

/**
 * The coverage to show: a story's live worktree, else its snapshot, else a reason; with no story, the repo's checkout.
 * Only a repo in `repos` is read. With `path`, `files` is that one file (read through safeRead, so a path outside the checkout is refused).
 */
export async function resolveCoverage(opts: { repos: string[]; repo: string; initiative?: string; story?: string; path?: string; /** Keep every file's lines, for the page view's per-file counts. */ withLines?: boolean }): Promise<CoverageAnswer> {
  const { repos, repo, initiative, story: storyId, path, withLines } = opts;
  const root = resolve(repo ?? "");
  if (!repo || !repos.some((r) => resolve(r) === root)) return nothing("Not a known repo.");
  let checkout = root;
  let base: string | null = null;
  let source: CoverageView["source"] = "checkout";
  let snapshot: CoverageSnapshot | null = null;
  if (storyId) {
    if (!plainName(initiative) || !plainName(storyId)) return nothing("Not a known story.");
    const initiativeDir = join(initiativesDir(root), initiative);
    const story = findStory(initiativeDir, storyId);
    const worktree = story?.meta.worktree;
    if (story && worktree && existsSync(join(worktree, ".git"))) {
      checkout = worktree;
      base = story.meta.base || "origin/main";
      source = "worktree";
    } else {
      snapshot = readCoverageSnapshot(initiativeDir, storyId);
      if (!snapshot) return nothing("No coverage was recorded for this story.");
      source = "snapshot";
    }
  }
  if (path !== undefined && source !== "snapshot") {
    const got = await safeRead(checkout, path);
    if (!("text" in got)) return nothing(got.reason);
  }
  const view: CoverageAnswer = snapshot
    ? { source, granularity: snapshot.granularity ?? "function", map: snapshot.map, reason: snapshot.reason, files: snapshot.files }
    : await markStale(checkout, await coverageView({ checkout, base, source, path }));
  if (path === undefined && !withLines) return { ...view, files: view.files.map(({ lines: _lines, ...file }) => file) };
  if (path === undefined) return view;
  const file = view.files.find((f) => f.path === path);
  return file ? { ...view, files: [file] } : { ...view, reason: view.reason ?? "That file is not in this coverage.", files: [] };
}

export type RerunRegistry = ReturnType<typeof createRerunRegistry>;

/** Where a rerun runs: the story's worktree, else the repo's checkout (no story). A story with no live worktree is archived. */
export function rerunTarget(opts: { repos: string[]; repo: string; initiative?: string; storyId?: string }): { checkout: string; base: string } | { reason: string } {
  const { repos, repo, initiative, storyId } = opts;
  const root = resolve(repo ?? "");
  if (!repo || !repos.some((r) => resolve(r) === root)) return { reason: "Not a known repo." };
  if (!storyId) return { checkout: root, base: "origin/main" };
  if (!plainName(initiative) || !plainName(storyId)) return { reason: "Not a known story." };
  const meta = findStory(join(initiativesDir(root), initiative), storyId)?.meta;
  if (!meta?.worktree || !existsSync(join(meta.worktree, ".git"))) return { reason: "worktree archived" };
  const base = meta.base || "origin/main";
  // The run goes through a shell on Windows, so the base must be a plain ref.
  if (!/^[A-Za-z0-9_./-]+$/.test(base)) return { reason: "The story's base is not a plain git ref" };
  return { checkout: meta.worktree, base };
}

/** Starts the rerun where `rerunTarget` says, through the per-checkout registry. */
export async function startRerun(opts: { repos: string[]; registry: RerunRegistry; repo: string; initiative?: string; storyId?: string }): Promise<RerunStart> {
  const target = rerunTarget(opts);
  return "reason" in target ? { ok: false, reason: target.reason } : opts.registry.start(target.checkout, target.base);
}

const oneOf = <T extends string>(value: string | undefined, allowed: readonly T[], fallback: T): T => allowed.find((a) => a === value) ?? fallback;

/** The page's Rerun state: the checkout's run status, or why the button is off (no registry, no worktree, no testorch script). */
function rerunView(opts: { repos: string[]; params: Record<string, string> }, registry: RerunRegistry | undefined): RerunView {
  const { repos, params } = opts;
  const target = rerunTarget({ repos, repo: params.repo, initiative: params.initiative, storyId: params.story });
  if (!registry) return { state: "idle", reason: null, disabled: "Rerun is not available here" };
  if ("reason" in target) return { state: "idle", reason: null, disabled: target.reason };
  const status = registry.status(target.checkout);
  if (status.state === "running") return { state: "running", reason: null, disabled: null };
  if (status.state === "failed") return { state: "failed", reason: status.reason, exitCode: status.exitCode, disabled: null };
  return { state: "idle", reason: null, disabled: registry.hasScript(target.checkout) ? null : "This checkout has no testorch script" };
}

/** The coverage routes' answer: `summary` is the page view for the scope, layer and sort params; `file` is the one file's lines. */
export async function serveCoverage(opts: { repos: string[]; route: "summary" | "file"; params: Record<string, string>; /** The rerun registry: without it the page cannot show or start a run. */ registry?: RerunRegistry }): Promise<CoveragePageView | ReturnType<typeof coverageFile>> {
  const { repos, route, params, registry } = opts;
  const answer = await resolveCoverage({ repos, repo: params.repo, initiative: params.initiative, story: params.story, path: route === "file" ? params.path : undefined, withLines: route === "summary" });
  if (route === "file") return coverageFile(answer, oneOf<CoverageFilters["layer"]>(params.layer, ["both", "unit", "e2e"], DEFAULT_FILTERS.layer), { half: params.half === "1" });
  const filters: CoverageFilters = {
    scope: oneOf(params.scope, ["changed", "all"], DEFAULT_FILTERS.scope),
    layer: oneOf(params.layer, ["both", "unit", "e2e"], DEFAULT_FILTERS.layer),
    sort: oneOf(params.sort, ["untested-changed", "pct", "path"], DEFAULT_FILTERS.sort),
  };
  return coveragePage(answer, filters, rerunView(opts, registry));
}
