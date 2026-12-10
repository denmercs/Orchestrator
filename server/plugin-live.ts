import { stat } from "node:fs/promises";
import type { PluginPort } from "./control-actions";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { LiveStatus, StoryLiveView } from "../shared/control-room";
import { failureText } from "./story-git";
import { dirsIn, initiativesDir, PHASES_DIR, readStoryFiles } from "./harness-layout";

// Everything the console knows about whether the running plugin has the merged work: every git call
// against the plugin checkout goes through here, and none of them throws.

const execFileAsync = promisify(execFile);

// `gitBin` is overridable so a missing git can be tested; a bad one rejects like any other git failure.
export async function git(cwd: string, args: string[], gitBin = "git", timeout = 60_000) {
  const { stdout } = await execFileAsync(gitBin, args, { cwd, timeout, maxBuffer: 8 * 1024 * 1024 });
  return stdout.trim();
}

export type LoadedRevision = { loaded: string } | { loaded: null; reason: string };

// The commit the plugin checkout was at when this process loaded it.
export async function readLoadedRevision(dir: string, gitBin = "git"): Promise<LoadedRevision> {
  try {
    return { loaded: await git(dir, ["rev-parse", "HEAD"], gitBin) };
  } catch (error) {
    return { loaded: null, reason: failureText(error) };
  }
}

export type StoryLive = { state: "live" } | { state: "not-live" } | { state: "unknown"; reason: string };

// Ancestry against a fixed loaded sha never changes, so definite answers are kept for the life of the process.
const liveCache = new Map<string, StoryLive>();

// Is the story's merge commit part of the loaded revision? Never throws; anything but a clean yes/no is unknown.
export async function storyLive(dir: string, loaded: string, mergeCommit: string | null | undefined, gitBin = "git"): Promise<StoryLive> {
  if (!mergeCommit) return { state: "unknown", reason: "the story has no merge commit" };
  const key = [dir, loaded, mergeCommit].join("\0");
  const cached = liveCache.get(key);
  if (cached) return cached;
  let answer: StoryLive;
  try {
    await git(dir, ["merge-base", "--is-ancestor", mergeCommit, loaded], gitBin);
    answer = { state: "live" };
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code !== 1) return { state: "unknown", reason: failureText(error) };
    answer = { state: "not-live" };
  }
  liveCache.set(key, answer);
  return answer;
}

export type CheckoutStatus =
  | {
      ok: true;
      // null when HEAD is detached
      branch: string | null;
      // tracked files unchanged
      clean: boolean;
      head: string;
      // the origin default branch name, null when neither origin/HEAD nor origin/main|master exists
      defaultBranch: string | null;
      // origin/<default> as of the last fetch
      originHead: string | null;
      behind: number | null;
      ahead: number | null;
      // mtime of FETCH_HEAD (ISO), null when the checkout never fetched
      fetchedAt: string | null;
    }
  | { ok: false; reason: string };

async function defaultBranchOf(dir: string, gitBin: string): Promise<string | null> {
  try {
    const ref = await git(dir, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], gitBin);
    if (ref.startsWith("origin/")) return ref.slice("origin/".length);
  } catch {
    // origin/HEAD is not set; fall through to the common names
  }
  for (const name of ["main", "master"]) {
    try {
      await git(dir, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${name}`], gitBin);
      return name;
    } catch {
      // try the next name
    }
  }
  return null;
}

// The checkout's current state. Never throws: a folder that is not a checkout, or a missing git, is { ok: false, reason }.
export async function checkoutStatus(dir: string, gitBin = "git"): Promise<CheckoutStatus> {
  try {
    const head = await git(dir, ["rev-parse", "HEAD"], gitBin);
    const branchName = await git(dir, ["rev-parse", "--abbrev-ref", "HEAD"], gitBin);
    const clean = (await git(dir, ["status", "--porcelain", "--untracked-files=no"], gitBin)) === "";
    const defaultBranch = await defaultBranchOf(dir, gitBin);
    let originHead: string | null = null;
    let behind: number | null = null;
    let ahead: number | null = null;
    if (defaultBranch) {
      const ref = `refs/remotes/origin/${defaultBranch}`;
      originHead = await git(dir, ["rev-parse", ref], gitBin);
      const [b, a] = (await git(dir, ["rev-list", "--left-right", "--count", `${ref}...HEAD`], gitBin)).split(/\s+/);
      behind = Number(b);
      ahead = Number(a);
    }
    let fetchedAt: string | null = null;
    try {
      const gitDir = await git(dir, ["rev-parse", "--absolute-git-dir"], gitBin);
      fetchedAt = (await stat(join(gitDir, "FETCH_HEAD"))).mtime.toISOString();
    } catch {
      // never fetched
    }
    return { ok: true, branch: branchName === "HEAD" ? null : branchName, clean, head, defaultBranch, originHead, behind, ahead, fetchedAt };
  } catch (error) {
    return { ok: false, reason: failureText(error) };
  }
}

// Why a pull must not run on this checkout, or null when it may. Dirty is checked first, then detached, then the branch.
export function pullRefusal(status: CheckoutStatus): string | null {
  if (!status.ok) return status.reason;
  if (!status.clean) return `the checkout has uncommitted changes on ${status.branch ?? "a detached HEAD"}`;
  if (!status.branch) return `the checkout is not on a branch (detached at ${status.head.slice(0, 7)})`;
  if (!status.defaultBranch) return "the default branch of origin could not be found";
  if (status.branch !== status.defaultBranch) return `the checkout is on ${status.branch}, not ${status.defaultBranch}`;
  return null;
}

export type PullResult = { ok: true; head: string; previous: string } | { ok: false; reason: string };

// Fetch, then fast-forward the default branch. Refuses per pullRefusal; never throws.
export async function pullPlugin(dir: string, gitBin = "git"): Promise<PullResult> {
  const status = await checkoutStatus(dir, gitBin);
  const refusal = pullRefusal(status);
  if (refusal || !status.ok) return { ok: false, reason: refusal ?? "the checkout could not be read" };
  try {
    await git(dir, ["fetch", "--quiet"], gitBin);
    await git(dir, ["pull", "--ff-only", "--quiet"], gitBin);
    return { ok: true, head: await git(dir, ["rev-parse", "HEAD"], gitBin), previous: status.head };
  } catch (error) {
    return { ok: false, reason: failureText(error) };
  }
}

export const FETCH_INTERVAL_MS = 60_000;

export type FetchResult = { ok: true; status: CheckoutStatus } | { ok: false; reason: string };

// `git fetch`, at most once per minute per checkout (judged by FETCH_HEAD's mtime). `now` is a Date or epoch ms. Never throws.
export async function fetchPlugin(dir: string, now: Date | number, gitBin = "git"): Promise<FetchResult> {
  const before = await checkoutStatus(dir, gitBin);
  if (!before.ok) return { ok: false, reason: before.reason };
  if (before.fetchedAt) {
    const waitMs = FETCH_INTERVAL_MS - (Number(now) - Date.parse(before.fetchedAt));
    if (waitMs > 0) return { ok: false, reason: `fetched recently; wait ${Math.ceil(waitMs / 1000)} seconds before fetching again` };
  }
  try {
    await git(dir, ["fetch", "--quiet"], gitBin);
  } catch (error) {
    return { ok: false, reason: failureText(error) };
  }
  return { ok: true, status: await checkoutStatus(dir, gitBin) };
}

export type PluginLoad = { dir: string; loaded: string | null; reason?: string };
// A story repo as the console knows it: its origin URL and the stories merged there.
export type LiveRepo = { origin: string | null; merged: { id: string; mergeCommit?: string | null }[] };

// ssh and https spellings of one remote, with or without .git, in any case, compare equal.
export function normalizeRemote(url: string) {
  return url
    .trim()
    .toLowerCase()
    .replace(/^[a-z+]+:\/\//, "")
    .replace(/^[^@/]+@/, "")
    .replace(":", "/")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
}

// The api/live payload. Never throws: any git failure is state "unknown" with a reason.
export async function liveStatus(input: { plugin: PluginLoad; repos: LiveRepo[]; gitBin?: string }): Promise<LiveStatus> {
  const { plugin, repos, gitBin = "git" } = input;
  const unknown = (reason: string, extra: Partial<LiveStatus> = {}): LiveStatus => ({
    state: "unknown", loaded: plugin.loaded, behind: 0, notLive: [], reloadNeeded: false, reason,
    head: null, branch: null, clean: null, defaultBranch: null, originHead: null, ahead: null, fetchedAt: null, stories: [], ...extra,
  });
  try {
    if (!plugin.loaded) return unknown(plugin.reason || "the loaded revision could not be read");
    const status = await checkoutStatus(plugin.dir, gitBin);
    if (!status.ok) return unknown(status.reason);
    let remote: string | null = null;
    try {
      remote = normalizeRemote(await git(plugin.dir, ["remote", "get-url", "origin"], gitBin));
    } catch {
      // no origin: no story can be matched to this checkout
    }
    const stories: StoryLiveView[] = [];
    for (const repo of repos) {
      if (!remote || !repo.origin || normalizeRemote(repo.origin) !== remote) continue;
      for (const story of repo.merged) {
        const live = await storyLive(plugin.dir, plugin.loaded, story.mergeCommit, gitBin);
        stories.push({ id: story.id, state: live.state, reason: live.state === "unknown" ? live.reason : null });
      }
    }
    // Reload is needed only when the checkout moved forward from the loaded revision, not back or sideways.
    let reloadNeeded = false;
    if (status.head !== plugin.loaded) {
      try {
        await git(plugin.dir, ["merge-base", "--is-ancestor", plugin.loaded, status.head ?? "HEAD"], gitBin);
        reloadNeeded = true;
      } catch {
        // exit 1 (not an ancestor) or any failure: no reload prompt
      }
    }
    const notLive = stories.filter((s) => s.state === "not-live").map((s) => s.id);
    let behind = 0;
    if (status.defaultBranch) {
      try {
        behind = Number(await git(plugin.dir, ["rev-list", "--count", `${plugin.loaded}..refs/remotes/origin/${status.defaultBranch}`], gitBin));
      } catch (error) {
        return unknown(failureText(error), { head: status.head });
      }
    }
    return {
      state: behind > 0 || notLive.length > 0 ? "behind" : "live",
      loaded: plugin.loaded, behind, notLive, reloadNeeded, reason: null,
      head: status.head, branch: status.branch, clean: status.clean, defaultBranch: status.defaultBranch,
      originHead: status.originHead, ahead: status.ahead, fetchedAt: status.fetchedAt, stories,
    };
  } catch (error) {
    return unknown(failureText(error));
  }
}

// The merged stories of each repo, in the shape liveStatus takes. `originOf` names the repo's remote URL ("" when unknown).
export async function liveRepos(repos: string[], originOf: (repo: string) => Promise<string>): Promise<LiveRepo[]> {
  const found: LiveRepo[] = [];
  for (const repo of repos) {
    const merged: LiveRepo["merged"] = [];
    const root = initiativesDir(repo);
    for (const initiative of dirsIn(root)) {
      const phasesRoot = join(root, initiative, PHASES_DIR);
      for (const phaseDir of dirsIn(phasesRoot)) {
        for (const file of readStoryFiles(join(phasesRoot, phaseDir))) {
          if (file.meta.status === "merged") merged.push({ id: file.id, mergeCommit: file.meta.merge_commit || null });
        }
      }
    }
    if (merged.length) found.push({ origin: (await originOf(repo)) || null, merged });
  }
  return found;
}

// A repo's origin URL read with git itself ("" when there is none), so it works without gh.
export async function gitOrigin(repo: string, gitBin = "git"): Promise<string> {
  try {
    return await git(repo, ["remote", "get-url", "origin"], gitBin);
  } catch {
    return "";
  }
}

// What changes when the checkout's HEAD moves or origin is fetched: the mtimes of the git dir's HEAD, reflog, index
// and FETCH_HEAD. Stat calls only, no git process after the first lookup of the git dir. "none" when it is no checkout.
const gitDirs = new Map<string, string | null>();
export async function pluginStamp(dir: string, gitBin = "git"): Promise<string> {
  if (!gitDirs.has(dir)) {
    try {
      gitDirs.set(dir, await git(dir, ["rev-parse", "--absolute-git-dir"], gitBin));
    } catch {
      return "none";
    }
  }
  const gitDir = gitDirs.get(dir);
  if (!gitDir) return "none";
  const times = await Promise.all(
    ["HEAD", "logs/HEAD", "index", "FETCH_HEAD"].map((name) => stat(join(gitDir, name)).then((s) => s.mtimeMs, () => 0)),
  );
  return times.join(":");
}

// The plugin actions' port: git on the plugin checkout, no Paseo. `changed` runs after a pull or fetch so cached status is dropped.
export function pluginPort(deps: {
  load: () => Promise<{ dir: string; loaded: string | null }>;
  live: () => Promise<LiveStatus>;
  changed: () => void;
}): PluginPort {
  const NO_DIR = "no plugin folder was found";
  return {
    info: async () => {
      const { dir } = await deps.load();
      const live = await deps.live();
      const status = dir ? await checkoutStatus(dir) : null;
      return {
        loaded: live.loaded,
        // Fresh from git: the held live status is cached and does not move when a tracked file is edited.
        branch: status?.ok ? status.branch : live.branch,
        clean: status?.ok ? status.clean : live.clean,
        behind: live.behind,
        stories: live.notLive,
        refusal: status ? pullRefusal(status) : NO_DIR,
      };
    },
    pull: async () => {
      const { dir } = await deps.load();
      if (!dir) return { ok: false, reason: NO_DIR };
      const pulled = await pullPlugin(dir);
      deps.changed();
      return pulled.ok ? { ok: true, head: pulled.head } : pulled;
    },
    fetch: async () => {
      const { dir } = await deps.load();
      if (!dir) return { ok: false, reason: NO_DIR };
      const fetched = await fetchPlugin(dir, Date.now());
      deps.changed();
      return fetched.ok ? { ok: true } : fetched;
    },
  };
}
