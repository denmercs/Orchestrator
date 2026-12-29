import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentCreateConfig } from "../shared/agent-runner";
import type { LoopHost } from "../shared/loop-host";
import { debriefPrompt, readSection } from "../shared/story-method";
import { resolveCommit } from "./debrief-git";
import type { RenderDebriefInput } from "./debrief-render";
import type { LearningReport } from "./learning-report";
import { readFactory } from "./factory-layout";
import { frontmatter } from "./harness-layout";
import { debriefPageUrl } from "./plan-server";
import { missionRoot, sliceStory } from "./factory-slice-story";

// What one Debrief is about: a factory slice, or a harness story file. Either names a worktree on disk.
export type DebriefTarget = { slice?: { mission: string; id: string }; path?: string };

// A target resolved to what the Debrief needs. `key` names its folder; `repo` is the repo root's folder name.
export type ResolvedDebrief = {
  repo: string;
  key: string;
  worktree: string;
  base: string;
  workspace: string;
  branch: string;
  repoRoot: string;
};

export type DebriefResolve = { ok: true; target: ResolvedDebrief } | { ok: false; error: string };

// Where a Debrief's page, `running.json` and nothing else live: outside every repo, so nothing is committed.
export const debriefDir = (home: string, repo: string, key: string) => join(home, ".orchestrator", "debriefs", repo, key);

const INITIATIVE = /^(.*)[\\/]\.harness[\\/]initiatives[\\/]([^\\/]+)[\\/]/;

// The initiative folder a story file sits in; null for a slice or a story outside `.harness/initiatives`.
export const initiativeOfStory = (path: string | undefined) => (path ? INITIATIVE.exec(path)?.[2] ?? null : null);

// A story file's repo root and folder key, from its path and frontmatter alone.
function storyKey(path: string, meta: Record<string, string>) {
  const inside = INITIATIVE.exec(path);
  const id = meta.id || basename(path).replace(/\.md$/, "");
  return { repoRoot: inside ? inside[1] : dirname(path), key: inside ? `${inside[2]}-${id}` : meta.jira || id };
}

// A story's repo name and debrief folder key: the one place that computes them.
export function storyDebriefKey(path: string, meta: Record<string, string>) {
  const { repoRoot, key } = storyKey(path, meta);
  return { repo: basename(repoRoot), key };
}

// A target's repo and folder key without needing its worktree on disk, so a merged or dropped one still finds its folder.
// Null when the story file or the slice's repo can't be found.
export async function debriefKeyOf(target: DebriefTarget, readFactoryRoot: () => Promise<string | null>): Promise<{ repo: string; key: string } | null> {
  if (target.slice) {
    const root = await missionRoot(readFactoryRoot, target.slice.mission);
    return root ? { repo: basename(root), key: target.slice.id } : null;
  }
  if (!target.path || !existsSync(target.path)) return null;
  return storyDebriefKey(target.path, frontmatter(readFileSync(target.path, "utf8")));
}

// Whether a story has a rendered debrief page to open. Cheap enough for the board to ask per story.
export function hasDebriefPage(home: string, storyPath: string) {
  try {
    const { repo, key } = storyDebriefKey(storyPath, frontmatter(readFileSync(storyPath, "utf8")));
    return existsSync(join(debriefDir(home, repo, key), "debrief.html"));
  } catch {
    return false;
  }
}

// The loopback URL of a target's rendered debrief page, whose Done button records that it was read. Needs no worktree,
// only the render, so it works after the worktree is gone. Tokens are per-process, so ask again after a restart.
export async function openDebrief(target: DebriefTarget, deps: { home: string; readFactoryRoot: () => Promise<string | null> }): Promise<{ ok: boolean; error: string | null; url: string | null }> {
  const found = await debriefKeyOf(target, deps.readFactoryRoot);
  if (!found) return { ok: false, error: "That story was not found.", url: null };
  const { repo, key } = found;
  const dir = debriefDir(deps.home, repo, key);
  if (!existsSync(join(dir, "debrief.html"))) return { ok: false, error: `${key} has no rendered Debrief yet.`, url: null };
  const url = await debriefPageUrl(`${deps.home}\n${repo}\n${key}`, { dir, done: () => debriefRead(deps.home, repo, key) });
  return { ok: true, error: null, url };
}

// Deletes a target's debrief folder; nothing when it has none. The one call a merge or a dropped slice makes.
export async function removeDebrief(target: DebriefTarget, deps: { home: string; readFactoryRoot: () => Promise<string | null> }) {
  const found = await debriefKeyOf(target, deps.readFactoryRoot);
  if (found) rmSync(debriefDir(deps.home, found.repo, found.key), { recursive: true, force: true });
}

// A folder nobody has touched for this long goes, whatever state its story is in.
export const DEBRIEF_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

// What a debrief folder records about itself: its target from the start, and the head it last rendered at.
type DebriefRecord = { target?: DebriefTarget; head?: string };

function readRecord(dir: string): DebriefRecord {
  try {
    return JSON.parse(readText(join(dir, "debrief.json")) || "{}") as DebriefRecord;
  } catch {
    return {};
  }
}

// Records that a Debrief was read: one line (key, head sha, date) in `understanding/<repo>/debriefs.md`, which outlives the
// debrief folder. A line already there for the same key and head isn't added again.
export function debriefRead(home: string, repo: string, key: string, now = new Date()): { ok: boolean; error: string | null } {
  const head = readRecord(debriefDir(home, repo, key)).head;
  if (!head) return { ok: false, error: `${key} has no rendered Debrief to mark read.` };
  const file = join(home, ".orchestrator", "understanding", repo, "debriefs.md");
  try {
    const text = readText(file);
    if (text.split("\n").some((line) => line.startsWith(`- ${key} ${head} `))) return { ok: true, error: null };
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${text ? "" : "# Debriefs read\n\n"}- ${key} ${head} ${now.toISOString().slice(0, 10)}\n`);
    return { ok: true, error: null };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

// Whether a recorded target is finished or gone, so its folder has no more use. A slice's state is only judged when the
// factory root resolves.
async function targetEnded(target: DebriefTarget, readFactoryRoot: () => Promise<string | null>) {
  if (target.path) return !existsSync(target.path) || frontmatter(readFileSync(target.path, "utf8")).status === "merged";
  if (!target.slice) return false;
  const { mission, id } = target.slice;
  const root = await missionRoot(readFactoryRoot, mission);
  if (!root) return false;
  const slice = readFactory(root).missions.find((item) => item.id === mission)?.slices.find((item) => item.id === id);
  return !slice || Boolean(slice.state.merged || slice.state.close || slice.state.archived);
}

// The newest mtime of a folder and its top-level files.
const touched = (dir: string) =>
  readdirSync(dir).reduce((newest, name) => Math.max(newest, statSync(join(dir, name)).mtimeMs), statSync(dir).mtimeMs);

const subfolders = (dir: string) => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((item) => item.isDirectory()).map((item) => item.name) : []);

// The startup sweep: deletes every debrief folder whose story is merged or gone, or that nobody has touched for 14 days.
// Looks only under `debriefs/`, never at `understanding/`. Returns how many it removed.
export async function cleanupDebriefs(now: number, deps: { home: string; readFactoryRoot: () => Promise<string | null> }): Promise<number> {
  const root = join(deps.home, ".orchestrator", "debriefs");
  let removed = 0;
  for (const repo of subfolders(root)) {
    for (const key of subfolders(join(root, repo))) {
      const dir = join(root, repo, key);
      try {
        const { target } = readRecord(dir);
        if (now - touched(dir) > DEBRIEF_MAX_AGE_MS || (target && (await targetEnded(target, deps.readFactoryRoot)))) {
          rmSync(dir, { recursive: true, force: true });
          removed += 1;
        }
      } catch {
        // A folder that can't be judged stays; the next start tries again.
      }
    }
    if (!readdirSync(join(root, repo)).length) rmSync(join(root, repo), { recursive: true, force: true });
  }
  return removed;
}

export async function resolveDebriefTarget(target: DebriefTarget, readFactoryRoot: () => Promise<string | null>): Promise<DebriefResolve> {
  const fail = (error: string): DebriefResolve => ({ ok: false, error });
  let meta: Record<string, string>;
  let repoRoot: string;
  let key: string;
  let worktree: string;
  if (target.slice) {
    const { mission, id } = target.slice;
    const found = await sliceStory(readFactoryRoot, { kind: "factory-seat", "factory-slice": id, "factory-mission": mission });
    if (!found) return fail(`Slice ${id} of ${mission} was not found.`);
    meta = found.story.meta;
    repoRoot = found.root;
    key = id;
    worktree = found.slice.state.worktree || meta.worktree || "";
  } else if (target.path && existsSync(target.path)) {
    meta = frontmatter(readFileSync(target.path, "utf8"));
    ({ repoRoot, key } = storyKey(target.path, meta));
    worktree = meta.worktree || "";
  } else {
    return fail("That story was not found.");
  }
  if (!worktree || !existsSync(worktree)) return fail(`${key} has no worktree on disk to debrief.`);
  return {
    ok: true,
    target: { repo: basename(repoRoot), key, worktree, base: meta.base || "origin/main", workspace: meta.workspace || "", branch: meta.branch || "", repoRoot },
  };
}

// What `startDebrief` needs from outside: the host that runs agents, Review's agent config for a worktree (null when the
// runner config can't be read), the home folder the pages live under, and the repo holding the factory.
export type StartDeps = {
  host: Pick<LoopHost, "startStepAgent" | "refreshSession" | "listWorkspaces" | "adoptStoryWorkspace">;
  readConfig: (worktree: string, repoRoot: string) => Promise<AgentCreateConfig | null>;
  home: string;
  readFactoryRoot: () => Promise<string | null>;
};

export type DebriefStart = { ok: boolean; error: string | null; agentId: string | null; url: string | null };

const pageUrl = (dir: string) => pathToFileURL(join(dir, "debrief.html")).href;
const readText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");

// The labels a Debrief agent carries, so its turn end finds its target again.
export function labelsFor(target: DebriefTarget) {
  return {
    kind: "debrief",
    ...(target.slice ? { "debrief-mission": target.slice.mission, "debrief-slice": target.slice.id } : {}),
    ...(target.path ? { "debrief-path": target.path } : {}),
  };
}

export function debriefTargetFromLabels(labels: Record<string, string>): DebriefTarget | null {
  if (labels.kind !== "debrief") return null;
  if (labels["debrief-slice"] && labels["debrief-mission"]) return { slice: { mission: labels["debrief-mission"], id: labels["debrief-slice"] } };
  return labels["debrief-path"] ? { path: labels["debrief-path"] } : null;
}

// Debrief folders with a start in flight, before `running.json` exists.
const starting = new Set<string>();

// Starts one fresh Debrief agent in the target's worktree and records it in `running.json`. Refused while an earlier
// agent for the same key is still running; a file left by a dead agent doesn't block.
export async function startDebrief(target: DebriefTarget, deps: StartDeps): Promise<DebriefStart> {
  const fail = (error: string): DebriefStart => ({ ok: false, error, agentId: null, url: null });
  const resolved = await resolveDebriefTarget(target, deps.readFactoryRoot);
  if (!resolved.ok) return fail(resolved.error);
  const { repo, key, worktree, base, branch, repoRoot, workspace: storyWorkspace } = resolved.target;
  const dir = debriefDir(deps.home, repo, key);
  // Claim the key before the first await past the check, so two requests in flight can't both start an agent.
  if (starting.has(dir)) return fail(`A Debrief for ${key} is already running.`);
  starting.add(dir);
  try {
    return await begin();
  } finally {
    starting.delete(dir);
  }
  async function begin(): Promise<DebriefStart> {
    const running = join(dir, "running.json");
    try {
      const earlier = (JSON.parse(readText(running) || "{}") as { agentId?: string }).agentId;
      if (earlier) {
        const status = (await deps.host.refreshSession(earlier))?.status;
        if (status === "running" || status === "initializing") return fail(`A Debrief for ${key} is already running.`);
      }
    } catch {
      // A running.json that can't be read is as good as none.
    }
    const config = await deps.readConfig(worktree, repoRoot);
    if (!config) return fail("Couldn't read the agent config.");
    try {
      const state = readText(join(worktree, ".harness", "state.md"));
      const workspace =
        storyWorkspace ||
        (await deps.host.listWorkspaces()).find((item) => item.directory === worktree)?.id ||
        (await deps.host.adoptStoryWorkspace({ title: basename(worktree), directory: worktree })).id;
      const agent = await deps.host.startStepAgent(workspace, {
        title: `Debrief — ${key}`.slice(0, 60),
        config,
        prompt: debriefPrompt({ base, branch, plan: readSection(state, "Plan"), findings: readSection(state, "Review findings") }),
        labels: labelsFor(target),
      });
      mkdirSync(dir, { recursive: true });
      writeFileSync(running, JSON.stringify({ agentId: agent.id }));
      writeFileSync(join(dir, "debrief.json"), JSON.stringify({ target }));
      return { ok: true, error: null, agentId: agent.id, url: pageUrl(dir) };
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  }
}

export type FinishDeps = {
  render: (input: RenderDebriefInput) => Promise<{ file: string; problems: string[] }>;
  home: string;
  readFactoryRoot: () => Promise<string | null>;
  // The loop's learning report for the page; a failure becomes a problem line and the page renders without it.
  learning?: (resolved: ResolvedDebrief, target: DebriefTarget) => Promise<LearningReport | null>;
};

// The agent's turn has ended: render the page at the worktree's head now (the notes may be missing or bad, which the
// renderer lists as problems) and clear `running.json`. `url` is null only when nothing could be rendered.
// `agentId` is the agent whose turn ended: `running.json` is cleared only when it names that agent, so a stray turn from an
// older agent can't lift a newer one's guard.
export async function finishDebrief(target: DebriefTarget, deps: FinishDeps, agentId?: string): Promise<{ url: string | null; problems: string[] }> {
  const resolved = await resolveDebriefTarget(target, deps.readFactoryRoot);
  if (!resolved.ok) return { url: null, problems: [resolved.error] };
  const { repo, key, worktree, base } = resolved.target;
  const dir = debriefDir(deps.home, repo, key);
  try {
    const head = await resolveCommit(worktree, "HEAD");
    if (!head) return { url: null, problems: [`${worktree} has no commit to debrief.`] };
    let learned: LearningReport | null | undefined;
    const learningProblems: string[] = [];
    if (deps.learning) {
      try {
        learned = await deps.learning(resolved.target, target);
      } catch (error) {
        learned = null;
        learningProblems.push(`learning report: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const { file, problems } = await deps.render({ worktree, base, head, notesFile: join(worktree, ".harness", "debrief", "notes.json"), outDir: dir, ...(deps.learning ? { learned } : {}) });
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "debrief.json"), JSON.stringify({ target, head }));
    return { url: pageUrl(dirname(file)), problems: [...problems, ...learningProblems] };
  } catch (error) {
    return { url: null, problems: [error instanceof Error ? error.message : String(error)] };
  } finally {
    const running = join(dir, "running.json");
    let owner: string | undefined;
    try {
      owner = (JSON.parse(readText(running) || "{}") as { agentId?: string }).agentId;
    } catch {
      // Unreadable: nobody owns it.
    }
    if (!agentId || !owner || owner === agentId) rmSync(running, { force: true });
  }
}

// The turn-end decision: a session labelled `kind: debrief` renders its page; any other session does nothing (null).
export async function debriefTurnEnded(session: { id: string; labels: Record<string, string> } | null | undefined, deps: FinishDeps) {
  const target = session ? debriefTargetFromLabels(session.labels) : null;
  return session && target ? finishDebrief(target, deps, session.id) : null;
}
