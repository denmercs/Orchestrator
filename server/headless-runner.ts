import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { STEP_TIER } from "../shared/agent-profiles";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { REPO_PIPELINE_FILE, parseRepoPipeline } from "../shared/repo-pipeline";
import { parseCliModel, type AgentCli, type AgentCliId } from "./agent-clis";
import { APPROVE_MESSAGE } from "./gate-actions";
import { readStoryFiles } from "./harness-layout";
import { createInitiativeLoop, initiativeAt, realCaptureCorrections, realDistillMemory, realRefreshMemory, realSeedMemory } from "./initiative-loop";
import { SUPERVISED } from "./initiative-loop/common";
import { cliLoopHost, type CliRoles } from "./loop-host-cli";

// The loop with no Paseo: `orchestrator loop` runs the initiative loop over agent CLIs (server/loop-host-cli.ts).

export type LoopArgs = {
  repo: string;
  initiative?: string;
  // Both roles, when --deep / --fast are absent.
  agent?: string;
  deep?: string;
  fast?: string;
  // The story whose plan to approve.
  approve?: string;
  // Seconds between loop ticks.
  every: number;
  untilIdle: boolean;
  worktrees?: string;
  help: boolean;
};

export const LOOP_USAGE = `Usage: orchestrator loop --initiative <slug> [options]

Runs the initiative loop in this repo with agent CLIs and no Paseo. It drives every loop-on
initiative in the repo, not only --initiative.

  --repo <dir>          the repo (default: the current folder)
  --initiative <slug>   the initiative to run
  --agent <cli[/model]> the agent for deep and fast steps
  --deep <cli[/model]>  the agent for Plan and Review
  --fast <cli[/model]>  the agent for Implement
  --approve <story id>  approve that story's plan
  --every <seconds>     seconds between ticks (default 30)
  --until-idle          exit once nothing runs and every story waits on you or GitHub
  --worktrees <dir>     where story worktrees go (default ~/.orchestrator/worktrees)
  --help                this text

--deep, --fast and --agent beat "hosts.cli" in ${REPO_PIPELINE_FILE}.

For an IDE agent instead of agent CLIs: orchestrator mcp --help`;

const VALUE_FLAGS: Record<string, "repo" | "initiative" | "agent" | "deep" | "fast" | "approve" | "every" | "worktrees"> = {
  "--repo": "repo",
  "--initiative": "initiative",
  "--agent": "agent",
  "--deep": "deep",
  "--fast": "fast",
  "--approve": "approve",
  "--every": "every",
  "--worktrees": "worktrees",
};

// The flags after `loop`. An unknown flag, a missing value or a bad number throws.
export function parseLoopArgs(argv: string[], cwd = process.cwd()): LoopArgs {
  const args: LoopArgs = { repo: cwd, every: 30, untilIdle: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--until-idle") args.untilIdle = true;
    else if (flag === "--help" || flag === "-h") args.help = true;
    else if (flag in VALUE_FLAGS) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value`);
      i += 1;
      const key = VALUE_FLAGS[flag];
      if (key === "every") {
        const seconds = Number(value);
        if (!Number.isFinite(seconds) || seconds < 0) throw new Error(`--every needs a number of seconds, got "${value}"`);
        args.every = seconds;
      } else if (key === "repo") args.repo = resolve(cwd, value);
      else args[key] = value;
    } else throw new Error(`Unknown flag ${flag}`);
  }
  return args;
}

export type HeadlessOptions = LoopArgs & {
  // The folder `.orchestrator/` state (sessions, the loop registry, default worktrees) lives under.
  home?: string;
  // Status lines for the person running it.
  log?: (line: string) => void;
  // Stops the run, as Ctrl-C does.
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  // The CLI table; a test swaps rows for a fake CLI.
  clis?: Record<AgentCliId, AgentCli>;
  // Called after the loop starts, the approval is sent and each turn end is handled; a test reads the story there.
  observe?: (what: "start" | "approve" | "turn") => void | Promise<void>;
  // Seeds a repo that has no memory; default the real analyzer, a test swaps a spy or a no-op.
  seedMemory?: typeof realSeedMemory;
  // Re-seed and re-check memory when a story merges; default the real ones, a test swaps spies.
  refreshMemory?: typeof realRefreshMemory;
  distillMemory?: typeof realDistillMemory;
};

// The CLI roles: `hosts.cli` from the repo's pipeline file, then the flags over it.
export function cliRoles(args: Pick<LoopArgs, "repo" | "agent" | "deep" | "fast">): CliRoles {
  const file = join(args.repo, REPO_PIPELINE_FILE);
  const fromFile = existsSync(file) ? parseRepoPipeline(readFileSync(file, "utf8")).override?.hosts?.cli : undefined;
  const roles: CliRoles = { ...fromFile };
  const deep = args.deep ?? args.agent;
  const fast = args.fast ?? args.agent;
  if (deep) roles.deep = deep;
  if (fast) roles.fast = fast;
  for (const spec of [roles.deep, roles.fast]) {
    if (spec && !parseCliModel(spec)) throw new Error(`Unknown agent CLI "${spec}"`);
  }
  return roles;
}

// The initiative loop over a repo registry of its own, with each step's CLI as its provider.
// A host-agnostic setup: the MCP server (server/loop-mcp.ts) builds its loop the same way.
export function createCliInitiativeLoop(roles: CliRoles, registry: string, seedMemory: typeof realSeedMemory,
  refreshMemory: typeof realRefreshMemory,
  distillMemory: typeof realDistillMemory,
) {
  return createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    // The role's CLI is the provider; the host reads it when a step has no role set.
    async (_host, step) => {
      const tier = STEP_TIER[step];
      const spec = (tier ? roles[tier] : undefined) ?? roles.deep ?? roles.fast;
      return { ...FALLBACK_AGENT_CONFIG, ...(spec ? { provider: spec } : {}) };
    },
    async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    registry,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    seedMemory,
    realCaptureCorrections,
    refreshMemory,
    distillMemory,
  );
}

// The stories of an initiative, across its phases.
export const storiesOf = (init: ReturnType<typeof initiativeAt>) => {
  const phases = join(init.dir, "phases");
  return existsSync(phases) ? readdirSync(phases).flatMap((name) => readStoryFiles(join(phases, name))) : [];
};

// Runs the loop until aborted, or with `untilIdle` until nothing runs and no story is in a step the loop drives.
export async function runHeadless(options: HeadlessOptions): Promise<void> {
  const home = options.home ?? homedir();
  const log = options.log ?? (() => {});
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  if (!options.initiative) throw new Error("--initiative is required");
  const repo = resolve(options.repo);
  const init = initiativeAt(repo, options.initiative);
  const roles = cliRoles({ ...options, repo });
  const state = join(home, ".orchestrator");
  // State files are this repo's own, so two runners (two repos, two terminals) never touch each other's.
  const key = createHash("sha1").update(repo).digest("hex").slice(0, 12);
  const { host, poll, running } = cliLoopHost({
    roles,
    sessionsFile: join(state, `headless-sessions-${key}.json`),
    worktreesDir: options.worktrees ?? join(state, "worktrees"),
    ...(options.clis ? { clis: options.clis } : {}),
  });
  // This run's own registry, holding only this repo, so its tick never sweeps a repo another run or Paseo started.
  // The tick still drives every loop-on initiative in the repo, not only --initiative.
  const registry = join(state, `headless-loops-${key}.json`);
  mkdirSync(state, { recursive: true });
  writeFileSync(registry, JSON.stringify([repo]), "utf8");
  const loop = createCliInitiativeLoop(roles, registry, options.seedMemory ?? realSeedMemory, options.refreshMemory ?? realRefreshMemory, options.distillMemory ?? realDistillMemory);

  const seen = new Map<string, string>();
  const report = () => {
    for (const story of storiesOf(init)) {
      const line = [story.meta.status, story.meta.step].filter(Boolean).join(" · ");
      if (seen.get(story.id) !== line) {
        seen.set(story.id, line);
        log(`${story.id}: ${line}`);
      }
    }
  };

  const started = await loop.start(host, { repo, initiative: options.initiative });
  if (!started.ok) throw new Error(started.error ?? "The loop could not start");
  log(`Loop on for ${options.initiative}. ${started.started.length ? `Started ${started.started.map((item) => item.story).join(", ")}.` : started.reason}`);
  report();
  await options.observe?.("start");

  if (options.approve) {
    const story = storiesOf(init).find((item) => item.id === options.approve);
    if (story?.meta.status !== "awaiting-approval" || !story.meta.agent) {
      throw new Error(`Story ${options.approve} is not waiting for plan approval (status: ${story?.meta.status ?? "not found"}).`);
    }
    await host.sendToStep(story.meta.agent, APPROVE_MESSAGE);
    log(`Approved the plan for ${story.id}.`);
    await options.observe?.("approve");
  }

  const drain = async () => {
    for (const event of poll()) {
      await loop.onTurnEnded(host, event);
      report();
      await options.observe?.("turn");
    }
  };
  // Nothing runs and no story is in a step the loop drives: what is left waits on you or GitHub.
  const idle = () => running() === 0 && storiesOf(init).every((story) => !SUPERVISED.has(story.meta.status ?? ""));
  const pollMs = Math.max(10, Math.min(1000, options.every * 1000));
  let lastTick = Number.NEGATIVE_INFINITY;
  while (!options.signal?.aborted) {
    await drain();
    if (Date.now() - lastTick >= options.every * 1000) {
      lastTick = Date.now();
      await loop.tick();
      report();
      await drain();
    }
    if (options.untilIdle && idle()) {
      log("Idle: nothing is running, and what is left waits on you or GitHub.");
      return;
    }
    await sleep(pollMs);
  }
  log("Stopped.");
}
