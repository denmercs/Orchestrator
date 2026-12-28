import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import {
  claudeStepConfig,
  materializeProfile,
  pickProfile,
  productStepConfig,
  profilesFromConfigGet,
  type AgentCreateConfig,
} from "../shared/agent-runner";
import { createAgentInFolder, type FolderAgentPaseo } from "../shared/folder-agent";
import { missionManagerModels, missionStepModel } from "./mission-models";
import type { LoopStep } from "../shared/story-method";
import type { VoiceRequest } from "../shared/voice/voice-session";
import type { Factory } from "../shared/factory";
import { factoryDir, readFactory } from "./factory-layout";
import { frontmatter, initiativesDir, writeFrontmatter } from "./harness-layout";

export const HEARTHPLAY_E4_MISSION = "hearthplay-e4";
export const WISCODES_QUICKPRESS_MISSION = "wiscodes-quickpress";

// QuickPress factory: honor mission `pipeline.json` when configured; otherwise Antigravity Claude Opus 5.5 for Plan,
// Gemini 4 Neon for Review, Gemini Helium for everything else.
export async function wiscodesQuickpressStepConfig(
  step: LoopStep,
  mission: string | undefined,
  profilesPort: { config: { get(): Promise<unknown> } },
  fallback: () => Promise<AgentCreateConfig>,
  factoryRoot?: string,
): Promise<AgentCreateConfig> {
  if (mission !== WISCODES_QUICKPRESS_MISSION) return fallback();
  let profiles: ReturnType<typeof profilesFromConfigGet> = [];
  try {
    profiles = profilesFromConfigGet(await profilesPort.config.get());
  } catch {
    // fall through to explicit Antigravity model config
  }
  if (factoryRoot) {
    const configured = missionStepModel(factoryRoot, mission, step, profiles);
    if (configured && "config" in configured) return configured.config;
  }
  const target =
    step === "plan"
      ? "claude-opus-5-5"
      : step === "review"
        ? "gemini-4-neon"
        : step === "implement" || step === "fix" || step === "diagnose"
          ? "gemini-helium"
          : null;
  if (!target) return fallback();
  const match = profiles.find((item) => item.provider === "antigravity" && item.model === target);
  if (match) return materializeProfile(match);
  return { provider: `antigravity/${target}`, modeId: "full-access", thinkingOptionId: "medium" };
}

export async function missionFactoryStepConfig(
  step: LoopStep,
  mission: string | undefined,
  profilesPort: { config: { get(): Promise<unknown> } },
  fallback: () => Promise<AgentCreateConfig>,
  factoryRoot?: string,
): Promise<AgentCreateConfig> {
  return wiscodesQuickpressStepConfig(
    step,
    mission,
    profilesPort,
    () => hearthplayStepConfig(step, mission, profilesPort, fallback),
    factoryRoot,
  );
}

// Hearthplay factory slices are product repos: Plan on Cursor Opus, Review and Diagnose on Grok, build steps on Composer.
export async function hearthplayStepConfig(
  step: LoopStep,
  mission: string | undefined,
  profilesPort: { config: { get(): Promise<unknown> } },
  fallback: () => Promise<AgentCreateConfig>,
): Promise<AgentCreateConfig> {
  if (mission !== HEARTHPLAY_E4_MISSION) return fallback();
  try {
    const profiles = profilesFromConfigGet(await profilesPort.config.get());
    const forced = productStepConfig(step, profiles);
    if (forced) return forced;
    const composer = pickProfile(profiles, "Business - Coder") ?? profiles.find((item) => item.model === "composer-2.5");
    if (composer) return materializeProfile(composer);
  } catch {
    // Fall through to explicit Cursor providers.
  }
  if (step === "plan") return { provider: "cursor/claude-opus-5-5" };
  if (step === "review" || step === "diagnose") return { provider: "cursor/grok-4.7" };
  return { provider: "cursor/composer-2.5" };
}

// Initiative-loop and Story-pipeline steps on this repo (package @denmercs/orchestrator) run on Claude: Opus plans,
// diagnoses and reviews, Sonnet implements, Haiku fixes CI (the daemon's Claude profiles for those tiers when it has
// them). Den, 2026-12-16: Cursor ran them from 2026-11-19 until the memory replay used up its plan; Cursor stays for
// other repos' defaults.
export async function orchestratorStepConfig(
  step: LoopStep,
  root: string,
  profilesPort: { config: { get(): Promise<unknown> } },
  fallback: AgentCreateConfig,
): Promise<AgentCreateConfig> {
  if (!isOrchestratorRepo(root)) return fallback;
  try {
    const profiled = claudeStepConfig(step, profilesFromConfigGet(await profilesPort.config.get()));
    if (profiled) return profiled;
  } catch {
    // no profiles: use the fixed Claude models below
  }
  const model = CLAUDE_ONLY_STEP_MODELS[step];
  return model ? { provider: `claude/${model}`, modeId: "auto" } : fallback;
}

// The Claude model each loop step runs on for an initiative whose initiative.md sets `models: claude`: Opus plans,
// diagnoses and reviews, Sonnet implements, Haiku fixes CI. The PR step starts no agent. Never Cursor.
export const CLAUDE_ONLY_STEP_MODELS: Partial<Record<LoopStep, string>> = {
  plan: "claude-opus-5-5",
  diagnose: "claude-opus-5-5",
  review: "claude-opus-5-5",
  implement: "claude-sonnet-5-5",
  fix: "claude-haiku-5-5",
};

const INITIATIVE_SLUG = /^[a-z0-9][a-z0-9-]*$/;

// True when the initiative's initiative.md frontmatter has `models: claude`.
export function claudeOnlyInitiative(repo: string | null | undefined, slug: string | null | undefined): boolean {
  if (!repo || !slug || !INITIATIVE_SLUG.test(slug)) return false;
  const file = join(initiativesDir(repo), slug, "initiative.md");
  if (!existsSync(file)) return false;
  return frontmatter(readFileSync(file, "utf8")).models?.toLowerCase() === "claude";
}

// The step's Claude config when the initiative opts into `models: claude`; null otherwise (or for the PR step), so
// the caller keeps the config it already had. It wins over pipeline phases, product defaults and Orchestrator's Cursor.
export function claudeOnlyStepConfig(
  step: LoopStep,
  repo: string | null | undefined,
  slug: string | null | undefined,
): AgentCreateConfig | null {
  const model = CLAUDE_ONLY_STEP_MODELS[step];
  if (!model || !claudeOnlyInitiative(repo, slug)) return null;
  return { provider: `claude/${model}`, modeId: "auto" };
}

// Env marker the factory puts on the manager session it creates; the agent.create hook looks for it.
export const FACTORY_MANAGER_ENV = "ORCHESTRATOR_FACTORY_MANAGER";

// The tag on every line the factory's own code steers to the manager, so it can tell those from the human's words.
export const SYSTEM_TAG = "[system]";

// The manager's system prompt: its role, then the three limits the factory plan sets for it.
export const MANAGER_PROMPT = [
  "Factory manager:",
  "You are the factory manager. You talk to the human, write the factory files under `.harness/factory/`, and report status.",
  `Lines starting with ${SYSTEM_TAG} come from the factory's own code, not the human.`,
  "Event-driven waiting:",
  "- Rely on finish notifications (`notifyOnFinish: true` / wait for wakeup) instead of repeated `schedule` polling loops or `get_agent_status` checks.",
  "- Pass `notifyOnFinish: false` on status/FYI messages that do not need a reply, to avoid wake-up echo loops.",
  "- Do not send empty acknowledgment replies (e.g. 'standing by' / 'copy that') when no state changed.",
  "Limits:",
  "- You do not edit product code.",
  "- You do not tell a worker to rewrite `culture.md` or seat notes.",
  "- You do not treat another agent's approval as permission to merge.",
].join("\n");

// A request marked with FACTORY_MANAGER_ENV gets the manager prompt appended to its system prompt. Any other request
// comes back as the same object.
export function applyFactoryManager<T extends VoiceRequest>(request: T): T {
  if (request.env?.[FACTORY_MANAGER_ENV] !== "1") {
    return request;
  }
  const { systemPrompt } = request.config;
  return { ...request, config: { ...request.config, systemPrompt: systemPrompt ? `${systemPrompt}\n\n${MANAGER_PROMPT}` : MANAGER_PROMPT } };
}

// The models the manager runs on, in order: the create falls through to the next when one fails (provider missing or
// signed out). The client wants config.provider as "provider/model", like `materializeProfile` builds it. The Claude
// one runs in auto mode, so the router's default target never stops to ask permission on a voice steer.
export const MANAGER_MODELS = [
  { provider: "claude/claude-opus-5-5", modeId: "auto" },
  { provider: "cursor/grok-4.7" },
];

// The Sulti session's list (Sulti is created when a router has no target, and it is the one the human talks to), so
// it runs on Sonnet, else Composer, not on the deep model the seats start on. Sonnet runs in auto mode like the list above.
export const MANAGER_SESSION_MODELS = [
  { provider: "claude/claude-sonnet-5-5", modeId: "auto" },
  { provider: "cursor/composer-2.5" },
];

// Every repo's factory manager runs on Cursor Composer, this repo's included. MANAGER_SESSION_MODELS is Sulti's list only.
export const REPO_MANAGER_MODELS = [{ provider: "cursor/composer-2.5" }];

// A factory manager never runs on Sonnet: not from a default, not from manager.md's `model`, not by adopting a stray one.
export const bannedManagerModel = (model: string | null | undefined) => /sonnet/i.test(model ?? "");

// Seat creates on other repos' slices: Composer for every role (or a named Cursor profile), Grok deep as fallback.
export const REPO_SEAT_FALLBACKS = [{ provider: "cursor/grok-4.7" }] as const;
export const REPO_SEAT_MODELS = [{ provider: "cursor/composer-2.5" }, ...REPO_SEAT_FALLBACKS] as const;

// The repo a slice's seats run in: its worktree checkout (git toplevel or package.json there), else the factory home.
export function sliceRepoRoot(worktree: string, factoryHome: string): string {
  if (worktree && existsSync(worktree)) {
    try {
      const top = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: worktree, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (top) return top;
    } catch {
      // not a git checkout
    }
    if (existsSync(join(worktree, "package.json"))) return worktree;
    try {
      const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
        cwd: worktree,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (common) return join(isAbsolute(common) ? common : join(worktree, common), "..");
    } catch {
      // no git metadata
    }
  }
  return factoryHome;
}

// True when root is a checkout of this repo (any worktree), by its package name.
export function isOrchestratorRepo(root: string): boolean {
  try {
    return JSON.parse(readFileSync(join(root, "package.json"), "utf8")).name === "@denmercs/orchestrator";
  } catch {
    return false;
  }
}

// True for the gihimo product repo (by package name, or path basename when package.json is missing).
export function isGihimoRepo(root: string): boolean {
  try {
    if (JSON.parse(readFileSync(join(root, "package.json"), "utf8")).name === "gihimo") return true;
  } catch {
    // fall through to basename
  }
  return basename(root) === "gihimo";
}

// Product repos default Plan to Cursor Opus and Review to Grok; Orchestrator and gihimo keep their own rules.
export function usesProductPlanReviewDefaults(root: string): boolean {
  return !isOrchestratorRepo(root) && !isGihimoRepo(root);
}

// Loop and Story steps: the initiative repo root when it has a package.json, else the worktree checkout.
export function loopRepoRoot(worktree: string | null, loopRepo: string | null | undefined): string {
  if (loopRepo && existsSync(join(loopRepo, "package.json"))) return loopRepo;
  if (worktree) return sliceRepoRoot(worktree, loopRepo ?? worktree);
  return loopRepo ?? "";
}

// A manager's session title: the factory icon, then the repo it manages, so it stands apart from the 🔁 seats in the
// sidebar. A mission's own manager names the mission's `repo` when set (else the factory root), then the mission.
export function managerTitle(root: string, mission?: string): string {
  const repo = (mission && readFactory(root).missions.find((item) => item.id === mission)?.repo.trim()) || root;
  return `🏭 ${basename(repo.replace(/[\\/]+$/, ""))} · manager${mission ? ` (${mission})` : ""}`;
}

// The models a factory manager is created on: manager.md's `model` (`provider/model`), then the entries of `defaults` from
// that provider only, so a run stays on one provider; `defaults` as they are when it names none. A Claude model runs in
// auto mode, so the manager never stops to ask permission on a steer.
// A Sonnet model, in manager.md or in `defaults`, is dropped (manager.md's falls back to `defaults`).
export function managerModels(model: string, defaults: readonly { provider: string; modeId?: string }[]): { provider: string; modeId?: string }[] {
  const allowed = defaults.filter((config) => !bannedManagerModel(config.provider));
  if (!model || bannedManagerModel(model)) return allowed;
  const provider = model.split("/")[0];
  return [
    provider === "claude"
      ? { provider: model, modeId: "auto" }
      : provider === "antigravity"
        ? { provider: model, modeId: "full-access" }
        : { provider: model },
    ...allowed.filter((config) => config.provider !== model && config.provider.split("/")[0] === provider),
  ];
}

type ListedAgent = {
  id: string;
  status?: string;
  archivedAt?: string | null;
  cwd?: string;
  provider?: string;
  model?: string | null;
  labels?: Readonly<Record<string, string>>;
};

const samePath = (a: string, b: string) => resolve(a).replace(/[\\/]+$/, "").toLowerCase() === resolve(b).replace(/[\\/]+$/, "").toLowerCase();

// A live manager Paseo already runs for this factory (same cwd, same mission label, not on Sonnet), so a stale or
// hand-edited manager.md adopts it instead of starting a second manager. Undefined when there is none or no list port.
export async function liveManagerFor(root: string, ports: ManagerPaseo, mission?: string): Promise<string | undefined> {
  if (!ports.agents.list) return undefined;
  const listed = await ports.agents.list({ filter: { includeArchived: false }, page: { limit: 200 } });
  const match = listed.entries
    .map((entry) => entry.agent)
    .filter(
      (agent) =>
        agent.labels?.kind === "factory-manager" &&
        (agent.labels["factory-mission"] ?? undefined) === mission &&
        !replaceSession(agent) &&
        !bannedManagerModel(`${agent.provider ?? ""} ${agent.model ?? ""}`) &&
        (!agent.cwd || samePath(agent.cwd, root)),
    );
  return match[0]?.id;
}

// The slice of Paseo the manager needs; tests pass a fake.
export type ManagerPaseo = {
  agents: {
    ref(id: string): {
      refresh(): Promise<{ agent: { status?: string; archivedAt?: string | null } } | null>;
      send(text: string, options: { activeTurnBehavior: "steer" }): Promise<unknown>;
      archive?(): Promise<unknown>;
    };
    // The daemon's non-archived agents (`paseo.agents.list`), to adopt a live manager before creating one. Absent: no adoption.
    list?(request: { filter: { includeArchived: boolean }; page: { limit: number } }): Promise<{ entries: { agent: ListedAgent }[] }>;
    create(request: {
      cwd: string;
      config: { provider: string; modeId?: string };
      env: Record<string, string>;
      title: string;
      labels: Record<string, string>;
      prompt?: string;
    }): Promise<{ id: string }>;
  };
  // The folder's open workspace, so a new session joins it instead of adding one (see shared/folder-agent.ts). Absent: create by folder.
  workspaces?: FolderAgentPaseo<ManagerCreate>["workspaces"];
};

type ManagerCreate = Omit<Parameters<ManagerPaseo["agents"]["create"]>[0], "cwd">;

const creating = new Map<string, Promise<string | null>>();

const ensureKey = (root: string, mission?: string) => (mission ? `${root}:${mission}` : root);

const missionManagerFile = (root: string, mission: string) => join(factoryDir(root), "missions", mission, "mission.md");

// The Paseo agent id in a mission's `manager` frontmatter when set; empty means fall back to manager.md.
export function missionManagerAgent(root: string, mission: string | undefined): string | undefined {
  if (!mission) return undefined;
  const agent = readFactory(root).missions.find((item) => item.id === mission)?.manager.trim();
  return agent || undefined;
}

// The factory manager's session id for the factory at root: the one in manager.md while it is live, else a fresh one
// (written to manager.md). With `mission`, a non-empty `manager:` on that mission's mission.md is used instead and
// written back there on create. Null when root has no factory. A Paseo that doesn't answer throws rather than risk a
// second manager; two callers at once share one create (per mission when routed).
export function ensureManager(root: string, ports: ManagerPaseo, mission?: string): Promise<string | null> {
  const key = ensureKey(root, missionManagerAgent(root, mission) ? mission : undefined);
  const pending = creating.get(key);
  if (pending) return pending;
  const run = ensure(root, ports, mission).finally(() => creating.delete(key));
  creating.set(key, run);
  return run;
}

// The models a new manager for root starts on (for `mission`, when it has its own `manager:`): its pipeline.json, else
// the mission's `model`, else manager.md's. Empty when none names a usable model: the manager is then never created on
// another provider's default, so a dead Antigravity or Cursor manager isn't silently replaced on a different provider.
export function managerModelsFor(root: string, mission?: string, factory: Factory = readFactory(root)): { provider: string; modeId?: string }[] {
  const own = mission ? factory.missions.find((item) => item.id === mission && item.manager.trim()) : undefined;
  const missionModels = own ? missionManagerModels(root, own.id) : null;
  if (missionModels) return managerModels("", missionModels);
  const model = (own?.model?.trim() || factory.manager.model).trim();
  return model && !bannedManagerModel(model) ? managerModels(model, REPO_MANAGER_MODELS) : [];
}

// Where to set the model `managerModelsFor` found missing (`mission` when it has its own manager), for the error and the digest.
export const missingManagerModel = (mission?: string) =>
  `no model for the factory manager${mission ? ` of ${mission}` : ""}: set \`model: provider/model\` in ${mission ? `missions/${mission}/mission.md or ` : ""}manager.md (Sonnet doesn't count)`;

async function ensure(root: string, ports: ManagerPaseo, mission?: string): Promise<string | null> {
  if (!existsSync(factoryDir(root))) return null;
  const factory = readFactory(root);
  const override = missionManagerAgent(root, mission);
  const recorded = override ?? factory.manager.agent;
  const live = recorded && !replaceSession((await ports.agents.ref(recorded).refresh())?.agent);
  const known = live ? recorded : ((await liveManagerFor(root, ports, override ? mission : undefined)) ?? recorded);
  const models = managerModelsFor(root, mission, factory);
  // A live manager needs no model; a new one with none named is refused, loudly, rather than started on a default.
  if (!models.length && (!known || replaceSession((await ports.agents.ref(known).refresh())?.agent))) {
    const message = `orchestrator: refused to start a manager in ${root}: ${missingManagerModel(override ? mission : undefined)}`;
    console.warn(message);
    throw new Error(message);
  }
  const result = await liveOrCreate(
    known,
    {
      cwd: root,
      env: { [FACTORY_MANAGER_ENV]: "1" },
      title: managerTitle(root, override && mission ? mission : undefined),
      labels: override && mission ? { kind: "factory-manager", "factory-mission": mission } : { kind: "factory-manager" },
    },
    ports,
    models,
  );
  const id = result.id;
  if (id !== recorded) {
    if (override && mission) writeFrontmatter(missionManagerFile(root, mission), { manager: id });
    else writeFrontmatter(join(factoryDir(root), "manager.md"), { agent: id });
  }
  return id;
}

// A session that must be replaced: gone, archived or in error. `closed` alone is not dead: the Paseo daemon collects an
// idle agent's runtime ("Collected idle agent runtime") and resumes it from persistence on the next message.
export const replaceSession = (session: { status?: string; archivedAt?: string | null } | undefined | null) =>
  !session || Boolean(session.archivedAt) || session.status === "error";

// The session id to use for `known`: itself while Paseo has it (a closed one resumes on the next send), else a fresh session made from `spec` on the
// first of `models` (default MANAGER_SESSION_MODELS) that creates (the create falls through to the next on failure; the last failure is
// thrown). Shared by the factory manager (`managerModels`) and Sulti. The caller records the id when `created`; a Paseo that doesn't answer throws.
export async function liveOrCreate(
  known: string | undefined,
  spec: { cwd: string; env: Record<string, string>; title: string; labels: Record<string, string> },
  ports: ManagerPaseo,
  models: readonly { provider: string; modeId?: string }[] = MANAGER_SESSION_MODELS,
): Promise<{ id: string; created: boolean }> {
  if (known) {
    const session = (await ports.agents.ref(known).refresh())?.agent;
    if (!replaceSession(session)) return { id: known, created: false };
  }
  let failure: unknown;
  const { cwd, ...rest } = spec;
  const { workspaces } = ports;
  for (const config of models) {
    try {
      // Through the folder's workspace: a bare create registers a new one on every try, failed tries included.
      const { id } = workspaces
        ? await createAgentInFolder<ManagerCreate>({ agents: ports.agents, workspaces }, cwd, { ...rest, config })
        : await ports.agents.create({ ...spec, config });
      return { id, created: true };
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

// The status steer: one line, prefixed with SYSTEM_TAG, sent as a steer to the factory manager (replaced first if it is dead), and to no other
// session. With `mission`, routes to that mission's `manager:` agent when set, else manager.md. False, with nothing sent,
// when root has no factory.
export async function steerManager(root: string, line: string, ports: ManagerPaseo, mission?: string): Promise<boolean> {
  const id = await ensureManager(root, ports, mission);
  if (!id) return false;
  await ports.agents.ref(id).send(`${SYSTEM_TAG} ${line}`, { activeTurnBehavior: "steer" });
  return true;
}
