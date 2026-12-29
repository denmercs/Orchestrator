import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { dirsIn, frontmatter, initiativesDir, readStoryFiles } from "./harness-layout";
import { createCliInitiativeLoop, storiesOf as initiativeStories } from "./headless-runner";
import { initiativeAt, realDistillMemory, realRefreshMemory, realSeedMemory } from "./initiative-loop";
import { readSection, writeMarker } from "../shared/story-method";
import { prStatus } from "./pr-checks";
import { mcpLoopHost, type StepHandout } from "./loop-host-mcp";
import { SUPERVISED, readText, stateFile, STEP_ANSWERS, STEP_DONE } from "./initiative-loop/common";

// The initiative loop for an IDE agent (see docs/context/loop.md "Loop MCP server"): the engine decides the order
// and the gates; the IDE's agent is the step runner, one prompt at a time through next_step and record_marker.

export type LoopMcpOptions = {
  repo: string;
  // The folder `.orchestrator/` state lives under.
  home?: string;
  // Where story worktrees go (default <home>/.orchestrator/worktrees).
  worktrees?: string;
  // Seeds a repo that has no memory; default the real analyzer, a test swaps a no-op.
  seedMemory?: typeof realSeedMemory;
  // Re-seed and re-check memory when a story merges; default the real ones, a test swaps spies.
  refreshMemory?: typeof realRefreshMemory;
  distillMemory?: typeof realDistillMemory;
};

export type StoryStatus = { id: string; title: string; status: string; step?: string };
export type PhaseStatus = { phase: string; title: string; stories: StoryStatus[] };
// What next_step answers: a step to run in a worktree, or why there is none (a gate, or nothing left).
export type NextStep =
  | { story: string; step: string; worktree: string; prompt: string }
  | { message: string };

export type RecordedMarker = { story: string; step: string; marker: string; status: string };

export type OpenedPr = { story: string; pr: number; url: string };

export type InitiativeStatus = { slug: string; loop: string; phases: PhaseStatus[] };

export function createLoopMcp(options: LoopMcpOptions) {
  const repo = resolve(options.repo);
  const state = join(options.home ?? homedir(), ".orchestrator");
  // State files are this repo's own, so two repos never share a queue or a registry.
  const key = createHash("sha1").update(repo).digest("hex").slice(0, 12);
  const mcp = mcpLoopHost({ sessionsFile: join(state, `mcp-sessions-${key}.json`), worktreesDir: options.worktrees ?? join(state, "worktrees") });
  const registry = join(state, `mcp-loops-${key}.json`);
  mkdirSync(state, { recursive: true });
  writeFileSync(registry, JSON.stringify([repo]), "utf8");
  const loop = createCliInitiativeLoop({}, registry, options.seedMemory ?? realSeedMemory, options.refreshMemory ?? realRefreshMemory, options.distillMemory ?? realDistillMemory);

  const slugs = () => dirsIn(initiativesDir(repo)).filter((slug) => existsSync(join(initiativesDir(repo), slug, "initiative.md")));
  const loopFlag = (slug: string) => frontmatter(readText(join(initiativesDir(repo), slug, "initiative.md"))).loop ?? "off";

  // The initiatives a tool acts on: the named one, else every loop-on one, else the repo's only one.
  const targets = (initiative?: string) => {
    if (initiative) return [initiativeAt(repo, initiative).slug];
    const on = slugs().filter((slug) => loopFlag(slug) === "on");
    if (on.length) return on;
    const all = slugs();
    if (all.length === 1) return all;
    throw new Error(all.length ? "Name an initiative: several exist and none has the loop on." : `No initiative in ${repo}.`);
  };

  // Start each target once per process, then tick, so supervision, CI watch and merges move on with no Paseo.
  const started = new Set<string>();
  const sync = async (initiative?: string) => {
    const list = targets(initiative);
    for (const slug of list) {
      if (started.has(slug)) continue;
      const result = await loop.start(mcp.host, { repo, initiative: slug });
      if (!result.ok) throw new Error(result.error ?? "The loop could not start");
      started.add(slug);
    }
    await loop.tick();
    return list;
  };

  const storiesOf = (slug: string) => initiativeStories(initiativeAt(repo, slug));

  const phasesOf = (slug: string): PhaseStatus[] => {
    const root = join(initiativesDir(repo), slug, "phases");
    return dirsIn(root).map((name) => {
      const meta = frontmatter(readText(join(root, name, "phase.md")));
      return {
        phase: meta.phase ?? name,
        title: meta.title ?? name,
        stories: readStoryFiles(join(root, name)).map((story) => ({
          id: story.id,
          title: story.meta.title ?? "",
          status: story.meta.status || "todo",
          ...(story.meta.step ? { step: story.meta.step } : {}),
        })),
      };
    });
  };

  return {
    repo,
    loop,
    mcp,
    sync,
    sessionsFile: mcp.sessionsFile,
    async loopStatus(input: { initiative?: string } = {}): Promise<{ initiatives: InitiativeStatus[] }> {
      const list = await sync(input.initiative);
      return { initiatives: list.map((slug) => ({ slug, loop: loopFlag(slug), phases: phasesOf(slug) })) };
    },
    // The IDE agent's turn end: writes the marker into the story's state file, then lets the engine reconcile it.
    async recordMarker(input: { marker?: string; story?: string; initiative?: string }): Promise<RecordedMarker> {
      const list = await sync(input.initiative);
      const wanted = (input.marker ?? "").trim().toLowerCase();
      // A step handed out, or a plan waiting for approval: the human's yes arrives as plan-done on the idle session.
      const running = list
        .flatMap(storiesOf)
        .filter(
          (story) =>
            story.meta.agent &&
            (mcp.handedOut(story.meta.agent) || (story.meta.status === "awaiting-approval" && wanted === "plan-done")) &&
            (!input.story || story.id === input.story),
        );
      if (running.length === 0) throw new Error(input.story ? `${input.story} has no step handed out.` : "No step is handed out; call next_step first.");
      if (running.length > 1) throw new Error(`Several steps are handed out (${running.map((story) => story.id).join(", ")}); name the story.`);
      const [story] = running;
      const worktree = story.meta.worktree;
      const step = story.meta.step ?? "";
      const marker = (input.marker ?? "").trim().toLowerCase();
      const answers = STEP_ANSWERS[step] ?? STEP_DONE[step] ?? [];
      const file = stateFile(worktree);
      const state = readText(file);
      if (marker && !answers.includes(marker)) {
        throw new Error(`${marker} is not an answer to the ${step} step. Use ${answers.join(" or ") || "no marker"}.`);
      }
      // No marker ends the Plan turn: the plan waits for approval, so it must exist.
      if (!marker && (step !== "plan" || !readSection(state, "Plan").trim())) {
        throw new Error(step === "plan" ? "Write the plan under `## Plan` in .harness/state.md before ending the turn." : `The ${step} step needs one of: ${answers.join(", ")}.`);
      }
      if (marker) writeFileSync(file, writeMarker(state, marker), "utf8");
      await loop.onTurnEnded(mcp.host, mcp.complete(story.meta.agent));
      return { story: story.id, step, marker, status: frontmatter(readText(story.path)).status ?? "" };
    },

    // The engine opens the PR itself after a clean Review; this returns it, or retries a story blocked at the PR step.
    async openPr(input: { story?: string; initiative?: string } = {}): Promise<OpenedPr> {
      const list = await sync(input.initiative);
      const found = list.flatMap((slug) => storiesOf(slug).map((story) => ({ slug, story }))).filter(({ story }) => (input.story ? story.id === input.story : story.meta.status === "pr-open" || story.meta.block_kind === "pr"));
      if (found.length === 0) throw new Error(input.story ? `${input.story} was not found.` : "No story is at the PR step.");
      if (found.length > 1) throw new Error(`Several stories are at the PR step (${found.map(({ story }) => story.id).join(", ")}); name the story.`);
      let { slug, story } = found[0];
      if (story.meta.status === "blocked" && story.meta.block_kind === "pr") {
        await loop.reopen({ repo, initiative: slug, storyId: story.id });
        await sync(slug);
        story = storiesOf(slug).find((item) => item.id === story.id) ?? story;
      }
      if (story.meta.status !== "pr-open" || !story.meta.pr) {
        throw new Error(`${story.id} has no PR: it is ${story.meta.status || "todo"}${story.meta.step ? ` at ${story.meta.step}` : ""}, and Review has not passed.`);
      }
      const status = await prStatus(story.meta.worktree, story.meta.pr);
      return { story: story.id, pr: Number(story.meta.pr), url: status?.url ?? "" };
    },

    async nextStep(input: { initiative?: string } = {}): Promise<NextStep> {
      const list = await sync(input.initiative);
      const asStep = (given: StepHandout): NextStep => ({
        story: given.labels["loop-story"] ?? "",
        step: given.labels["loop-step"] ?? "",
        worktree: given.cwd,
        prompt: given.prompt,
      });
      const fresh = mcp.take();
      if (fresh) return asStep(fresh);
      const stories = list.flatMap(storiesOf);
      // A step handed out and not yet recorded: the same one again, never a new one.
      for (const story of stories) {
        const again = SUPERVISED.has(story.meta.status ?? "") && story.meta.agent ? mcp.handedOut(story.meta.agent) : null;
        if (again) return asStep(again);
      }
      const waiting = stories.find((story) => story.meta.status === "awaiting-approval");
      if (waiting) return { message: `${waiting.id}: waiting for plan approval. Ask the human to approve the plan, then call record_marker with plan-done.` };
      const blocked = stories.find((story) => story.meta.status === "blocked");
      if (blocked) return { message: `${blocked.id}: blocked: ${blocked.meta.blocked_reason || "no reason recorded"}` };
      const open = stories.find((story) => story.meta.status === "pr-open");
      if (open) return { message: `${open.id}: waiting for merge${open.meta.pr ? ` of PR ${open.meta.pr}` : ""}.` };
      return { message: "Nothing to do: no story is ready." };
    },
  };
}

export const MCP_USAGE = `Usage: orchestrator mcp [--repo <dir>] [--worktrees <dir>]

Serves the initiative loop to an IDE agent over stdio (MCP). Tools: loop_status, next_step,
record_marker, open_pr. The loop engine decides the order and the gates; the agent runs each step.
Use one host per initiative: do not run this and the Paseo plugin or \`orchestrator loop\` on the same one.

  --repo <dir>        the repo (default: the current folder)
  --worktrees <dir>   where story worktrees go (default ~/.orchestrator/worktrees)
  --help              this text`;

// The flags after `mcp`. An unknown flag or a missing value throws.
export function parseMcpArgs(argv: string[], cwd = process.cwd()): { repo: string; worktrees?: string; help: boolean } {
  const args: { repo: string; worktrees?: string; help: boolean } = { repo: cwd, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--help" || flag === "-h") args.help = true;
    else if (flag === "--repo" || flag === "--worktrees") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value`);
      i += 1;
      if (flag === "--repo") args.repo = resolve(cwd, value);
      else args.worktrees = resolve(cwd, value);
    } else throw new Error(`Unknown flag ${flag}`);
  }
  return args;
}

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

const text = (value: string, isError = false) => ({ content: [{ type: "text" as const, text: value }], ...(isError ? { isError: true } : {}) });

// One tool per function; a failure comes back as an error result the agent can read, not a protocol error.
export function createLoopMcpServer(mcp: ReturnType<typeof createLoopMcp>): McpServer {
  const server = new McpServer({ name: "orchestrator-loop", version });
  const initiative = z.string().optional().describe("The initiative slug; omit to use every loop-on initiative in the repo.");
  const story = z.string().optional().describe("The story id; omit when one step is handed out.");
  const run = (work: () => Promise<string>) => async () => {
    try {
      return text(await work());
    } catch (error) {
      return text(error instanceof Error ? error.message : String(error), true);
    }
  };
  server.registerTool("loop_status", { description: "List the initiatives, phases and story statuses of the repo.", inputSchema: { initiative } }, (input) =>
    run(async () => JSON.stringify(await mcp.loopStatus(input), null, 2))(),
  );
  server.registerTool(
    "next_step",
    { description: "Get the next step to run: the story, step, worktree and prompt. Work only in that worktree. Says why when there is none (waiting for plan approval, waiting for merge, blocked).", inputSchema: { initiative } },
    (input) =>
      run(async () => {
        const next = await mcp.nextStep(input);
        return "prompt" in next ? `Story ${next.story}, step ${next.step}.\nWork only in ${next.worktree}.\n\n${next.prompt}` : next.message;
      })(),
  );
  server.registerTool(
    "record_marker",
    {
      description: "End the step you were handed: write its marker (such as plan-done, implement-done, review-done). On a Plan step with the plan written, leave the marker out to ask for approval.",
      inputSchema: { marker: z.string().optional().describe("The step's marker; omit only to end a Plan turn."), story, initiative },
    },
    (input) => run(async () => JSON.stringify(await mcp.recordMarker(input)))(),
  );
  server.registerTool(
    "open_pr",
    { description: "Return the story's open pull request. The loop opens it after a clean Review; a story blocked at the PR step is retried.", inputSchema: { story, initiative } },
    (input) => run(async () => JSON.stringify(await mcp.openPr(input)))(),
  );
  return server;
}

// Entry point for `orchestrator mcp`: serve over stdio. stdout carries only protocol.
export async function serveLoopMcp(options: LoopMcpOptions): Promise<void> {
  await createLoopMcpServer(createLoopMcp(options)).connect(new StdioServerTransport());
}
