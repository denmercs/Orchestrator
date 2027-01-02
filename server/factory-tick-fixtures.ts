import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { sliceDir } from "./factory-layout";
import { QUICKPRESS_REA_MISSION } from "./mission-hooks";
import type { TickPaseo } from "./factory-tick";
import type { SeatPrompt } from "./factory-prompts";
import type { PrStatus } from "./pr-checks";
import type { StoryWorkspaceCreate } from "../shared/loop-host";
import { fakeLoopHost } from "../test-support/fake-loop-host";
import { must } from "../shared/must";


// The loops here never read or write ~/.orchestrator's registry of started repos.
export const loopRegistry = () => join(mkdtempSync(join(tmpdir(), "loop-registry-")), "initiative-loops.json");
export const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

export const put = (file: string, text: string) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
};

// A factory with one slice in `build`; `state` is its state.md frontmatter beyond the worktree.
export function setup(state: string, run = "on", phase = "build") {
  const root = mkdtempSync(join(tmpdir(), "tick-"));
  roots.push(root);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@denmercs/orchestrator" }));
  const worktree = join(root, "wt");
  mkdirSync(worktree);
  const home = join(root, ".harness", "factory");
  put(join(home, "project.md"), "Ship the thing.\n");
  // A manager with no model is never created, so the fixture names the repo default.
  put(join(home, "manager.md"), "---\nmodel: cursor/composer-2.5\n---\n");
  put(join(home, "missions", "m1", "mission.md"), "Outcome: one slice lands.\n");
  const dir = sliceDir(root, "m1", "s1");
  put(join(dir, "spec.md"), "Add the widget.\n");
  put(join(dir, "state.md"), `---\nphase: ${phase}\nrun: ${run}\nworktree: ${worktree}\n${state}\n---\n`);
  return { root, worktree, stateFile: join(dir, "state.md") };
}

// Gives the slice a parent in the same mission that runs in the slice's own worktree, so it is a follow-up sharing that worktree.
export function shareParentWorktree(ctx: { root: string; worktree: string }, parent = "s0") {
  put(join(sliceDir(ctx.root, "m1", parent), "state.md"), `---\nphase: done\nrun: off\nworktree: ${ctx.worktree}\n---\n`);
}

export type Known = Record<
  string,
  {
    status: string;
    archivedAt?: string | null;
    attentionReason?: string | null;
    lastMessage?: string | null;
    labels?: Record<string, string>;
    lastUsage?: { totalCostUsd?: number } | null;
    pendingPermissions?: SeatPrompt[];
    lastError?: string | null;
  }
>;
// `stale` is a per-id queue of reads served before the real one: a snapshot, `null` (an empty answer) or an Error (a read that throws).
// `list` is the daemon's agent list; absent, the port has none.
export type Reads = { stale?: Record<string, ({ status: string; archivedAt?: string | null } | null | Error)[]>; list?: { id: string; status: string; cwd?: string; archivedAt?: string | null; labels?: Record<string, string> }[] };

export function fakePaseo(known: Known = {}, { stale = {}, list }: Reads = {}) {
  const created: { cwd: string; prompt: string; title: string; labels: Record<string, string>; config: unknown }[] = [];
  const commits: { cwd: string; message: string }[] = [];
  // The loop's host: a workspace create lands in <repoRoot>/made-wt, and the repo is a known project.
  const { host, workspaces, adopted } = fakeLoopHost([]);
  const worktrees: StoryWorkspaceCreate[] = [];
  const makeWorkspace = host.createStoryWorkspace;
  const projects = [{ projectId: "proj-other", projectRootPath: "/elsewhere" }];
  host.listProjects = async () => projects;
  const started: { workspace: string; title: string; labels: Record<string, string> }[] = [];
  const startOnHost = host.startStepAgent;
  host.startStepAgent = async (workspace, input) => {
    started.push({ workspace, title: input.title, labels: input.labels });
    return startOnHost(workspace, input);
  };
  host.createStoryWorkspace = async (input) => {
    worktrees.push(input);
    const made = await makeWorkspace(input);
    const directory = join(input.repoRoot, "made-wt");
    mkdirSync(directory, { recursive: true });
    return { id: made.id, directory };
  };
  const paseo: TickPaseo = {
    host,
    steps: {
      api: {} as NonNullable<TickPaseo["steps"]>["api"],
      readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
      readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
    },
    commit: async (cwd, message) => {
      commits.push({ cwd, message });
      return true;
    },
    agents: {
      ref: (id) => ({
        refresh: async () => {
          const read = stale[id]?.length ? stale[id].shift() : undefined;
          if (read instanceof Error) throw read;
          if (read !== undefined) return read ? { agent: read } : null;
          return known[id] ? { agent: known[id] } : null;
        },
      }),
      create: async (request) => {
        created.push({ cwd: request.cwd, prompt: request.prompt, title: request.title, labels: request.labels, config: request.config });
        await new Promise((resolve) => setImmediate(resolve));
        const id = `new-${created.length}`;
        known[id] = { status: "running" };
        return { id };
      },
    },
  };
  if (list) paseo.agents.list = async () => ({ entries: list.map((agent) => ({ agent })) });
  return { paseo, created, started, worktrees, commits, workspaces, projects, adopted };
}

export const field = (file: string, name: string) => readFileSync(file, "utf8").match(new RegExp(`^${name}: (.*)$`, "m"))?.[1];

// Moves the fixture's slice from `m1` (no hooks) to the first registered mission, keeping its state and spec.
export function underFirstMission(root: string) {
  const mission = QUICKPRESS_REA_MISSION;
  put(join(root, ".harness", "factory", "missions", mission, "mission.md"), "Outcome: one slice lands.\n");
  // This mission takes its seat models from its own pipeline.json.
  put(
    join(root, ".harness", "factory", "missions", mission, "pipeline.json"),
    JSON.stringify({ steps: { implement: { provider: "antigravity/gemini-helium", modeId: "full-access" } }, seats: {} }),
  );
  mkdirSync(join(sliceDir(root, mission, "s1"), ".."), { recursive: true });
  renameSync(sliceDir(root, "m1", "s1"), sliceDir(root, mission, "s1"));
  // The mission's REA gate would otherwise hold every non-scout slice.
  const spec = join(sliceDir(root, mission, "s1"), "spec.md");
  writeFileSync(spec, `${readFileSync(spec, "utf8")}\nNo REA scout.\n`);
  return sliceDir(root, mission, "s1");
}

// A build slice's story file and the worktree's state.md, as the loop steps leave them.
export function withStory(ctx: { root: string; worktree: string; stateFile: string }, story: string, marker: string, extra = "", file = join(ctx.root, "story.md")) {
  put(file, `---\ntitle: Widget\nstatus: todo\n${story}\n---\n\nAdd the widget.\n`);
  put(join(ctx.worktree, ".harness", "state.md"), `# S\n\n## Status\n${marker}\n${extra}`);
  writeFileSync(ctx.stateFile, readFileSync(ctx.stateFile, "utf8").replace("---\n", `---\nstory: ${file}\n`));
  return file;
}

export const sliceLabels = (step: string, round = "1") => ({
  kind: "factory-seat",
  seat: "builder",
  "factory-slice": "s1",
  "factory-mission": "m1",
  "loop-initiative": "m1",
  "loop-story": "s1",
  "loop-step": step,
  "loop-round": round,
});

export const cycles = (...done: boolean[]) => `\n## Cycles\n${done.map((d, i) => `- [${d ? "x" : " "}] Cycle ${i + 1} — part ${i + 1}`).join("\n")}\n`;

// Adoption: the manager names a story already in flight on a slice that is still in `spec`. `withStory` seeds `status: todo`, so
// a story that brings its own status has that line dropped.
export function adoptedStory(ctx: Parameters<typeof withStory>[0], story: string, marker: string, extra = "") {
  const file = withStory(ctx, story, marker, extra);
  if (/^status:/m.test(story)) writeFileSync(file, readFileSync(file, "utf8").replace("status: todo\n", ""));
  return file;
}

export const managerFile = (root: string) => join(root, ".harness", "factory", "manager.md");

// A slice in `test`, as the build left it: the story still says implementing, with the idle builder's agent on it.
// The QA seat (`q-1` when `qa` is set) writes its verdict on the worktree's `## Status`.
export function testSlice(verdict: string, qa = "q-1") {
  const ctx = setup(qa ? `agent: ${qa}
seat: qa` : "", "on", "test");
  const story = withStory(ctx, "step: implement\nround: 1\nagent: i-1\nstatus: implementing", verdict, cycles(true));
  writeFileSync(join(sliceDir(ctx.root, "m1", "s1"), "spec.md"), "Add the widget.\n\nChecks: `npm test` passes and the widget renders.\n");
  return { ctx, story };
}

export const writeProof = (root: string, text: string) => writeFileSync(join(sliceDir(root, "m1", "s1"), "proof.md"), text);

// A worktree that is a git repo with one commit; `commit` adds another and returns its sha.
export function gitWorktree(worktree: string) {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: worktree, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.email", "factory@example.test");
  git("config", "user.name", "Factory Test");
  git("config", "commit.gpgsign", "false");
  const commit = (message: string) => {
    git("commit", "-q", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  return { commit };
}

// A slice in `review`. Entering: the QA seat is gone and the story still says implement. Otherwise the reviewer (`r-1`) is
// on it, and `findings` is what sits under `## Review findings` when it wrote its marker.
export function reviewSlice(marker: string, { kind = "ship", entering = false, round = 1, reviewRound = 0, findings = "" } = {}) {
  const ctx = setup(`kind: ${kind}${entering ? "" : "\nagent: r-1\nseat: reviewer"}`, "on", "review");
  const story = entering
    ? withStory(ctx, `step: implement\nround: ${round}\nagent: i-1\nstatus: implementing`, marker, cycles(true))
    : withStory(ctx, `step: review\nround: ${round}\nagent: r-1\nstatus: reviewing${reviewRound ? `\nreview_round: ${reviewRound}` : ""}`, marker, `${cycles(true)}\n## Review findings\n${findings}\n`);
  return { ctx, story };
}

export const OPEN = "- [ ] blocking: server/x.ts:1 — wrong — fix it";

// Fakes for the ship phase's git and gh ports. `pr.current` is what `prStatus` reports; the spies record every call.
export function shipPorts(paseo: TickPaseo, current: PrStatus | null, opened: { number: number; url: string } | null = { number: 7, url: "https://example.test/pr/7" }) {
  const pr = { current };
  const spies = {
    opened: [] as { cwd: string; input: { id: string; branch: string; base: string; jira: boolean } }[],
    pushed: [] as { cwd: string; message: string }[],
    reports: [] as string[],
  };
  paseo.openPr = async (cwd, input) => {
    spies.opened.push({ cwd, input });
    return opened;
  };
  paseo.prStatus = async () => pr.current;
  paseo.failureReport = async (_cwd, failing) => {
    spies.reports.push(failing.map((check) => check.name).join(","));
    return `- ${failing.map((check) => check.name).join("\n- ")}\nlog: the widget test failed`;
  };
  paseo.push = async (cwd, message) => void spies.pushed.push({ cwd, message });
  return { ...spies, pr };
}

export const prAt = (state: PrStatus["state"], headSha = "abc", failing: PrStatus["failing"] = []): PrStatus => ({ state, number: 7, url: "https://example.test/pr/7", headSha, failing });

// A slice in `ship`: the reviewer is done and gone. With `pr` the PR is already open and `story` adds to the story's frontmatter.
export function shipSlice({ pr = "", story = "", marker = "review-done", jira = "" } = {}) {
  const ctx = setup(`kind: ship${pr ? `\npr: ${pr}` : ""}${jira ? `\njira: ${jira}` : ""}`, "on", "ship");
  const file = withStory(ctx, `step: review\nround: 1\nstatus: ${pr ? "pr-open" : "reviewing"}${story ? `\n${story}` : ""}`, marker, `${cycles(true)}\n## Review findings\n- [x] blocking: server/x.ts:1 — wrong — fixed\n`);
  return { ctx, story: file };
}

// A second slice beside setup's s1, in the same mission; `state` is its state.md frontmatter beyond the phase and run.
export function addSlice(root: string, id: string, state: string, phase = "spec") {
  const dir = sliceDir(root, "m1", id);
  put(join(dir, "spec.md"), `Do ${id}.\n`);
  put(join(dir, "state.md"), `---\nphase: ${phase}\nrun: on\n${state}\n---\n`);
  return join(dir, "state.md");
}

// A fake whose worktrees land in <cwd>/wt-<slug>, so two slices get two folders; the shared fake always makes made-wt.
export function perSlicePaseo(known: Parameters<typeof fakePaseo>[0] = {}) {
  const fake = fakePaseo(known);
  const slugs: string[] = [];
  const made = must(fake.paseo.host, "host").createStoryWorkspace;
  must(fake.paseo.host, "host").createStoryWorkspace = async (input) => {
    slugs.push(input.worktreeSlug);
    const workspace = await made(input);
    const directory = join(input.repoRoot, `wt-${input.worktreeSlug}`);
    mkdirSync(directory, { recursive: true });
    return { id: workspace.id, directory };
  };
  delete fake.paseo.steps;
  return { ...fake, slugs };
}

export const MERGED_AT = "2026-11-08T10:00:00Z";

export const merged = (): PrStatus => ({ ...prAt("merged"), mergedAt: MERGED_AT });
