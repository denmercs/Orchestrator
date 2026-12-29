import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentCreateConfig } from "../shared/agent-runner";
import type { LoopHost } from "../shared/loop-host";
import { debriefPrompt, readSection } from "../shared/story-method";
import { resolveCommit } from "./debrief-git";
import type { RenderDebriefInput } from "./debrief-render";
import { frontmatter } from "./harness-layout";
import { sliceStory } from "./factory-slice-story";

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
    const inside = INITIATIVE.exec(target.path);
    repoRoot = inside ? inside[1] : dirname(target.path);
    const id = meta.id || basename(target.path).replace(/\.md$/, "");
    key = inside ? `${inside[2]}-${id}` : meta.jira || id;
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
    const { file, problems } = await deps.render({ worktree, base, head, notesFile: join(worktree, ".harness", "debrief", "notes.json"), outDir: dir });
    return { url: pageUrl(dirname(file)), problems };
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
