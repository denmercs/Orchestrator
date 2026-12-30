import { existsSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import type { CompatView, RepoOption, RepoPicker } from "../shared/control-room";
import { initiativesDir } from "./harness-layout";
import { git } from "./plugin-live";

// The Control Room's repo dropdown (see CONTEXT.md, "Control Room"): every listed repo, initiatives or not, with the
// repos that have running Paseo agents first. Agents run in worktrees, so each agent's cwd is mapped to its main repo.

// The fields of a Paseo agent the picker reads (`paseo.agents.list` entries).
export type PickerAgent = { cwd?: string | null; status?: string; lastActivityAt?: string | null; archivedAt?: string | null };

// Statuses that count as a running agent; idle, errored and closed agents only feed the default's "newest activity".
const RUNNING = new Set(["running", "initializing"]);

// A path key that matches however a path was spelled: resolved, forward slashes, no trailing slash, any case on Windows.
export function pathKey(path: string, platform: NodeJS.Platform = process.platform): string {
  const key = resolve(path).replace(/\\/g, "/").replace(/\/+$/, "");
  return platform === "win32" ? key.toLowerCase() : key;
}

// The main checkout of the repo `cwd` is in: the parent of git's common .git folder, so a worktree maps to its repo.
// Null when cwd is not in a git repo, is a bare repo, or git fails.
export async function mainRepoOf(cwd: string, commonDir: (cwd: string) => Promise<string> = defaultCommonDir): Promise<string | null> {
  try {
    const dir = (await commonDir(cwd)).trim();
    if (!dir) return null;
    const absolute = resolve(cwd, dir);
    return basename(absolute) === ".git" ? dirname(absolute) : null;
  } catch {
    return null;
  }
}

const defaultCommonDir = (cwd: string) => git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], "git", 5_000);

// mainRepoOf with a cache: a cwd's repo does not change, so each cwd runs git once per `ttlMs` (failures included).
export function createRepoResolver(options: { commonDir?: (cwd: string) => Promise<string>; ttlMs?: number; now?: () => number } = {}) {
  const ttl = options.ttlMs ?? 10 * 60_000;
  const now = options.now ?? Date.now;
  const cache = new Map<string, { at: number; root: Promise<string | null> }>();
  return (cwd: string): Promise<string | null> => {
    const key = pathKey(cwd);
    const hit = cache.get(key);
    if (hit && now() - hit.at < ttl) return hit.root;
    // A cwd that is gone (a removed worktree) is skipped without running git.
    const root = existsSync(cwd) ? mainRepoOf(cwd, options.commonDir) : Promise.resolve(null);
    cache.set(key, { at: now(), root });
    return root;
  };
}

const nameOf = (root: string) => basename(resolve(root)) || root;

// The dropdown: one entry per listed root (never per worktree), with its running agents and newest activity.
// Agents whose repo is not listed, or whose cwd does not resolve, are skipped.
export async function buildRepoPicker(input: {
  roots: string[];
  agents: PickerAgent[];
  resolveRepo: (cwd: string) => Promise<string | null>;
  // The harness repo, the fallback default when no agent has activity.
  current?: string | null;
  // A repo's stored compatibility view; omitted means no repo carries one.
  compat?: (root: string) => CompatView | null;
}): Promise<RepoPicker> {
  const byKey = new Map<string, RepoOption>();
  for (const root of input.roots) {
    const key = pathKey(root);
    if (byKey.has(key)) continue;
    byKey.set(key, { root, name: nameOf(root), hasInitiatives: existsSync(initiativesDir(root)), active: false, agents: 0, lastActivityAt: null, compat: input.compat?.(root) ?? null });
  }
  const open = input.agents.flatMap((agent) => (agent.cwd && !agent.archivedAt && agent.status !== "closed" ? [{ ...agent, cwd: agent.cwd }] : []));
  const repos = await Promise.all(open.map((agent) => input.resolveRepo(agent.cwd).catch(() => null)));
  open.forEach((agent, i) => {
    const repo = repos[i];
    const option = repo === null ? undefined : byKey.get(pathKey(repo));
    if (!option) return;
    if (RUNNING.has(agent.status ?? "")) option.agents += 1;
    const at = Date.parse(agent.lastActivityAt ?? "");
    if (Number.isFinite(at) && (option.lastActivityAt === null || at > Date.parse(option.lastActivityAt))) option.lastActivityAt = new Date(at).toISOString();
  });
  const options = [...byKey.values()].map((option) => ({ ...option, active: option.agents > 0 }));
  const newest = (o: RepoOption) => (o.lastActivityAt ? Date.parse(o.lastActivityAt) : 0);
  // Active first; within each group the newest activity first, then by name.
  options.sort((a, b) => Number(b.active) - Number(a.active) || newest(b) - newest(a) || a.name.localeCompare(b.name));
  const recent = options.filter((o) => o.lastActivityAt !== null).sort((a, b) => newest(b) - newest(a))[0];
  const current = input.current ? byKey.get(pathKey(input.current)) : undefined;
  return { repos: options, defaultRepo: recent?.root ?? current?.root ?? options[0]?.root ?? null };
}
