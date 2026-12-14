import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { TELEMETRY_FILE, readTelemetry } from "./context-telemetry";
import { readCoverageSnapshot } from "./coverage-snapshot";
import { decisionRow, decisionsTsv, storyDecisions } from "./decision-log";
import type { Initiative, StoryFile } from "./initiative-loop/common";
import { prCheckUrls } from "./pr-checks";
import { readVerifyRuns } from "./verify-store";

// The story record (see CONTEXT.md, "Story record"): one folder per merged or given-up story under ~/.orchestrator/stories,
// holding its decision log as a TSV and links (never copies) to everything else. It never sits inside a repo or worktree.

const execFileAsync = promisify(execFile);

export type StoryOutcome = "merged" | "gave-up";
export type WriteResult = { written: true; dir: string } | { written: false; reason: string };
export type PrChecks = { url: string; checks: { name: string; url: string; outcome: string }[] };
// Everything a test can swap: the home folder, the clock, the telemetry file, and the `git` and `gh` readers.
export type StoryRecordDeps = {
  home?: string;
  now?: Date;
  telemetryFile?: string;
  git?: (cwd: string, args: string[]) => Promise<string>;
  prChecks?: (cwd: string, pr: number) => Promise<PrChecks>;
};

// A source read: its value, or null and why. A link in record.json is the value itself or `{ value: null, reason }`.
type Linked<T> = { value: T } | { value: null; reason: string };

export const storyRecordDir = (repoRoot: string, initiative: string, storyId: string, home = homedir()) =>
  join(home, ".orchestrator", "stories", basename(repoRoot), initiative, storyId);

const fold = (path: string) => (process.platform === "win32" ? path.toLowerCase() : path);

// True when `path` is `parent` or sits under it (compared case-insensitively on Windows).
function inside(path: string, parent: string) {
  const rel = relative(fold(resolve(parent)), fold(resolve(path)));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

// Runs one reader; a throw is its reason, never a failure of the record.
async function read<T>(source: () => Promise<Linked<T>> | Linked<T>): Promise<Linked<T>> {
  try {
    return await source();
  } catch (error) {
    return { value: null, reason: `could not read it: ${error instanceof Error ? error.message : String(error)}` };
  }
}
const missing = (reason: string): Linked<never> => ({ value: null, reason });
const link = <T>(linked: Linked<T>) => (linked.value === null ? linked : linked.value);

const defaultGit = async (cwd: string, args: string[]) => (await execFileAsync("git", args, { cwd, timeout: 15_000 })).stdout;
const asText = (value: unknown) => (typeof value === "string" ? value : "");

export async function writeStoryRecord(init: Initiative, story: StoryFile, outcome: StoryOutcome, deps: StoryRecordDeps = {}): Promise<WriteResult> {
  const dir = storyRecordDir(init.root, init.slug, story.id, deps.home);
  const storiesRoot = join(deps.home ?? homedir(), ".orchestrator", "stories");
  if (!inside(dir, storiesRoot) || fold(resolve(dir)) === fold(resolve(storiesRoot))) {
    return { written: false, reason: `the record folder ${dir} is not inside ${storiesRoot}; an initiative or story name must be a plain name` };
  }
  const guarded = [init.root, init.dir, story.meta.worktree].filter((path): path is string => Boolean(path));
  const hit = guarded.find((path) => inside(dir, path));
  if (hit) return { written: false, reason: `the record folder ${dir} is inside ${hit}; nothing is written inside a repo or worktree` };

  const { meta } = story;
  const telemetryFile = deps.telemetryFile ?? TELEMETRY_FILE;
  const rows = await read(async () => {
    const own = (await readTelemetry(telemetryFile)).filter((row) => row.story === story.id && row.initiative === init.slug);
    return own.length > 0 ? { value: own } : missing(`no telemetry rows for ${story.id} in ${init.slug}`);
  });
  const agents = await read(() => {
    const ids = new Set([...(rows.value ?? []).map((row) => row.agentId), ...(meta.agent ? [meta.agent] : [])]);
    return ids.size > 0 ? { value: [...ids] } : missing("no agent id in telemetry or the story file");
  });
  const storyHistory = await read(async () => {
    const out = await (deps.git ?? defaultGit)(dirname(story.path), ["log", "--format=%H%x09%aI%x09%s", "--", basename(story.path)]);
    const commits = out.split("\n").filter(Boolean).map((line) => {
      const [sha = "", at = "", ...subject] = line.split("\t");
      return { sha, at, subject: subject.join("\t") };
    });
    return commits.length > 0 ? { value: { file: story.path, commits } } : missing("the story file is not tracked by git");
  });
  const ci = await read(async () => {
    const pr = Number(meta.pr);
    if (!meta.pr || !Number.isFinite(pr)) return missing("the story has no PR");
    const cwd = meta.worktree && existsSync(join(meta.worktree, ".git")) ? meta.worktree : init.root;
    const found = await (deps.prChecks ?? prCheckUrls)(cwd, pr);
    return { value: { pr, url: found.url, checks: found.checks } };
  });
  const verify = await read(() => {
    const runs = readVerifyRuns(init.dir, story.id);
    return runs.length > 0
      ? { value: { file: join(init.dir, "verify", `${story.id}.json`), runs: runs.map((run) => ({ sha: run.sha, at: run.at, ok: run.ok, trigger: run.trigger })) } }
      : missing("no Verify runs recorded");
  });
  const coverage = await read(() => {
    const snapshot = readCoverageSnapshot(init.dir, story.id);
    if (!snapshot) return missing("no coverage snapshot");
    if (!meta.verified_sha) return missing("the story has no verified_sha to match the snapshot to");
    return snapshot.headSha === meta.verified_sha
      ? { value: { file: join(init.dir, "coverage", `${story.id}.json`), headSha: snapshot.headSha } }
      : missing(`the coverage snapshot was taken at ${asText(snapshot.headSha) || "an unknown commit"}, not the verified ${meta.verified_sha}`);
  });

  const record = {
    version: 1,
    story: story.id,
    initiative: init.slug,
    repo: basename(init.root),
    outcome,
    writtenAt: (deps.now ?? new Date()).toISOString(),
    decisions: "decisions.tsv",
    agents: link(agents),
    storyHistory: link(storyHistory),
    telemetry: link(rows.value ? { value: { file: telemetryFile, story: story.id, initiative: init.slug, rows: rows.value.length } } : rows),
    ci: link(ci),
    verify: link(verify),
    coverage: link(coverage),
  };
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "decisions.tsv"), decisionsTsv(storyDecisions(init.dir, story.id).map(decisionRow)), "utf8");
  await writeFile(join(dir, "record.json"), `${JSON.stringify(record, null, 2)}\n`, "utf8");
  return { written: true, dir };
}

export const RETENTION_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

// Removes every <repo>/<initiative>/<id> record older than 90 days (by record.json's writtenAt, else the folder's mtime),
// then any parent left empty. Never throws; resolves the removed paths.
export async function pruneStoryRecords(now: Date, home = homedir()): Promise<string[]> {
  const root = join(home, ".orchestrator", "stories");
  const removed: string[] = [];
  const dirs = async (path: string) => {
    try {
      return (await readdir(path, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => join(path, entry.name));
    } catch {
      return [];
    }
  };
  for (const repo of await dirs(root)) {
    for (const initiative of await dirs(repo)) {
      for (const record of await dirs(initiative)) {
        try {
          let at = (await stat(record)).mtimeMs;
          try {
            const written = Date.parse((JSON.parse(await readFile(join(record, "record.json"), "utf8")) as { writtenAt?: string }).writtenAt ?? "");
            if (Number.isFinite(written)) at = written;
          } catch {
            // Unreadable record.json: the folder's mtime stands.
          }
          if (now.getTime() - at <= RETENTION_DAYS * DAY_MS) continue;
          await rm(record, { recursive: true, force: true });
          removed.push(record);
        } catch {
          // One folder that won't go must not stop the rest.
        }
      }
      if ((await readdir(initiative).catch(() => ["x"])).length === 0) await rm(initiative, { recursive: true, force: true }).catch(() => undefined);
    }
    if ((await readdir(repo).catch(() => ["x"])).length === 0) await rm(repo, { recursive: true, force: true }).catch(() => undefined);
  }
  return removed;
}

// What the loop holds: write one record, and prune old ones (the daily gate lives here, in memory, so the first call after a start prunes).
export type StoryRecords = {
  write: (init: Initiative, story: StoryFile, outcome: StoryOutcome) => Promise<WriteResult>;
  prune: (now: Date) => Promise<string[]>;
};

export function createStoryRecords(deps: StoryRecordDeps = {}): StoryRecords {
  let lastPrune: number | null = null;
  return {
    write: (init, story, outcome) => writeStoryRecord(init, story, outcome, deps),
    prune: async (now) => {
      if (lastPrune !== null && now.getTime() - lastPrune < DAY_MS) return [];
      lastPrune = now.getTime();
      return pruneStoryRecords(now, deps.home);
    },
  };
}

// Where a story file's initiative sits (<root>/.harness/initiatives/<slug>/phases/<phase>/stories/<id>.md), for a caller without its Initiative.
export function initiativeOfStory(story: { path: string }): Initiative {
  const dir = dirname(dirname(dirname(dirname(story.path))));
  return { root: dirname(dirname(dirname(dir))), slug: basename(dir), dir };
}

// Fire-and-forget for the loop: a record that fails or throws is a warning, never a failed merge or a held tick.
export function recordStory(records: StoryRecords | undefined, init: Initiative, story: StoryFile, outcome: StoryOutcome): void {
  if (!records) return;
  try {
    void Promise.resolve(records.write(init, story, outcome)).then(
      (result) => result.written || console.warn("orchestrator: story record skipped", story.id, result.reason),
      (error) => console.warn("orchestrator: story record failed", story.id, error),
    );
  } catch (error) {
    console.warn("orchestrator: story record failed", story.id, error);
  }
}

// The daily prune from a tick: the record dependency gates it to once per 24 hours; a failure is a warning, never a failed tick.
export async function pruneStoryRecordsFrom(records: StoryRecords | undefined, now: Date): Promise<void> {
  if (!records) return;
  try {
    await records.prune(now);
  } catch (error) {
    console.warn("orchestrator: story record prune failed", error);
  }
}
