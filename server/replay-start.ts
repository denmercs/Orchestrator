// Wiring for the memory replay: the real ports (Paseo, git, analyzer, judge, telemetry) and the corpus reader behind ⌘K.
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { AgentCreateConfig } from "../shared/agent-runner";
import { ARMS, type Arm, type ArmSpec, type CorpusRow, type Experiment } from "./replay";
import { installBrief } from "./brief-install";
import { readTelemetry, type TelemetryRow } from "./context-telemetry";
import type { ReplayPorts } from "./memory-replay";
import { haikuJudge } from "./replay-judge";
import { analyze } from "./repo-analyzer";
import { claudeOnlyStepConfig } from "./factory-manager";
import { KIT_SOURCE } from "../shared/pipeline";
import type { StepSkill } from "../shared/story-method";
import { installSkills, skillPaths } from "./skill-sources";
import { runPaseo } from "./orchestration";

type PaseoApi = PluginHandlerContext["paseo"];

const execFileAsync = promisify(execFile);
const git = (cwd: string, args: string[]) => execFileAsync("git", args, { cwd, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });

// The memory replay is the agent-memory initiative's experiment: when that initiative's initiative.md sets
// `models: claude`, the replayed Review runs on the same Claude model as the initiative's own Review step instead of
// the loop's default Review model (Cursor on this repo).
export const REPLAY_INITIATIVE = "agent-memory";
export function replayAgentConfig(root: string | null, fallback: () => Promise<AgentCreateConfig>): Promise<AgentCreateConfig> {
  const claude = claudeOnlyStepConfig("review", root, REPLAY_INITIATIVE);
  return claude ? Promise.resolve(claude) : fallback();
}

// The run a replay writes to when `.harness/replay/run-name` names none.
export const REPLAY_RUN = "run";

// The last `turn` or `turn.stopped` row for an agent in the telemetry file, or null. A failed replay agent's
// last turn is `turn.stopped`, and its result row still needs that turn's cost and explore count.
export async function lastTurn(agentId: string, rows: () => Promise<TelemetryRow[]> = readTelemetry): Promise<TelemetryRow | null> {
  const all = await rows();
  for (let i = all.length - 1; i >= 0; i--) {
    if (all[i].agentId === agentId && (all[i].event === "turn" || all[i].event === "turn.stopped")) return all[i];
  }
  return null;
}

export function realReplayPorts(getPaseo: () => PaseoApi | null, agentConfig: (paseo: PaseoApi) => Promise<AgentCreateConfig>): ReplayPorts {
  const paseo = () => {
    const api = getPaseo();
    if (!api) throw new Error("Paseo is not connected yet: run the replay from the command center.");
    return api;
  };
  return {
    paseo: {
      async createWorkspace({ title, directory }) {
        const created = await paseo().workspaces.create({ title, source: { kind: "directory", path: directory } });
        return { id: created.id };
      },
      createAgent: (workspaceId, input) => paseo().workspaces.ref(workspaceId).agents.create(input),
      archiveWorkspace: async (id) => void (await paseo().workspaces.archive(id)),
      // The plugin API has no cancel; archiving the agent ends its session, and its workspace is archived right after.
      cancelAgent: async (id) => void (await paseo().agents.ref(id).archive()),
      // The plugin API cannot remove projects, so this goes through the CLI.
      async forgetProject(directory) {
        const projects = JSON.parse(await runPaseo(["project", "ls", "--json"])) as { projectId: string; path: string }[];
        for (const project of projects.filter((p) => p.path === directory)) {
          await runPaseo(["project", "delete", project.projectId]);
        }
      },
    },
    async strays(run) {
      const listed = await paseo().agents.list({ filter: { includeArchived: false }, page: { limit: 200 } });
      return listed.entries
        .map((entry) => entry.agent)
        .filter((agent) => agent.labels?.kind === "memory-replay" && agent.labels["replay-run"] === run)
        .map((agent) => ({ agentId: agent.id, workspaceId: agent.workspaceId ?? null }));
    },
    git: {
      async addWorktree(root, dir, commit) {
        await git(root, ["worktree", "add", "--detach", dir, commit]);
      },
      async removeWorktree(root, dir) {
        await git(root, ["worktree", "remove", "--force", dir]).catch(() => undefined);
        await git(root, ["worktree", "prune"]).catch(() => undefined);
      },
      async changedPaths(root, base, commit) {
        const { stdout } = await git(root, ["diff", "--name-only", `${base}...${commit}`]);
        return stdout.split("\n").filter(Boolean);
      },
    },
    analyze: (root, opts) => analyze(root, opts),
    judge: haikuJudge(),
    telemetry: { lastTurn: (agentId) => lastTurn(agentId) },
    agentConfig: () => agentConfig(paseo()),
    installBrief,
    installSkill: (worktree, skill) => installKitSkill(worktree, skill),
  };
}

// Copies a kit skill into a replay worktree and returns what the prompt needs to name it. A skill the kit
// doesn't have throws, so the arm gets an error row instead of running without it.
export async function installKitSkill(worktree: string, skill: string): Promise<StepSkill> {
  const refs = [{ name: skill, source: KIT_SOURCE }];
  const warnings = await installSkills(worktree, refs, []);
  const [found] = await skillPaths(worktree, refs, []);
  if (!found?.path) throw new Error(`skill ${skill} could not be installed from the kit${warnings.length ? `: ${warnings.join("; ")}` : ""}`);
  return { name: skill, path: found.path };
}

export const corpusFile = (root: string) => join(root, ".harness", "replay", "corpus.jsonl");

export const costCapFile = (root: string) => join(root, ".harness", "replay", "cost-cap");

// The cap (US dollars) that `corpus.mjs --cap` left next to the corpus; undefined when absent or not a positive number.
export function readCostCap(root: string): number | undefined {
  try {
    const cap = Number(readFileSync(costCapFile(root), "utf8").trim());
    return Number.isFinite(cap) && cap > 0 ? cap : undefined;
  } catch {
    return undefined;
  }
}

export const runNameFile = (root: string) => join(root, ".harness", "replay", "run-name");

// The run named in `.harness/replay/run-name`, so a replay that measures something new gets its own folder.
// REPLAY_RUN when absent or empty; a name that is not one plain path segment throws.
export function readRunName(root: string): string {
  let name: string;
  try {
    name = readFileSync(runNameFile(root), "utf8").trim();
  } catch {
    return REPLAY_RUN;
  }
  if (!name) return REPLAY_RUN;
  if (!/^[A-Za-z0-9][\w.-]*$/.test(name)) throw new Error(`${runNameFile(root)}: "${name}" is not a plain folder name`);
  return name;
}

export const experimentFile = (root: string) => join(root, ".harness", "replay", "experiment.json");

const ARM_NAME = /^[^\s|:]+$/;
const METRIC_NAMES = ["caught", "wrongNew", "costMedian", "tokensMedian"];
const BRIEF_KINDS: string[] = ["facts", "facts+corrections"];

// The experiment in `.harness/replay/experiment.json`; undefined when absent. A file without a hypothesis or pass bar,
// without exactly two uniquely named arms, or with an arm name holding whitespace, `|` or `:` (they go into labels,
// pair keys and folder names) throws, so no run starts on a half-defined experiment.
export function readExperiment(root: string): Experiment | undefined {
  const file = experimentFile(root);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`${file}: not valid JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  const name = data.name;
  if (typeof name !== "string" || !/^[A-Za-z0-9][\w.-]*$/.test(name)) throw new Error(`${file}: name must be a plain folder name`);
  if (typeof data.hypothesis !== "string" || !data.hypothesis.trim()) throw new Error(`${file}: hypothesis is required`);
  if (!data.passBar || typeof data.passBar !== "object") throw new Error(`${file}: passBar is required`);
  const bar = data.passBar as Record<string, unknown>;
  if (!METRIC_NAMES.includes(bar.metric as string)) throw new Error(`${file}: passBar.metric must be one of ${METRIC_NAMES.join(", ")}`);
  if (bar.better !== "higher" && bar.better !== "lower") throw new Error(`${file}: passBar.better must be "higher" or "lower"`);
  if (typeof bar.minDelta !== "number" || !Number.isFinite(bar.minDelta)) throw new Error(`${file}: passBar.minDelta must be a finite number`);
  if (bar.minRounds !== undefined && !(typeof bar.minRounds === "number" && Number.isInteger(bar.minRounds) && bar.minRounds > 0)) throw new Error(`${file}: passBar.minRounds must be a positive integer`);
  if (!Array.isArray(data.arms) || data.arms.length !== 2) throw new Error(`${file}: an experiment has exactly two arms`);
  const arms = data.arms as ArmSpec[];
  const seen = new Set<string>();
  for (const arm of arms) {
    if (typeof arm?.name !== "string" || !ARM_NAME.test(arm.name)) throw new Error(`${file}: bad arm name ${JSON.stringify(arm?.name)} (no whitespace, "|" or ":")`);
    if (seen.has(arm.name)) throw new Error(`${file}: duplicate arm name ${arm.name}`);
    seen.add(arm.name);
    if (arm.brief !== undefined && !BRIEF_KINDS.includes(arm.brief)) throw new Error(`${file}: arm ${arm.name} brief must be one of ${BRIEF_KINDS.join(", ")}`);
  }
  return { name, hypothesis: data.hypothesis, passBar: data.passBar as Experiment["passBar"], arms };
}

export const armsFile = (root: string) => join(root, ".harness", "replay", "arms");

// The arms named in `.harness/replay/arms` (whitespace-separated), in ARMS order; undefined when absent or naming none.
// An unknown name throws, so a typo can't quietly drop an arm from the run.
export function readArms(root: string): Arm[] | undefined {
  let text: string;
  try {
    text = readFileSync(armsFile(root), "utf8");
  } catch {
    return undefined;
  }
  const names = text.split(/\s+/).filter(Boolean);
  const unknown = names.filter((n) => !(ARMS as string[]).includes(n));
  if (unknown.length) throw new Error(`${armsFile(root)}: unknown arm ${unknown.join(", ")} (known: ${ARMS.join(", ")})`);
  const arms = ARMS.filter((arm) => names.includes(arm));
  return arms.length ? arms : undefined;
}

// The corpus rows, keeping every failed round and the first `controls` control rounds (all of them when unset).
export function readCorpus(root: string, controls?: number): CorpusRow[] {
  const file = corpusFile(root);
  if (!existsSync(file)) {
    throw new Error(`No replay corpus at ${file}. Build it first: node docs/telemetry/agent-memory/corpus.mjs (run from ${root}).`);
  }
  const rows: CorpusRow[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line) as CorpusRow);
    } catch {
      // a torn line is skipped
    }
  }
  if (rows.length === 0) throw new Error(`The replay corpus ${file} has no rows.`);
  if (controls === undefined) return rows;
  let kept = 0;
  return rows.filter((row) => row.kind === "failed" || kept++ < controls);
}
