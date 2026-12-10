// The per-story coverage snapshot: written when the loop opens a PR, read back by Landed and the Story page.
import type { CoverageSnapshot, CoverageSnapshotSummary, CoverageView } from "../shared/control-room";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { coverageView, safeRead } from "./coverage-reader";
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
    return data && data.version === 1 && Array.isArray(data.files) ? (data as CoverageSnapshot) : null;
  } catch {
    return null;
  }
}

/** The fields Landed reads. */
export function snapshotSummary(s: CoverageSnapshot): CoverageSnapshotSummary {
  return { tests: s.tests, untestedChanged: s.untestedChanged, reason: s.reason, writtenAt: s.writtenAt, headSha: s.headSha };
}

/** What resolveCoverage answers: a CoverageView whose `source` is null when nothing was read. With a path, `files` holds just that file (with its lines). */
export type CoverageAnswer = Omit<CoverageView, "source"> & { source: CoverageView["source"] | null };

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
export async function resolveCoverage(opts: { repos: string[]; repo: string; initiative?: string; story?: string; path?: string }): Promise<CoverageAnswer> {
  const { repos, repo, initiative, story: storyId, path } = opts;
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
    ? { source, granularity: "function", map: snapshot.map, reason: snapshot.reason, files: snapshot.files }
    : await coverageView({ checkout, base, source, path });
  if (path === undefined) return { ...view, files: view.files.map(({ lines: _lines, ...file }) => file) };
  const file = view.files.find((f) => f.path === path);
  return file ? { ...view, files: [file] } : { ...view, reason: view.reason ?? "That file is not in this coverage.", files: [] };
}
