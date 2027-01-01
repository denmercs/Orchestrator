import type { PluginHandlerContext, PluginTurnOutcome } from "@getpaseo/plugin/server";
import {
  MANAGER_ACT_TOKENS,
  STEP_ACT_TOKENS,
  actStrategy,
  detectCompaction,
  nextWarning,
  readContext,
  shouldAutoCompact,
  thresholdsFor,
  type CompactionItem,
  type ContextReading,
  type ContextSnapshot,
  type MeterPolicy,
  type WarningMemory,
} from "../shared/context-meter";
import { isSupervisorTitle, meterPolicy, policyKey, type ContextAction, type ContextConfig, type ContextStatus } from "../shared/context";
import { toolOutputChars, type SplitInput, type TimelineItem } from "../shared/context-panel";
import { exploration, toolCounts, toolSteps, type Explore, type ToolItem, type ToolStep } from "../shared/exploration";
import { freshCompactor, keepList, nativeCompactor, readStepState, type FreshPort } from "./compactor";
import { excludeHarness } from "./harness-layout";
import { recordTelemetry, type FactoryAgentRole, type TelemetryEvent, type TelemetryRow } from "./context-telemetry";
import { factoryAgentLookup } from "./factory-agents";
import { createAgentInFolder } from "../shared/folder-agent";
import { loopRepoRoot } from "./factory-manager";
import { readTuning } from "./tuning";
import { readToolMs } from "./claude-transcript";
import { readGeminiToolMs } from "./gemini-transcript";
import type { ContextWatchSnapshot, ContextWatchStore } from "./context-watch-store";

// The context watch (see CONTEXT.md, "Context watch"): on each turn end it takes a context
// reading, records telemetry and decides on a warning. It talks to Paseo only through the
// port, so tests use fakes. Readings, warning memory and pending fresh compacts live in server
// memory and are saved through an optional store after every change, so a restart keeps them.

export type WatchAgent = {
  usage: ContextSnapshot["usage"];
  commands: ContextSnapshot["commands"];
  labels: Record<string, string>;
  // Recorded for analysis only, never branched on.
  model: string | null;
  // The session's cumulative cost so far (`lastUsage.totalCostUsd`); null when the provider reports none.
  costUsd: number | null;
  // The session's cumulative token counts (`lastUsage`); absent or null when the provider reports none.
  tokens?: TelemetryRow["tokens"];
  // Mid-turn now, and whether a permission request is waiting; both hold off an auto-compact.
  running: boolean;
  pendingPermissions: boolean;
  // The agent's working folder and provider session id, used to find a Claude transcript. Absent when unknown.
  cwd?: string;
  sessionId?: string | null;
  // Whether the session has had a user message (`lastUserMessageAt` is set). Absent when unknown.
  started?: boolean;
  // Session title from Paseo (optional), used to recognise unlabeled supervisor threads.
  title?: string | null;
};

export type WatchPort = {
  // null when the agent is archived or unknown.
  readAgent(agentId: string): Promise<WatchAgent | null>;
  send(agentId: string, text: string): Promise<void>;
  record(row: TelemetryRow): Promise<void>;
  // The context setting: each step's warn/act percents.
  policy(): Promise<ContextConfig>;
  // Whether the red threshold compacts on its own (the context setting).
  autoCompact(): Promise<boolean>;
  now(): string;
  // The fresh adapter's port.
  fresh: FreshPort;
  // Whether a loop agent still owns its step (see LoopHandover.stepActive).
  stepActive(labels: Record<string, string>, agentId: string): Promise<boolean>;
  // A factory agent with no seat labels (a manager): its role and mission. Absent: no lookup.
  attribute?(agentId: string): FactoryAgentRole | null;
  // The ids of Paseo's sessions that are not archived; null when Paseo is not connected yet. Absent: no pruning.
  liveAgents?(): Promise<Set<string> | null>;
};

type PaseoApi = PluginHandlerContext["paseo"];

// The initiative loop's side of a fresh compact (see server/initiative-loop.ts).
export type LoopHandover = Pick<FreshPort, "handOver"> & {
  resumePrompt: FreshPort["loopPrompt"];
  // The story's `agent:` is this session and its step's marker is `<step>-running`: only then may the
  // watch compact or restart a loop agent, so a step that just wrote `-done` is left alone.
  stepActive(labels: Record<string, string>, agentId: string): Promise<boolean>;
};

// The handoff turn gets this long before the fresh compact gives up.
const HANDOFF_TIMEOUT_MS = 10 * 60_000;
const MAX_AUTO_COMPACT_RETRIES = 3;
const AUTO_COMPACT_RETRY_TOKENS = 30_000;
const MANAGER_ESCALATE_TOKENS = 2 * MANAGER_ACT_TOKENS;

// Why a fresh start on a factory manager is refused.
export const MANAGER_STAYS = "A factory manager is never archived or replaced; it compacts in place.";

function connected(paseo: () => PaseoApi | null): PaseoApi {
  const api = paseo();
  if (!api) throw new Error("Paseo is not connected yet.");
  return api;
}

// The fresh adapter's real port.
function paseoFreshPort(paseo: () => PaseoApi | null, loop: LoopHandover): FreshPort {
  return {
    async session(agentId) {
      const refreshed = await connected(paseo).agents.ref(agentId).refresh();
      if (!refreshed || refreshed.agent.archivedAt) return null;
      const { agent } = refreshed;
      return {
        workspaceId: agent.workspaceId ?? null,
        cwd: agent.cwd,
        config: {
          provider: agent.model ? `${agent.provider}/${agent.model}` : agent.provider,
          ...(agent.currentModeId ? { modeId: agent.currentModeId } : {}),
          ...(agent.thinkingOptionId ? { thinkingOptionId: agent.thinkingOptionId } : {}),
        },
        title: agent.title,
        labels: agent.labels ?? {},
        running: agent.status === "running",
      };
    },
    async handoff(agentId, cwd, text) {
      // The handoff lives in .harness/, which must never show in git.
      await excludeHarness(cwd);
      const result = await connected(paseo).agents.ref(agentId).run(text, { timeoutMs: HANDOFF_TIMEOUT_MS });
      if (result.status !== "idle") throw new Error(result.error ?? `The handoff turn ended with ${result.status}.`);
    },
    async create({ workspaceId, cwd, ...options }) {
      const api = connected(paseo);
      const agent = workspaceId
        ? await api.workspaces.ref(workspaceId).agents.create(options)
        : await createAgentInFolder(api, cwd, options);
      return agent.id;
    },
    async archive(agentId) {
      await connected(paseo).agents.ref(agentId).archive();
    },
    loopPrompt: (labels) => loop.resumePrompt(labels),
    handOver: (labels, fromId, toId) => loop.handOver(labels, fromId, toId),
    stepState: readStepState,
  };
}

// The real port. `paseo` is the latest handle the plugin was given (null before the first
// event), so one watch can live for the plugin's lifetime.
export function paseoPort(
  paseo: () => PaseoApi | null,
  policy: () => Promise<ContextConfig>,
  autoCompact: () => Promise<boolean>,
  loop: LoopHandover,
): WatchPort {
  return {
    async readAgent(agentId) {
      const api = paseo();
      if (!api) return null;
      const ref = api.agents.ref(agentId);
      const refreshed = await ref.refresh();
      if (!refreshed) return null;
      // A provider that cannot list commands reports `error`; read that as no commands.
      const listed = await ref.commands().catch(() => null);
      return {
        usage: refreshed.agent.lastUsage ?? null,
        commands: listed && !listed.error ? listed.commands : [],
        labels: refreshed.agent.labels ?? {},
        model: refreshed.agent.model ?? null,
        costUsd: refreshed.agent.lastUsage?.totalCostUsd ?? null,
        tokens: usageTokens(refreshed.agent.lastUsage),
        running: refreshed.agent.status === "running",
        pendingPermissions: refreshed.agent.pendingPermissions.length > 0,
        cwd: refreshed.agent.cwd,
        sessionId: refreshed.agent.persistence?.sessionId ?? null,
        started: refreshed.agent.lastUserMessageAt !== null,
        title: refreshed.agent.title ?? null,
      };
    },
    async send(agentId, text) {
      await connected(paseo).agents.ref(agentId).send(text);
    },
    record: (row) => recordTelemetry(row),
    policy,
    autoCompact,
    now: () => new Date().toISOString(),
    fresh: paseoFreshPort(paseo, loop),
    stepActive: (labels, agentId) => loop.stepActive(labels, agentId),
    attribute: factoryAgentLookup(),
    async liveAgents() {
      const api = paseo();
      if (!api) return null;
      // Every page: a session on a later page is still live, and must not be pruned.
      const ids = new Set<string>();
      let cursor: string | undefined;
      for (let pages = 0; pages < 100; pages++) {
        const listed = await api.agents.list({ filter: { includeArchived: false }, page: { limit: 200, ...(cursor ? { cursor } : {}) } });
        for (const entry of listed.entries) ids.add(entry.agent.id);
        if (!listed.pageInfo.hasMore || !listed.pageInfo.nextCursor) return ids;
        cursor = listed.pageInfo.nextCursor;
      }
      return null;
    },
  };
}

// The mission and role keys of a row, only those that are known (rows of non-factory sessions stay as they were).
export function attribution(labels: Record<string, string>, known: FactoryAgentRole | null): Pick<TelemetryRow, "mission" | "role"> {
  const mission = labels["factory-mission"] ?? labels.mission ?? known?.mission ?? null;
  const role = labels.seat ?? known?.role ?? null;
  return { ...(mission ? { mission } : {}), ...(role ? { role } : {}) };
}

// Token counts from a provider's usage; null when it reports none of them.
export function usageTokens(usage: { inputTokens?: number; cachedInputTokens?: number; outputTokens?: number } | null | undefined): TelemetryRow["tokens"] {
  if (!usage) return null;
  const { inputTokens, cachedInputTokens, outputTokens } = usage;
  if (inputTokens === undefined && cachedInputTokens === undefined && outputTokens === undefined) return null;
  return { input: inputTokens ?? null, cached: cachedInputTokens ?? null, output: outputTokens ?? null };
}

export type TurnEnded = {
  agent: { id: string; provider: string };
  // Paseo's id for the turn; null when the provider gives none.
  turnId: string | null;
  outcome: PluginTurnOutcome;
  // The whole timeline so far.
  timeline: readonly WatchItem[];
};

type WatchItem = CompactionItem & TimelineItem & ToolItem;

// What the story context panel reads for one session (see CONTEXT.md, "Story context").
export type LiveSession = {
  agentId: string;
  reading: ContextReading;
  labels: Record<string, string>;
  // null when the watch has no trustworthy split inputs for this session.
  split: SplitInput | null;
};

export type ActResult = { ok: boolean; error: string | null; agentId: string | null };

type SessionState = {
  provider: string;
  reading: ContextReading | null;
  memory: WarningMemory;
  // Timeline length at the last turn end; items past it are unseen. null until a turn end.
  cursor: number | null;
  // Whether the agent is a replay step, as of the last turn end (those never auto-act).
  replay?: boolean;
  // The agent's labels as of the last turn end, which pick its step's policy.
  labels?: Record<string, string>;
  // The agent's title as of the last turn end, used to recognise unlabeled supervisor threads.
  title?: string | null;
  // The `turnId` of the last turn end handled, so a repeat of it is skipped.
  lastTurnId: string | null;
  // When the last turn end was handled (ms); the next turn's transcript window starts there. Absent until one is.
  lastTurnAt?: number;
  // The session's `costUsd` at its last turn end; null when unknown (first sight mid-session).
  lastTurnCost: number | null;
  // Split inputs: system is the session's first reading, toolChars the tool output characters of
  // every later turn. null unless the watch saw the first turn, and from any compaction on.
  split: { system: number; toolChars: number } | null;
  // The exploration count (see CONTEXT.md, "Telemetry row"): the steps seen so far, and the final
  // count once an edit froze it. null when the watch lost the count (first sight mid-session, or
  // the timeline was replaced), for the agent's life.
  explore: { steps: ToolStep[]; frozen: Explore | null } | null;
  // Auto-compact retry state so a stopped/failed /compact never permanently locks out a manager/session.
  autoAttempts?: number;
  autoSentAtTokens?: number | null;
  autoCooldownTurns?: number;
  autoEscalated?: boolean;
};

// Items this turn end has not seen yet. On first sight (or when the timeline was replaced and
// got shorter) only items after the last user message count, so a daemon restart does not
// record old compactions again.
function unseenItems(timeline: readonly WatchItem[], cursor: number | null): readonly WatchItem[] {
  if (cursor !== null && cursor <= timeline.length) return timeline.slice(cursor);
  let lastUser = -1;
  timeline.forEach((item, index) => {
    if (item.type === "user_message") lastUser = index;
  });
  return timeline.slice(lastUser + 1);
}

// The step whose exploration is counted: a loop agent's own, else a replay agent's (its row `step`
// stays null so live stats are not polluted).
function countedStep(labels: Record<string, string>): string | undefined {
  return labels["loop-step"] ?? labels["replay-step"];
}

// The count to write on a turn row: the frozen one, else the steps so far; null when lost.
function runningCount(state: SessionState, step: string): Explore | null {
  const { explore } = state;
  if (!explore) return null;
  return explore.frozen ?? exploration(explore.steps, { step });
}

// meterPolicy, with the loop repo's tuned `contextAct.<step>` as its step's act %. The tuning file is read
// silently: a missing or invalid one, a non-loop agent, a manager or a holdout story keeps the host policy.
function tunedPolicy(config: ContextConfig, labels: Record<string, string>, manager: boolean): MeterPolicy {
  const policy = meterPolicy(config, labels, manager);
  const key = policyKey(labels);
  const repo = labels["loop-repo"];
  if (!key || !repo || labels["loop-arm"] === "holdout" || policy.actTokens !== STEP_ACT_TOKENS) return policy;
  const act = readTuning(loopRepoRoot(null, repo)).overrides[`contextAct.${key}`];
  return typeof act === "number" ? { ...policy, step: { ...policy.step, act } } : policy;
}

// Tool-time readers by provider. A provider with no entry has none, so its loop-story turn rows say "not available".
const defaultReaders: Record<string, typeof readToolMs> = { claude: readToolMs, gemini: readGeminiToolMs };

export function createContextWatch(port: WatchPort, store?: ContextWatchStore, readers: Record<string, typeof readToolMs> = defaultReaders) {
  const sessions = new Map<string, SessionState>();
  const native = nativeCompactor(port.send);
  const fresh = freshCompactor(port.fresh);
  // Sessions mid-way through a fresh compact, so a second press can't start another.
  const handingOver = new Set<string>();
  // New sessions from a fresh compact → the old session's last `used`. Their first turn end writes
  // the `compact.fresh` row, so it has a real reading to count tokens avoided against.
  // The entry also says whether the watch started it (`trigger: "auto"`) and whether it replaced a
  // Compact the session could not run (`fallback: "fresh"`).
  const pendingFresh = new Map<string, { used: number | null; trigger?: "auto"; fallback?: "fresh" }>();
  // Sessions with an auto compact in flight; the next compaction row consumes the mark.
  const autoPending = new Set<string>();
  // Turn ends still being processed, so a status read waits for the warning they may write.
  const turnEnds = new Map<string, Promise<void>>();

  // Restore what the last run saved.
  const restored = store?.load();
  for (const [id, saved] of Object.entries(restored?.sessions ?? {})) {
    sessions.set(id, {
      provider: saved.provider,
      reading: saved.reading,
      memory: { ...saved.memory, warned: [...saved.memory.warned] },
      // No cursor: the first turn end after a restart takes the first-sight path, so old compactions aren't recounted.
      cursor: null,
      ...(saved.replay === undefined ? {} : { replay: saved.replay }),
      ...(saved.labels ? { labels: saved.labels } : {}),
      lastTurnId: saved.lastTurnId,
      ...(saved.lastTurnAt === undefined ? {} : { lastTurnAt: saved.lastTurnAt }),
      lastTurnCost: null,
      split: null,
      explore: null,
    });
  }
  for (const [id, entry] of Object.entries(restored?.pendingFresh ?? {})) pendingFresh.set(id, entry);
  for (const id of restored?.autoPending ?? []) autoPending.add(id);

  // Drops restored entries for sessions Paseo no longer has. It runs once, on first use, and only once Paseo
  // answers: at start-up it often isn't connected yet, and an unanswered question must not wipe every entry.
  let pruned = false;
  async function pruneGone(): Promise<void> {
    if (pruned || !port.liveAgents) return;
    const live = await port.liveAgents().catch(() => null);
    if (!live || pruned) return;
    pruned = true;
    for (const id of [...sessions.keys()]) if (!live.has(id)) sessions.delete(id);
    for (const id of [...pendingFresh.keys()]) if (!live.has(id)) pendingFresh.delete(id);
    for (const id of [...autoPending]) if (!live.has(id)) autoPending.delete(id);
    persist();
  }

  // Saves are best effort: a failed write is logged and the watch carries on in memory.
  function persist(): void {
    if (!store) return;
    const snapshot: ContextWatchSnapshot = { version: 1, sessions: {}, pendingFresh: {}, autoPending: [...autoPending] };
    for (const [id, state] of sessions) {
      snapshot.sessions[id] = {
        provider: state.provider,
        reading: state.reading,
        memory: state.memory,
        ...(state.labels ? { labels: state.labels } : {}),
        ...(state.replay === undefined ? {} : { replay: state.replay }),
        lastTurnId: state.lastTurnId,
        ...(state.lastTurnAt === undefined ? {} : { lastTurnAt: state.lastTurnAt }),
      };
    }
    for (const [id, entry] of pendingFresh) snapshot.pendingFresh[id] = entry;
    try {
      store.save(snapshot);
    } catch (cause) {
      console.warn(`orchestrator: context watch save failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }
  // A factory manager or supervisor: labelled as one, supervisor-titled, or named in the factory's list. It compacts
  // in place by MANAGER_ACT_TOKENS whatever the autoCompact setting, and is never replaced by a fresh session.
  const isManager = (agentId: string, labels: Record<string, string>, title?: string | null) => {
    if (labels.kind === "factory-manager" || labels.kind === "factory-supervisor" || labels.role === "supervisor") return true;
    if (isSupervisorTitle(title)) return true;
    const role = port.attribute?.(agentId)?.role;
    return role === "manager" || role === "supervisor";
  };

  async function startFresh(
    agentId: string,
    labels: Record<string, string>,
    used: number | null,
    trigger?: "auto",
    fallback?: "fresh",
    title?: string | null,
  ): Promise<ActResult> {
    // A fresh start archives the old session; a factory manager is never archived, so it only compacts in place.
    if (isManager(agentId, labels, title)) return { ok: false, error: MANAGER_STAYS, agentId: null };
    if (handingOver.has(agentId)) return { ok: false, error: "That session is already starting fresh.", agentId: null };
    handingOver.add(agentId);
    try {
      const result = await fresh.compact(agentId, keepList(labels));
      pendingFresh.set(result.agentId, {
        used,
        ...(trigger ? { trigger } : {}),
        ...(fallback ? { fallback } : {}),
      });
      // The old session is archived and sends no more turn ends.
      sessions.delete(agentId);
      persist();
      return { ok: true, error: null, agentId: result.agentId };
    } catch (cause) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause), agentId: null };
    } finally {
      handingOver.delete(agentId);
    }
  }

  async function record(
    agentId: string,
    state: SessionState,
    agent: WatchAgent,
    event: TelemetryEvent,
    extra: Pick<TelemetryRow, "level" | "preTokens" | "explore" | "trigger" | "fallback" | "turnId" | "turnCostUsd" | "toolCalls" | "toolErrors" | "toolMs" | "toolMsUnavailable" | "brief"> = {},
  ): Promise<void> {
    const { labels } = agent;
    const rawCycle = labels["loop-cycle"];
    // A factory seat names its mission and slice in labels; a manager has none, so the factory's list names it.
    const baseKnown = labels["factory-mission"] || labels.mission || labels.seat ? null : (port.attribute?.(agentId) ?? null);
    const known = !labels.seat && !baseKnown?.role && isSupervisorTitle(agent.title) ? { role: "supervisor", mission: baseKnown?.mission ?? null } : baseKnown;
    await port.record({
      at: port.now(),
      agentId,
      provider: state.provider,
      step: labels["loop-step"] ?? null,
      used: state.reading?.used ?? null,
      max: state.reading?.max ?? null,
      event,
      ...extra,
      model: agent.model,
      cycle: rawCycle !== undefined && /^\d+$/.test(rawCycle) ? Number(rawCycle) : null,
      story: labels["loop-story"] ?? labels["factory-slice"] ?? labels.slice ?? null,
      initiative: labels["loop-initiative"] ?? null,
      phase: labels["loop-phase"] ?? null,
      costUsd: agent.costUsd,
      ...attribution(labels, known),
      ...(agent.tokens ? { tokens: agent.tokens } : {}),
      ...(labels["loop-second"] ? { second: true as const } : {}),
    });
  }

  async function processTurnEnd(event: TurnEnded): Promise<void> {
    try {
      await handleTurnEnd(event);
    } finally {
      persist();
    }
  }

  async function handleTurnEnd(event: TurnEnded): Promise<void> {
    const agentId = event.agent.id;
    if (event.turnId !== null && sessions.get(agentId)?.lastTurnId === event.turnId) return;
    const agent = await port.readAgent(agentId);
    if (!agent) return;
    const policy = tunedPolicy(await port.policy(), agent.labels, isManager(agentId, agent.labels, agent.title));
    const reading = readContext(agent, policy);
    const state: SessionState = sessions.get(agentId) ?? {
      provider: event.agent.provider,
      reading: null,
      memory: { warned: [], mode: "normal", auto: "armed" },
      cursor: null,
      lastTurnId: null,
      lastTurnCost: null,
      split: null,
      explore: null,
    };
    sessions.set(agentId, state);
    const unseen = unseenItems(event.timeline, state.cursor);
    const compaction = detectCompaction(state.reading, reading, unseen);
    if (state.cursor === null) {
      // First sight: a timeline with at most one user message is the session's first turn, and
      // its tool output is already inside the first reading.
      const firstTurn = event.timeline.filter((item) => item.type === "user_message").length <= 1;
      state.split = firstTurn && !compaction && reading.used !== null ? { system: reading.used, toolChars: 0 } : null;
      state.explore = firstTurn ? { steps: [], frozen: null } : null;
      state.lastTurnCost = firstTurn ? 0 : null;
    } else if (compaction || state.cursor > event.timeline.length) {
      state.split = null;
      if (state.cursor > event.timeline.length) state.explore = null;
    } else if (state.split) {
      state.split.toolChars += toolOutputChars(unseen);
    }
    const { explore } = state;
    if (explore && !explore.frozen) {
      explore.steps.push(...toolSteps(unseen));
      const count = exploration(explore.steps, { step: countedStep(agent.labels) ?? null });
      if (count.edited) {
        explore.frozen = count;
        explore.steps = [];
      }
    }
    state.provider = event.agent.provider;
    state.reading = reading;
    state.replay = agent.labels["replay-step"] !== undefined;
    state.labels = agent.labels;
    state.title = agent.title ?? null;
    state.cursor = event.timeline.length;
    state.lastTurnId = event.turnId;

    if (compaction) {
      // Recorded here rather than when Compact is pressed: this sees the real preTokens and the
      // smaller reading, and counts Claude's own auto-compacts the same way.
      await record(agentId, state, agent, `compact.${compaction.kind}`, {
        ...(compaction.preTokens === null ? {} : { preTokens: compaction.preTokens }),
        ...(autoPending.delete(agentId) ? { trigger: "auto" as const } : {}),
      });
      state.memory = {
        warned: [],
        mode: "normal",
        auto: state.memory.auto === "skipped" ? "skipped" : "armed",
      };
      state.autoAttempts = 0;
      state.autoSentAtTokens = null;
      state.autoCooldownTurns = 0;
      state.autoEscalated = false;
    } else if (autoPending.has(agentId)) {
      // A previous /compact ended without reducing context (e.g. turn.stopped or failed silently):
      // release the latch with bounded retries instead of locking this session out forever.
      autoPending.delete(agentId);
      persist();
      state.autoAttempts = (state.autoAttempts ?? 0) + 1;
      if (state.autoAttempts < MAX_AUTO_COMPACT_RETRIES && state.memory.auto === "sent") {
        state.memory.auto = "armed";
        state.autoCooldownTurns = 1;
      }
    }
    const manager = isManager(agentId, agent.labels, agent.title);
    if (
      manager &&
      !compaction &&
      !state.autoEscalated &&
      (state.autoAttempts ?? 0) >= 2 &&
      reading.used !== null &&
      reading.used >= MANAGER_ESCALATE_TOKENS
    ) {
      state.autoEscalated = true;
      console.warn(
        `orchestrator: manager ${agentId} stayed at ${reading.used} tokens after ${state.autoAttempts} failed auto-compact attempts; manual compact or fresh session needed.`,
      );
    }
    if (pendingFresh.has(agentId)) {
      const { used, trigger, fallback } = pendingFresh.get(agentId) ?? { used: null };
      pendingFresh.delete(agentId);
      await record(agentId, state, agent, "compact.fresh", {
        ...(used === null ? {} : { preTokens: used }),
        ...(trigger ? { trigger } : {}),
        ...(fallback ? { fallback } : {}),
      });
    }
    // Only a loop or replay agent has an exploration count; null means the watch lost it.
    const loopStep = countedStep(agent.labels);
    const counted = loopStep === undefined ? {} : { explore: runningCount(state, loopStep) };
    // The cost of this turn alone; `costUsd` is the session's running total.
    let turnCostUsd: number | null = null;
    if (agent.costUsd !== null) {
      if (state.lastTurnCost !== null) turnCostUsd = Math.max(0, agent.costUsd - state.lastTurnCost);
      state.lastTurnCost = agent.costUsd;
    }
    // A canceled or failed turn is `turn.stopped`, so `turn` counts completed turns only while an agent whose
    // last turn fails still has its cost (and its explore count) on a row.
    const turnEvent = event.outcome.kind === "completed" ? "turn" : "turn.stopped";
    const rawBrief = agent.labels["loop-brief"];
    const brief = rawBrief !== undefined && /^\d+$/.test(rawBrief) ? { brief: Number(rawBrief) } : {};
    // Loop-story seats only (the only rows the Story page reads): tool durations come from the seat's transcript, over the
    // time since the last turn end. A non-Claude seat whose read gives nothing is marked, so "no data" is never shown as zero.
    const turnEndedAt = Date.parse(port.now());
    const provider = event.agent.provider;
    const loopSeat = agent.cwd && agent.labels["loop-story"];
    const read = loopSeat ? readers[provider] : undefined;
    const timed = read && agent.cwd ? read({ cwd: agent.cwd, ...(agent.sessionId ? { sessionId: agent.sessionId } : {}), from: state.lastTurnAt ?? 0, to: turnEndedAt }) : undefined;
    // A turn that called no tool has nothing to time, so it is not marked.
    const calls = toolCounts(unseen);
    const unavailable = loopSeat && provider !== "claude" && calls.toolCalls > 0 && !timed?.length ? { toolMsUnavailable: provider } : {};
    state.lastTurnAt = turnEndedAt;
    await record(agentId, state, agent, turnEvent, {
      ...counted,
      turnId: event.turnId,
      turnCostUsd,
      ...calls,
      ...(timed?.length ? { toolMs: timed } : {}),
      ...unavailable,
      ...brief,
    });
    const warning = nextWarning(state.memory, reading);
    if (warning) {
      state.memory.warned.push(warning.level);
      await record(agentId, state, agent, "warning", { level: warning.level });
    }
    const cooldown = state.autoCooldownTurns ?? 0;
    const jumped =
      state.autoSentAtTokens != null &&
      reading.used !== null &&
      reading.used - state.autoSentAtTokens >= AUTO_COMPACT_RETRY_TOKENS;
    const cooled = cooldown <= 0 || jumped;
    if (cooldown > 0 && !jumped) state.autoCooldownTurns = cooldown - 1;
    // The turn end that records a compaction re-arms the latch but never fires it: a reading still
    // red right after a compaction would otherwise send /compact on every turn.
    // A loop agent only acts while it still owns its step; that is asked last, for one that would fire.
    const fire =
      !compaction &&
      cooled &&
      shouldAutoCompact(state.memory, reading, {
        enabled: manager || (await port.autoCompact()),
        running: agent.running,
        pendingPermissions: agent.pendingPermissions,
        completed: event.outcome.kind === "completed",
        replay: state.replay === true,
      }) &&
      (agent.labels["loop-step"] === undefined || (await port.stepActive(agent.labels, agentId)));
    if (fire) {
      state.memory.auto = "sent";
      state.autoSentAtTokens = reading.used;
      const act = actStrategy(policy.step.mode, reading);
      if (act.strategy === "fresh") {
        // A fresh handoff runs a long turn: start it after the rows are written and don't wait,
        // so status reads aren't held up. startFresh never throws; it returns its failure, which no
        // pill shows here, so log it. The latch stays "sent", so a failing handoff isn't retried every turn.
        void startFresh(agentId, agent.labels, reading.used, "auto", act.fallback ? "fresh" : undefined, agent.title).then((result) => {
          if (!result.ok) console.warn(`orchestrator: auto-compact of ${agentId} failed: ${result.error}`);
        });
      } else {
        autoPending.add(agentId);
        persist();
        try {
          await native.compact(agentId, keepList(agent.labels));
        } catch (cause) {
          // Nothing was sent, so a later manual compact must not be tagged auto.
          autoPending.delete(agentId);
          state.memory.auto = "armed";
          throw cause;
        }
      }
    }
  }

  return {
    async onTurnEnded(event: TurnEnded): Promise<void> {
      const agentId = event.agent.id;
      await pruneGone();
      // One at a time per agent: a second event for the same turn must see the first one's state.
      const done = (turnEnds.get(agentId) ?? Promise.resolve()).then(() => processTurnEnd(event));
      const tracked = done.catch(() => {});
      turnEnds.set(agentId, tracked);
      try {
        await done;
      } finally {
        if (turnEnds.get(agentId) === tracked) turnEnds.delete(agentId);
      }
    },

    // Each session's pill status. A session the watch has seen gives its reading from the last
    // turn end; one it has not is read now, with empty memory; a gone one is null.
    async sessions(agentIds: readonly string[]): Promise<(ContextStatus | null)[]> {
      await pruneGone();
      const config = await port.policy();
      const enabled = await port.autoCompact();
      return Promise.all(
        agentIds.map(async (agentId): Promise<ContextStatus | null> => {
          await turnEnds.get(agentId);
          const state = sessions.get(agentId);
          let reading = state?.reading ?? null;
          let replay = state?.replay ?? false;
          // A session the watch has a turn end for has had a user message; otherwise take what Paseo says.
          let started: boolean | undefined = reading ? true : undefined;
          let manager = isManager(agentId, state?.labels ?? {}, state?.title);
          let policy = tunedPolicy(config, state?.labels ?? {}, manager);
          if (!reading) {
            const agent = await port.readAgent(agentId);
            if (!agent) return null;
            manager = isManager(agentId, agent.labels, agent.title);
            policy = tunedPolicy(config, agent.labels, manager);
            reading = readContext(agent, policy);
            replay = agent.labels["replay-step"] !== undefined;
            started = agent.started;
          }
          const memory = state?.memory ?? { warned: [], mode: "normal", auto: "armed" };
          const auto = (enabled || manager) && !replay && memory.mode !== "ignore" && memory.auto !== "skipped";
          return { agentId, reading, warned: [...memory.warned], mode: memory.mode, red: thresholdsFor(policy, reading.max).red, auto, ...(started === undefined ? {} : { started }) };
        }),
      );
    },

    // One session's live state for the story context panel: the reading from its last turn end
    // (read now when the watch has not seen it), its current labels and the split inputs. null
    // when the agent is gone.
    async live(agentId: string): Promise<LiveSession | null> {
      await pruneGone();
      await turnEnds.get(agentId);
      const agent = await port.readAgent(agentId);
      if (!agent) return null;
      const state = sessions.get(agentId);
      const reading = state?.reading ?? readContext(agent, tunedPolicy(await port.policy(), agent.labels, isManager(agentId, agent.labels, agent.title)));
      return { agentId, reading, labels: agent.labels, split: state?.split ? { ...state.split } : null };
    },

    // A pill action on one session. Compact sends `/compact` for a native session; its
    // `compact.native` row is written by the next turn end. Start fresh, and Compact on a session
    // without `/compact`, hand over to a new agent and return its id.
    async act({ agentId, action }: { agentId: string; action: ContextAction }): Promise<ActResult> {
      await pruneGone();
      const agent = await port.readAgent(agentId);
      if (!agent) return { ok: false, error: "That session is no longer running.", agentId: null };
      const reading = readContext(agent, tunedPolicy(await port.policy(), agent.labels, isManager(agentId, agent.labels, agent.title)));
      if (action === "fresh" || (action === "compact" && reading.strategy === "fresh")) {
        const used = reading.used ?? sessions.get(agentId)?.reading?.used ?? null;
        return startFresh(agentId, agent.labels, used, undefined, action === "compact" ? "fresh" : undefined, agent.title);
      }
      if (action === "compact") {
        const result = await native.compact(agentId, keepList(agent.labels));
        return { ok: true, error: null, agentId: result.agentId };
      }
      const state: SessionState = sessions.get(agentId) ?? {
        provider: "unknown",
        reading,
        labels: agent.labels,
        title: agent.title ?? null,
        memory: { warned: [], mode: "normal", auto: "armed" },
        cursor: null,
        lastTurnId: null,
        lastTurnCost: null,
        split: null,
        explore: null,
      };
      sessions.set(agentId, state);
      if (action === "skip-auto") state.memory.auto = "skipped";
      else state.memory.mode = action;
      persist();
      await record(agentId, state, agent, action);
      return { ok: true, error: null, agentId };
    },
  };
}
