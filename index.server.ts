import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import type { RpcInput } from "@getpaseo/plugin";
import { loadDailyVerse } from "./server/today/bible-verse";
import { listMergedPrs } from "./server/github-prs";
import { pickMcpServers, readHostMcpServers } from "./server/host-mcp";
import { voiceNudgeLive } from "./server/round-nudge";
import { mcpScopeFor, registerMcpScope, scopeWorkerWorkspace } from "./server/mcp-scope";
import {
  closeIssue,
  listAccessibleJiraBoards,
  listMyWorkStories,
  loadJiraBoard,
  loadJiraPullRequests,
  moveIssueToColumn,
  readIssueStatuses,
} from "./server/jira";
import { deleteInitiative, githubUrl, loadHarnessBoards } from "./server/harness-board";
import { loadRunnerConfig, loadStepConfig } from "./server/agent-runner";
import { startPhaseArchitect } from "./server/harness-architect";
import { openPhasePlan, refreshPhasePlan } from "./server/phase-plan";
import { stopPlanServer } from "./server/plan-server";
import { createHarnessEpic, dirsIn, initiativesDir, listHarness } from "./server/harness-layout";
import { advancePipeline, closeMergedStories, startStory, watchPipelinePrs } from "./server/pipeline-advance";
import { createLoopAdvance } from "./server/loop-advance";
import { pollTick } from "./server/poll-tick";
import { factorySeatTurnEnded } from "./server/factory-slice-stuck";
import { createInitiativeLoop, initiativeLoopsFile, readRegistry, type ReadCost } from "./server/initiative-loop";
import { createManagerPush, managerPushFile } from "./server/manager-push";
import { coverageView } from "./server/coverage-reader";
import { createRerunRegistry } from "./server/coverage-rerun";
import { serveCoverage, startRerun } from "./server/coverage-snapshot";
import { loopPermissionRequested, loopPermissionResolved, loopTurnEnded, paseoLoopHost } from "./server/loop-host-paseo";
import { startLocalTicket, startTicket } from "./server/ticket-start";
import { promoteSessionToStory } from "./shared/promote";
import { readBranchInitials } from "./server/git-identity";
import { getBranchInitials } from "./shared/naming";
import { createContextWatch, paseoPort } from "./server/context-watch";
import { createControlRoomConnection } from "./server/control-room-connection";
import { createGateActions, loopGatePort } from "./server/gate-actions";
import { createVoiceResume } from "./server/voice/voice-resume";
import { createLoopTrees } from "./server/loop-trees";
import { repoPipelineConfig } from "./server/repo-pipeline";
import { createSpeakReplies, speakRoute } from "./server/voice/speak-replies";
import { copyLoopTree, exportLoopTree, getLoopTree, importLoopTree, resetLoopTree, saveLoopTree } from "./shared/loop-tree";
import { speakRepliesSet, speakRepliesState } from "./shared/voice/speak-replies";
import { gateAct } from "./shared/gates";
import { PLUGIN_ACTIONS, controlAct, controlBadge } from "./shared/control-room";
import { startConsoleServer, type ConsoleServer } from "./server/console-server";
import { boardSignature, buildBoard, withLive } from "./server/control-room-board";
import {
  controlRoomFile as defaultControlRoomFile,
  loadControlRoomState,
  PREFERRED_PORT,
  withParallelOverride,
} from "./server/control-room-state";
import { withBoardSettings, withControlRoomSettings } from "./server/control-room-wiring";
import { findPluginDir, pluginWebDir } from "./server/plugin-dir";
import { installedPluginDir } from "./server/kit-source";
import { gitOrigin, liveRepos, liveStatus, normalizeRemote, pluginPort, pluginStamp, readLoadedRevision, storyLive, type PluginLoad } from "./server/plugin-live";
import { mergeNumstat, resolveLanded, worktreeNumstat } from "./server/landed";
import { resolveAgentLog, resolveStory } from "./server/story-view";
import { ACTIVITY_FILE, dispatch, pluginOnlyContext, type RerunPort } from "./server/control-actions";
import { activityFile, readActivity } from "./server/activity-log";
import { inHoldWindow } from "./server/usage-limit";
import { profilesFromConfigGet } from "./shared/agent-profiles";
import { applyVoiceSession, VOICE_SESSION_ENV, voiceProfileFor } from "./shared/voice/voice-session";
import { readTelemetry, summariseTelemetry } from "./server/context-telemetry";
import { loadStoryContext } from "./server/story-context";
import { kiroUsageSource } from "./server/kiro-usage";
import { readPlanUsage } from "./server/plan-usage";
import { planUsageRpc } from "./shared/plan-usage";
import { createMemoryReplay, DEFAULT_COST_CAP_USD } from "./server/memory-replay";
import { readArms, readCorpus, readCostCap, readRunName, realReplayPorts } from "./server/replay-start";
import { askUnavailable, defaultAsk } from "./server/ask";
import { startMemoryReplay } from "./shared/replay-rpc";
import { createTranscriber, realTranscribePorts } from "./server/voice/voice-transcribe";
import { createWakeModelLoader, realWakeModelPorts } from "./server/voice/voice-wake-models";
import { createLocalVoice, realLocalPorts, type LocalPorts } from "./server/voice/voice-local";
import { createSpeaker, DEFAULT_REFERENCE_CLIP, resolveReferenceClip, type SpeakerPorts } from "./server/voice/voice-speaker";
import { realSpeakerPorts } from "./server/voice/voice-speaker-workers";
import { REPLAY_START_FILE, REPLAY_START_POLL_MS, tickReplayStart } from "./server/replay-trigger";
import { LOOP_START_FILE, LOOP_START_POLL_MS, tickLoopStart } from "./server/loop-trigger";
import { ORBIT_FILE, ORBIT_POLL_MS, tickOrbit } from "./server/orbit-trigger";
import { FACTORY_TICK_FILE, FACTORY_TICK_POLL_MS, tickFactoryTickFile } from "./server/factory-tick-trigger";
import { noteFactoryAgents } from "./server/factory-agents";
import { dirname, join, resolve } from "node:path";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { createVoiceHelper, paseoVoiceHelperPorts, VOICE_HELPER_CWD } from "./server/voice/voice-helper";
import {
  transcribeVoice,
  voiceBrief,
  voiceEvents,
  voiceHelperStart,
  voiceHelperStop,
  voiceHelperSwitch,
  voiceInterpret,
  voiceSpeak,
  voiceStatus,
  voiceWakeModel,
} from "./shared/voice/voice-rpc";
import { createReplySummary } from "./server/voice/reply-summary";
import { createVoiceInterpret } from "./server/voice/voice-interpret";
import { permissionEvents, turnEvents } from "./server/turn-events";
import { createVoiceHub, realHubPorts, type HubPorts } from "./server/voice/voice-turns";
import { createMicOffGate } from "./server/voice/mic-off-gate";
import { createSultiProvider, type SultiConnection } from "./server/voice/sulti-provider";
import { type Filed, fileInitiative, fileSlice } from "./server/factory-file";
import { fileInitiativeRpc, fileSliceRpc } from "./shared/factory-file";
import { applyFactoryManager, hearthplayStepConfig, orchestratorStepConfig, steerManager } from "./server/factory-manager";
import { applySultiSession, ensureSulti, readSultiId, steerSulti } from "./server/voice/sulti-session";
import { isDead, runFactoryTick, type TickPaseo } from "./server/factory-tick";
import { factoryStatus } from "./server/factory-status";
import { commitStory } from "./server/story-git";
import { MARK } from "./server/story-steps";
import { namedStories, storyKey } from "./server/factory-layout";
import { createSultiStrip } from "./server/voice/sulti-strip";
import { sultiPanelRead, sultiRephrase, sultiStripRead, sultiStripSend } from "./shared/voice/sulti-strip";
import { claudeCli, CLI_ENV, runClaudeWith, type Ask } from "./server/claude-cli";
import { MODEL } from "./server/corrections";
import { createRephrase, REPHRASE_TIMEOUT_MS } from "./server/voice/sulti-rephrase";
import { createSultiRouter, MAC_ROUTER, voiceSessionCreator } from "./server/voice/sulti-router";
import { createMorningBrief, fetchWeather } from "./server/today/morning-brief";
import { splitSessions, type VoiceEvent } from "./shared/voice/voice-loop";

import { contextAct, contextSessionsRpc, contextSettings, contextSummaryRpc, DEFAULT_CONTEXT_CONFIG, storyContextRpc } from "./shared/context";
import {
  DEFAULT_LOOP_CONFIG,
  initiativeLoopSettings,
  startInitiativeLoop,
  stopInitiativeLoop,
} from "./shared/initiative-loop";
import { addSource, checkSource, loadCatalog, removeSourceCheckout } from "./server/skill-sources";
import { attachSkills } from "./server/skill-attach";
import { searchSkillsSh } from "./server/skills-sh";
import { loadProdPulse } from "./server/today/prod-pulse";
import { applyProdPulseAutomation, loadProdPulseAutomation } from "./server/today/prod-pulse-schedule";
import { PR_POLL_MS } from "./shared/timing";
import { detectObsidian, listTemplates } from "./server/obsidian";
import { listParents, listSchedules } from "./server/orchestration";
import { listFolders, listStandupTodos, saveStandupTodos, upsertStandupNote } from "./server/today/standup";
import {
  createHarnessEpicRpc,
  startTicketRpc,
  deleteEpicInitiative,
  detectOrchestrationObsidian,
  getDailyVerse,
  getEpicBoards,
  getJiraBoard,
  getProdPulse,
  getProdPulseAutomation,
  listJiraBoards,
  listHarnessInitiatives,
  planHarnessPhaseRpc,
  openPhasePlanRpc,
  refreshPhasePlanRpc,
  registerMcpScopeRpc,
  listJiraPullRequests,
  listOrchestrationFolders,
  moveJiraIssue,
  listOrchestrationMergedPrs,
  listOrchestrationParents,
  listOrchestrationSchedules,
  listOrchestrationStandupTodos,
  listOrchestrationStandupWork,
  listOrchestrationTemplates,
  saveOrchestrationStandupTodos,
  upsertOrchestrationStandupNote,
} from "./shared/orchestration";
import { agentRunnerSettings } from "./shared/agent-runner";
import { dismissSlackItem, getSlackDrawer, refreshSlackDrawer } from "./shared/slack-drawer";
import { type Notify, type SlackDrawerDeps, SlackDrawerPoller } from "./server/slack-drawer-poller";
import {
  budgetSettings,
  dashboardSettings,
  sultiSidebarSettings,
  voiceSettings,
  gitSettings,
  harnessSettings,
  jiraBoardSettings,
  mcpSettings,
  prodPulseSettings,
  standupSettings,
} from "./shared/settings";
import {
  addSkillSource,
  attachSkill,
  DEFAULT_PHASES,
  pipelineSettings,
  checkSkillSource,
  getSkillCatalog,
  removeSkillSource,
  searchSkillRegistry,
  startPipelineStory,
} from "./shared/pipeline";

type ReplayRunner = ReturnType<typeof createMemoryReplay>;

// `deps.replay` and `deps.askUnavailable` let tests stand in for the memory replay runner and the one-shot model check;
// `deps.replayStart`, `deps.loopStart` and `deps.orbit` move the replay, initiative loop start and orbit files and their polls.
export default function contribute(
  server: PluginServerContext,
  deps: {
    replay?: ReplayRunner;
    askUnavailable?: () => Promise<string | null>;
    replayStart?: { file: string; everyMs: number };
    loopStart?: { file: string; everyMs: number };
    orbit?: { file: string; everyMs: number };
    factoryTick?: { file: string; everyMs: number };
    voiceHelperCwd?: string;
    // The Speaker's workers (tests stand in for the Python ones).
    speakerPorts?: (readClip: () => string | undefined) => SpeakerPorts & { start: () => void; stop: () => void };
    // Plays the Speaker's sentences on the Mac for Speak replies and Sulti (tests stand in for afplay and `say`).
    localPorts?: (render: LocalPorts["render"]) => LocalPorts;
    // Where the cloned voice's reference clip lives when the voice setting is empty.
    defaultReferenceClip?: string;
    // Where the per-repo loop trees are stored (tests use a temp file, never ~/.orchestrator).
    loopTreesFile?: string;
    // The initiative loop's registry of started repos (tests use a temp file, never ~/.orchestrator).
    initiativeLoopsFile?: string;
    // Where the Control Room keeps its token and port (tests use a temp file, never ~/.orchestrator).
    controlRoomFile?: string;
    // Where the Control Room appends one line per action (tests use a temp file, never ~/.orchestrator).
    controlActivityFile?: string;
    // The Control Room's port (tests pass 0 so the OS picks one) and the repos its board lists (tests pass a temp repo).
    controlPort?: number;
    controlRepos?: () => Promise<string[]>;
    // Harness repo the poll timer's factory tick reads (tests only; production uses the harness setting).
    harness?: { repo: string; epic: string };
    // How often the PR poll runs factory tick and the initiative loop (tests use a short interval).
    prPollMs?: number;
    // Where the Sulti session's folder and id file live (tests use a temp dir, never ~/.orchestrator).
    sultiHome?: string;
    // The Voice event hub's timer (tests shorten the 20 s long poll).
    hubPorts?: HubPorts;
    // The Slack drawer's CLI runner and key file (tests stand in for `claude` and ~/.orchestrator).
    slackDrawer?: SlackDrawerDeps;
    // The panel's Rephrase model call (tests stand in for the `claude` CLI).
    rephraseAsk?: Ask;
  } = {},
) {
  // Paseo 0.11.0+ only; on an older host Kiro stays "unavailable" in the stats strip.
  server.registerUsageSource?.(kiroUsageSource());
  server.registerSettings(standupSettings);
  server.registerSettings(dashboardSettings);
  server.registerSettings(sultiSidebarSettings);
  const voiceSetting = server.registerSettings(voiceSettings);
  const budget = server.registerSettings(budgetSettings);
  const runnerSettings = server.registerSettings(agentRunnerSettings);
  const readRunnerProfileId = async () => {
    const state = await runnerSettings.read();
    return state.status === "ready" ? state.values.profileId : "";
  };
  const readAgentConfig = async (paseo: Parameters<typeof loadRunnerConfig>[0]) =>
    loadRunnerConfig(paseo, await readRunnerProfileId());
  const readLoopStepAgentConfig = async (
    paseo: Parameters<typeof loadRunnerConfig>[0],
    repo: string,
    step: import("./shared/story-method").LoopStep,
  ) =>
    orchestratorStepConfig(
      step,
      repo,
      paseo,
      await loadStepConfig(paseo, await readLoopConfig(), step, await readRunnerProfileId()),
    );
  const boardSettings = server.registerSettings(jiraBoardSettings);
  const pulseSettings = server.registerSettings(prodPulseSettings);
  const harness = server.registerSettings(harnessSettings);
  const readHarness = async () => {
    if (deps.harness) return deps.harness;
    const state = await harness.read();
    return state.status === "ready" ? state.values : { repo: "", epic: "" };
  };
  const mcp = server.registerSettings(mcpSettings);
  const readMcpExclude = async () => {
    const state = await mcp.read();
    return state.status === "ready" ? state.values.mcpExclude : [];
  };
  const git = server.registerSettings(gitSettings);
  const readInitials = async () => {
    const state = await git.read();
    return readBranchInitials(state.status === "ready" ? state.values.branchInitials : "");
  };
  server.handle(getBranchInitials, async () => ({ initials: await readInitials() }));
  server.handle(getEpicBoards, async ({ repos }, { paseo }) => {
    // The board polls every few seconds, so this keeps the loop's Paseo handle fresh for its timer.
    connection.rememberPaseo(paseo);
    return loadHarnessBoards(repos, await readHarness());
  });
  server.handle(deleteEpicInitiative, deleteInitiative);
  server.handle(listHarnessInitiatives, ({ repos }) => listHarness(repos));
  // New phase, from the Initiatives tab or `/orbit plan`: the phase's files, then its architecture session.
  const createPhase = async (input: RpcInput<typeof createHarnessEpicRpc>, paseo: PluginHandlerContext["paseo"]) => {
    const created = await createHarnessEpic(input);
    if (!created.ok || !created.epic) return { ...created, agentId: null, warning: null };
    const started = await startPhaseArchitect(
      paseo,
      { repo: input.repo, epic: created.epic },
      await readLoopStepAgentConfig(paseo, input.repo, "plan"),
    );
    return { ...created, agentId: started.agentId, warning: started.error };
  };
  server.handle(createHarnessEpicRpc, (input, { paseo }) => createPhase(input, paseo));
  server.handle(planHarnessPhaseRpc, async (input, { paseo }) =>
    startPhaseArchitect(paseo, input, await readLoopStepAgentConfig(paseo, input.repo, "plan")),
  );
  const pipeline = server.registerSettings(pipelineSettings);
  const readPipelineValues = async () => {
    const state = await pipeline.read();
    return state.status === "ready" ? state.values : null;
  };
  // Per-repo loop trees. A repo's default is built from the same config its stories run on: the host's
  // pipeline settings with the repo's own `.orchestrator/pipeline.json` applied.
  const loopTrees = createLoopTrees({
    file: deps.loopTreesFile,
    config: async (repo) => repoPipelineConfig((await readPipelineValues()) ?? pipelineSettings.schema.parse({}), repo),
  });
  server.handle(getLoopTree, ({ repo }) => loopTrees.get(repo));
  server.handle(saveLoopTree, ({ repo, tree }) => loopTrees.save(repo, tree));
  server.handle(resetLoopTree, ({ repo }) => loopTrees.reset(repo));
  server.handle(exportLoopTree, ({ repo }) => loopTrees.exportTree(repo));
  server.handle(importLoopTree, ({ repo, text }) => loopTrees.importTree(repo, text));
  server.handle(copyLoopTree, ({ from, to }) => loopTrees.copyTree(from, to));
  // Turn events, one source: the hub feeds the Mac's long poll and the Sulti router (see publishVoice).
  const voiceHub = createVoiceHub(deps.hubPorts ?? realHubPorts());
  let publishVoice: (events: VoiceEvent[]) => void = () => undefined;
  // Events go out in the order they came, even when a reply waits (up to ~3 s) on its summary.
  let publishChain: Promise<void> = Promise.resolve();
  const publishInOrder = (make: () => VoiceEvent[] | Promise<VoiceEvent[]>) => {
    publishChain = publishChain
      .then(async () => publishVoice(await make()))
      .catch((error) => console.warn("orchestrator: voice publish failed", error));
  };
  // Voice is live when a phone router is awake or the Mac's loop was awake at a poll lately; a notice published to
  // neither would be lost, so `voiceNudgeLive` is what lets a nudge count as delivered.
  let lastAwakeMacPoll = 0;
  const loopSettings = server.registerSettings(initiativeLoopSettings);
  // The Paseo setting alone, before the Control Room's own override is applied.
  const readLoopSetting = async () => {
    const state = await loopSettings.read();
    return state.status === "ready" ? state.values : DEFAULT_LOOP_CONFIG;
  };
  // What the loop, the factory and the board read: the Control Room's parallel override wins over the setting.
  const readLoopConfig = async () =>
    withParallelOverride(
      await readLoopSetting(),
      loadControlRoomState(deps.controlRoomFile ?? defaultControlRoomFile()).parallel,
    );
  // Loop steps load the drawer's extras whether or not the Story pipeline is switched on (d2).
  const readLoopPipeline = async () => {
    const values = await readPipelineValues();
    return values ? { phases: values.phases, sources: values.sources } : { phases: DEFAULT_PHASES, sources: [] };
  };
  // What the cost cap and the round 3 nudge read: the base cap and the telemetry rows. The loop and the factory share it.
  const readCost: ReadCost = {
    cap: async () => {
      const state = await budget.read();
      return (state.status === "ready" ? state.values : budgetSettings.schema.parse({})).storyCapUsd;
    },
    rows: () => readTelemetry(),
  };
  const initiativeLoop = createInitiativeLoop(
    readLoopConfig,
    async (host, step, loop) =>
      loadStepConfig({ config: { get: () => host.readRunnerProfiles() } }, loop, step, await readRunnerProfileId()),
    readLoopPipeline,
    readInitials,
    readCost,
    (sessionId) => publishVoice([{ type: "notice", kind: "costCap", sessionId }]),
    // The loop leaves a story to the factory tick when a slice of the harness repo's factory names it.
    async () => {
      const { repo } = await readHarness();
      return repo ? namedStories(repo) : new Set<string>();
    },
    // A slice agent's labels name its slice; its factory is the harness repo's.
    async () => (await readHarness()).repo ?? null,
    // The round 3 nudge: said through Voice only while someone is listening, else it stays pending and the loop tries again.
    (sessionId, _line, detail) => {
      if (!voiceNudgeLive(Date.now(), sulti.listening(), lastAwakeMacPoll)) return false;
      publishVoice([{ type: "notice", kind: "roundCap", sessionId, ...(detail ? { detail } : {}) }]);
      return true;
    },
    deps.initiativeLoopsFile,
    // Manager push: what needs the human goes to the repo's factory manager; its record sits beside the registry.
    createManagerPush(deps.initiativeLoopsFile ? join(dirname(deps.initiativeLoopsFile), "manager-push.json") : managerPushFile()),
  );
  // Every handler and event that gets a Paseo handle remembers it here: it arms the loop and is the handle the context watch reads.
  const connection = createControlRoomConnection({ loop: initiativeLoop, probeEveryMs: 30_000, probeTimeoutMs: 5_000 });
  // `orbit start` starts the loop here. The Initiatives tab's Start buttons and the loop start file file slices for
  // the factory manager instead (`fileInitiativeRpc`, `fileForManager`).
  const startLoop = (input: RpcInput<typeof startInitiativeLoop>, paseo: PluginHandlerContext["paseo"]) =>
    initiativeLoop.start(paseoLoopHost(paseo), input);
  server.handle(startInitiativeLoop, (input, { paseo }) => startLoop(input, paseo));
  server.handle(stopInitiativeLoop, (input) => initiativeLoop.stop(input));
  // Ticket start and promote file slices into the harness repo's factory; the manager decides when they run.
  const fileForManager = (paseo: PluginHandlerContext["paseo"]) => async (input: { repo: string; initiative: string }) => {
    const { repo } = await readHarness();
    if (!repo) throw new Error("Pick a harness repo in settings first.");
    const { ids, warning } = await fileInitiative(repo, input, { paseo });
    if (warning) console.warn("orchestrator: filed slices but the manager wasn't told:", warning);
    return ids;
  };
  // The Initiatives tab's Start buttons and the Start input's typed text. Files that land stay `ok` when only the
  // steer fails: the slice waits in the inbox for the manager's next read.
  const filing = async (file: (root: string) => Promise<Filed>) => {
    const { repo } = await readHarness();
    if (!repo) return { ok: false, error: "Pick a harness repo in settings first.", slices: [], warning: null };
    try {
      const { ids, warning } = await file(repo);
      return { ok: true, error: null, slices: ids, warning };
    } catch (cause) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause), slices: [], warning: null };
    }
  };
  server.handle(fileInitiativeRpc, (input, { paseo }) =>
    filing((root) => fileInitiative(root, input, { paseo })),
  );
  server.handle(fileSliceRpc, (input, { paseo }) =>
    filing((root) => fileSlice(root, { title: input.title }, { paseo })),
  );
  server.handle(startTicketRpc, (input, { paseo }) =>
    startTicket(input, {
      readIssue: async (key) => (await readIssueStatuses([key])).get(key),
      file: fileForManager(paseo),
    }),
  );
  server.handle(promoteSessionToStory, async (input, { paseo }) => {
    const fail = (error: string) => ({ ok: false, error, ticketKey: null, agentId: null });
    try {
      const workspace = paseo.workspaces.ref(input.workspaceId);
      const repo = workspace.directory ?? (await workspace.refresh())?.workspaceDirectory ?? null;
      if (!repo) return fail("That workspace has no directory on disk.");
      const result = await startLocalTicket(
        { repo, title: input.title, kind: input.kind },
        { file: fileForManager(paseo) },
      );
      return { ok: result.ok, error: result.error, ticketKey: result.key, agentId: result.agentId };
    } catch (cause) {
      return fail(cause instanceof Error ? cause.message : String(cause));
    }
  });
  server.handle(openPhasePlanRpc, openPhasePlan);
  server.handle(refreshPhasePlanRpc, refreshPhasePlan);
  server.handle(registerMcpScopeRpc, (input) => {
    registerMcpScope(input);
    return { ok: true as const };
  });
  const context = server.registerSettings(contextSettings);
  let replayPaseo: PluginHandlerContext["paseo"] | null = null;
  const memoryReplay =
    deps.replay ??
    createMemoryReplay(
      realReplayPorts(
        () => replayPaseo,
        async (paseo) =>
          // The replayed Review runs on the Review step's default model.
          loadStepConfig(
            paseo,
            await loopSettings.read().then((state) => (state.status === "ready" ? state.values : DEFAULT_LOOP_CONFIG)),
            "review",
            await readRunnerProfileId(),
          ),
      ),
    );
  let replaying = false;
  // The ⌘K RPC and the start file both start the replay here, so they make the same checks.
  const startReplay = async (input: RpcInput<typeof startMemoryReplay>, paseo: PluginHandlerContext["paseo"]) => {
    replayPaseo = paseo;
    connection.rememberPaseo(paseo);
    if (replaying || memoryReplay.pendingAgents().length > 0) throw new Error("A memory replay is already running.");
    const corpus = readCorpus(input.root, input.controls);
    // The judge runs on the one-shot model (server/ask.ts); without one, every round would come back with no verdict.
    const unavailable = await (deps.askUnavailable ?? (() => askUnavailable()))();
    if (unavailable) throw new Error(`The replay judge can't run: ${unavailable} Then start the replay again.`);
    const costCap = input.costCap ?? readCostCap(input.root) ?? DEFAULT_COST_CAP_USD;
    const arms = readArms(input.root);
    const run = readRunName(input.root);
    const runDir = join(input.root, ".harness", "replay", run);
    replaying = true;
    void memoryReplay
      .replay(corpus, { run, root: input.root, runDir, costCap, arms })
      .catch((error) => console.warn("orchestrator: memory replay failed", error))
      .finally(() => {
        replaying = false;
      });
    return { run, rounds: corpus.length, costCap, runDir };
  };
  // Slack drawer: polling starts on the first request, so it costs nothing until the drawer is opened.
  // Host notifications arrived in Paseo 0.19; older hosts simply get none.
  const hostNotify = (server as { notifications?: Notify }).notifications;
  const slackDrawer = new SlackDrawerPoller({ notify: hostNotify, ...deps.slackDrawer });
  server.handle(getSlackDrawer, async () => (await slackDrawer.ensureStarted(), slackDrawer.digest()));
  server.handle(refreshSlackDrawer, async () => (await slackDrawer.ensureStarted(), slackDrawer.refresh()));
  server.handle(dismissSlackItem, async ({ key }) => (await slackDrawer.ensureStarted(), slackDrawer.dismiss(key)));
  server.handle(startMemoryReplay, (input, { paseo }) => startReplay(input, paseo));
  const transcribe = createTranscriber(realTranscribePorts());
  server.handle(transcribeVoice, (input) => transcribe(input));
  const loadWakeModel = createWakeModelLoader(realWakeModelPorts());
  server.handle(voiceWakeModel, ({ model }) => loadWakeModel(model));
  const readPolicy = async () => {
    const state = await context.read();
    return state.status === "ready" ? state.values : DEFAULT_CONTEXT_CONFIG;
  };
  const readAutoCompact = async () => {
    const state = await context.read();
    return state.status === "ready" ? state.values.autoCompact : true;
  };
  const contextWatch = createContextWatch(paseoPort(() => connection.paseo(), readPolicy, readAutoCompact, initiativeLoop));
  server.handle(contextAct, (input, { paseo }) => {
    connection.rememberPaseo(paseo);
    return contextWatch.act(input);
  });
  server.handle(gateAct, (input, { paseo }) => {
    // Restart goes through the context watch's fresh adapter, which uses this handle.
    connection.rememberPaseo(paseo);
    return createGateActions(loopGatePort(initiativeLoop, paseo, contextWatch)).act(input);
  });
  // Whether the loop's hold window is on now, read per action so a settings change counts.
  const holdWindowNow = async () => {
    const config = await readLoopConfig();
    return inHoldWindow(config.holdFrom, config.holdUntil, new Date());
  };
  // The hold window for the board: its label and whether it is on now; null when none is set.
  const holdWindowView = async () => {
    const config = await readLoopConfig();
    if (config.holdFrom === null || config.holdUntil === null || config.holdFrom === config.holdUntil) return null;
    const hour = (h: number) => `${h % 12 || 12} ${h < 12 ? "am" : "pm"}`;
    return {
      label: `${hour(config.holdFrom)} to ${hour(config.holdUntil)}`,
      active: inHoldWindow(config.holdFrom, config.holdUntil, new Date()),
    };
  };
  const roomFile = deps.controlRoomFile ?? defaultControlRoomFile();
  // The Rerun tests action's port: one run per checkout, through the registry the coverage route also reads.
  const rerunPort: RerunPort = { start: async (r) => startRerun({ repos: await controlRepos(), registry: rerunRegistry, ...r }) };
  server.handle(controlAct, async (input, { paseo }) => {
    connection.rememberPaseo(paseo);
    return dispatch(
      input,
      withControlRoomSettings(
        {
          port: loopGatePort(initiativeLoop, paseo, contextWatch),
          loop: initiativeLoop,
          stateFile: roomFile,
          parallelSetting: async () => (await readLoopSetting()).parallel,
          loopHost: paseoLoopHost(paseo),
          connected: connection.connected,
          activityFile: deps.controlActivityFile,
          listedRepos: controlRepos,
          holdWindow: await holdWindowNow(),
          rerun: rerunPort,
        },
        roomFile,
      ),
    );
  });
  // The Control Room: one loopback server, started the first time the badge asks, stopped by the cleanup below.
  let projectRoots: { at: number; roots: string[] } | null = null;
  let lastBoard: { signature: string; board: Awaited<ReturnType<typeof buildBoard>> } | null = null;
  const controlRepos = async () => {
    if (deps.controlRepos) return deps.controlRepos();
    const roots = new Set<string>(readRegistry(deps.initiativeLoopsFile ?? initiativeLoopsFile()));
    const { repo } = await readHarness();
    if (repo) roots.add(repo);
    // Paseo's project roots change rarely: ask at most once every 30 s, like the connection probe.
    if (await connection.connected()) {
      if (!projectRoots || Date.now() - projectRoots.at > 30_000) {
        try {
          const listed = (await connection.paseo()?.projects.list()) as { projects?: { projectRootPath: string }[] } | undefined;
          projectRoots = { at: Date.now(), roots: (listed?.projects ?? []).map((project) => project.projectRootPath) };
        } catch {
          // The registry and the harness repo still list.
        }
      }
      for (const root of projectRoots?.roots ?? []) roots.add(root);
    }
    return [...roots].filter((root) => existsSync(initiativesDir(root)));
  };
  // The plugin checkout and the revision it was at when this process loaded, read once at load. Never throws.
  const pluginLoad: Promise<PluginLoad> = (async () => {
    const dir = findPluginDir(typeof __dirname === "string" ? __dirname : process.cwd()) ?? installedPluginDir();
    if (!dir) return { dir: "", loaded: null, reason: "no plugin folder was found" };
    const read = await readLoadedRevision(dir);
    return "reason" in read ? { dir, loaded: null, reason: read.reason } : { dir, loaded: read.loaded };
  })().catch((error): PluginLoad => ({ dir: "", loaded: null, reason: String(error) }));
  // Board polling asks often; git runs again only when the checkout's HEAD or FETCH_HEAD or a story file changed.
  let heldLive: { stamp: string; value: Promise<Awaited<ReturnType<typeof liveStatus>>> } | null = null;
  const pluginLive = async () => {
    const plugin = await pluginLoad;
    const repos = await controlRepos();
    const stamp = `${plugin.dir ? await pluginStamp(plugin.dir) : "none"}|${boardSignature(repos, true)}`;
    if (heldLive?.stamp === stamp) return heldLive.value;
    const value = (async () => {
      try {
        return await liveStatus({ plugin, repos: await liveRepos(repos, gitOrigin) });
      } catch (error) {
        return await liveStatus({ plugin: { ...plugin, loaded: null, reason: String(error) }, repos: [] });
      }
    })();
    heldLive = { stamp, value };
    return value;
  };
  // A pull or fetch drops the held status.
  const pluginPortFor = pluginPort({ load: () => pluginLoad, live: pluginLive, changed: () => { heldLive = null; } });
  // Live for a merge commit, only for a repo whose origin is the plugin's own; no merge commit or no plugin
  // match is unknown, never guessed. Origins are cached for a minute, so a Landed read runs git once per repo.
  const originCache = new Map<string, { at: number; origin: Promise<string | null> }>();
  const originOf = (dir: string) => {
    const hit = originCache.get(dir);
    if (hit && Date.now() - hit.at < 60_000) return hit.origin;
    const origin = gitOrigin(dir);
    originCache.set(dir, { at: Date.now(), origin });
    return origin;
  };
  const commitLive = async (repo: string, commit: string | null): Promise<"live" | "not-live" | "unknown"> => {
    const plugin = await pluginLoad;
    if (!commit || !plugin.dir || !plugin.loaded) return "unknown";
    const [mine, theirs] = await Promise.all([originOf(plugin.dir), originOf(repo)]);
    if (!mine || !theirs || normalizeRemote(mine) !== normalizeRemote(theirs)) return "unknown";
    return (await storyLive(plugin.dir, plugin.loaded, commit)).state;
  };
  const controlBoard = async () => {
    const base = await baseBoard();
    const live = await pluginLive();
    return withLive(base, live);
  };
  const baseBoard = async () => {
    const repos = await controlRepos();
    const connected = await connection.connected();
    // Rebuild only when a story, phase or worktree file, the connection or the minute changed.
    // The parallel override and the setting change the loop view without touching a story file.
    const controlState = loadControlRoomState(roomFile);
    const parallelSetting = (await readLoopSetting()).parallel;
    const signature = `${boardSignature(repos, connected)}|${parallelSetting}|${controlState.parallel}`;
    if (lastBoard?.signature === signature) return withBoardSettings(lastBoard.board, roomFile);
    const { repo } = await readHarness();
    const named = repo ? await namedStories(repo) : new Set<string>();
    const repoUrls: Record<string, string> = {};
    for (const root of repos) repoUrls[root] = await githubUrl(root);
    const board = buildBoard({
      repos,
      connected,
      repoUrls,
      rows: await readTelemetry(),
      baseCap: await readCost.cap(),
      adopted: (path) => named.has(storyKey(path)),
      holdWindow: await holdWindowView(),
      parallelSetting,
      parallelOverride: controlState.parallel,
      autoConfirm: controlState.autoConfirm,
      now: new Date(),
    });
    lastBoard = { signature, board };
    return withBoardSettings(board, roomFile);
  };
  // One background `testorch test` run per checkout, started by the Rerun tests button.
  const rerunRegistry = createRerunRegistry({ spawn: (cmd, args, opts) => spawn(cmd, args, { ...opts, stdio: ["ignore", "ignore", "pipe"], shell: process.platform === "win32", windowsHide: true }) });
  let consoleServer: Promise<ConsoleServer> | null = null;
  const ensureConsoleServer = () => {
    consoleServer ??= startConsoleServer({
      port: deps.controlPort ?? PREFERRED_PORT,
      stateFile: roomFile,
      // Paseo's CJS bundle has __dirname; the ES-module test run starts from the repo folder.
      webDir: pluginWebDir(typeof __dirname === "string" ? __dirname : process.cwd()),
      board: controlBoard,
      live: pluginLive,
      coverage: async (route, params) =>
        serveCoverage({ repos: await controlRepos(), route, params, registry: rerunRegistry }),
      landed: async (params) =>
        resolveLanded({
          repos: await controlRepos(),
          repo: params.repo,
          initiative: params.initiative,
          phase: params.phase,
          q: params.q,
          // Live only for a repo whose origin is the plugin's own; no merge commit or no plugin match is unknown, never guessed.
          liveOf: commitLive,
        }),
      story: async (params) => {
        const repos = await controlRepos();
        const { id } = params;
        const needsYou = (await controlBoard()).needsYou;
        return resolveStory({
          repos,
          repo: params.repo,
          initiative: params.initiative,
          id,
          numstat: mergeNumstat,
          worktreeNumstat,
          // An open story with no snapshot yet shows its worktree's coverage on the file rows.
          liveCoverage: async (checkout, base) => (await coverageView({ checkout, base, source: "worktree" })).files,
          // Live only for a repo whose origin is the plugin's own; no merge commit or no plugin match is unknown, never guessed.
          live: commitLive,
          // The story's own lines from its initiative's activity file; resolveStory only reads this once repo, initiative and id are plain and listed.
          activity: () => readActivity([activityFile(join(initiativesDir(params.repo), params.initiative))], {}).filter((e) => e.story === id),
          card: (ref) => needsYou.find((c) => c.story?.repo === ref.repo && c.story.initiative === ref.initiative && c.story.storyId === ref.storyId) ?? null,
        });
      },
      agentLog: async (params) => {
        const paseo = connection.paseo();
        return resolveAgentLog({
          repos: await controlRepos(),
          repo: params.repo,
          initiative: params.initiative,
          story: params.story,
          tail: paseo && (await connection.connected()) ?(agent, options) => paseoLoopHost(paseo).timelineTail(agent, options) : null,
        });
      },
      activity: async ({ who, limit }) => {
        // Every listed repo's initiative files plus the global file that holds H1-era and unlisted-repo lines.
        const files = [deps.controlActivityFile ?? ACTIVITY_FILE];
        for (const repo of await controlRepos()) for (const slug of dirsIn(initiativesDir(repo))) files.push(activityFile(join(initiativesDir(repo), slug)));
        return readActivity(files, { who, limit });
      },
      act: async (input) => {
        // The server only starts from a handler that remembered a handle, so this is a guard.
        const paseo = connection.paseo();
        // The plugin actions are git only, so they run without Paseo.
        const action = (input as { action?: unknown } | null)?.action;
        if (typeof action === "string" && (PLUGIN_ACTIONS as readonly string[]).includes(action)) {
          return dispatch(
            input,
            pluginOnlyContext({
              plugin: pluginPortFor,
              rerun: rerunPort,
              connected: connection.connected,
              activityFile: deps.controlActivityFile,
            }),
          );
        }
        if (!paseo) return { ok: false, error: "Not connected — open the Control Room from Paseo", state: null, agentId: null, undo: null, confirm: null };
        return dispatch(
          input,
          withControlRoomSettings(
            {
              port: loopGatePort(initiativeLoop, paseo, contextWatch),
              loop: initiativeLoop,
              stateFile: roomFile,
              parallelSetting: async () => (await readLoopSetting()).parallel,
              loopHost: paseoLoopHost(paseo),
              connected: connection.connected,
              activityFile: deps.controlActivityFile,
              listedRepos: controlRepos,
              holdWindow: await holdWindowNow(),
            },
            roomFile,
          ),
        );
      },
    });
    consoleServer.catch(() => {
      consoleServer = null;
    });
    return consoleServer;
  };
  const stopConsoleServer = () => {
    const starting = consoleServer;
    consoleServer = null;
    void starting?.then((started) => started.stop()).catch(() => undefined);
  };
  server.handle(controlBadge, async (_input, { paseo }) => {
    connection.rememberPaseo(paseo);
    const [started, board] = await Promise.all([ensureConsoleServer(), controlBoard()]);
    return { url: started.url, needsYou: board.needsYou.length, running: board.running.length, connected: board.connected };
  });
  server.handle(contextSessionsRpc, ({ agentIds }, { paseo }) => {
    connection.rememberPaseo(paseo);
    return contextWatch.sessions(agentIds);
  });
  server.handle(contextSummaryRpc, ({ since, today }) => summariseTelemetry(since, undefined, today));
  server.handle(planUsageRpc, (_input, { paseo }) => readPlanUsage(paseo));
  server.handle(storyContextRpc, (input, { paseo }) => {
    connection.rememberPaseo(paseo);
    return loadStoryContext(input, {
      live: (agentId) => contextWatch.live(agentId),
      rows: () => readTelemetry(),
      policy: readPolicy,
    });
  });
  const readPipeline = async () => {
    const values = await readPipelineValues();
    return values?.enabled ? values : null;
  };
  const loop = createLoopAdvance((paseo, fresh) =>
    closeMergedStories(paseo, fresh, readPipeline),
  );
  server.handle(getSkillCatalog, async () => loadCatalog((await readPipelineValues())?.sources ?? []));
  server.handle(addSkillSource, ({ location }) => addSource(location));
  server.handle(checkSkillSource, async ({ id }) => {
    const source = (await readPipelineValues())?.sources.find((s) => s.id === id);
    if (!source) {
      return { ok: false, error: "That source is not connected.", head: null, commits: [], changedSkills: [] };
    }
    return checkSource(source);
  });
  server.handle(removeSkillSource, ({ id }) => removeSourceCheckout(id));
  server.handle(searchSkillRegistry, async ({ query }) =>
    searchSkillsSh(query, { fetch, sources: (await readPipelineValues())?.sources ?? [] }),
  );
  server.handle(attachSkill, async ({ query }) => attachSkills(query, (await readPipelineValues())?.sources ?? []));
  server.handle(startPipelineStory, async (input, { paseo }) => {
    const config = await readPipeline();
    if (!config) {
      throw new Error("The Story pipeline is off. Turn it on in Skills first.");
    }
    return startStory(paseo, config, input, await readAgentConfig(paseo));
  });
  server.handle(listOrchestrationSchedules, listSchedules);
  server.handle(listOrchestrationParents, listParents);
  server.handle(listJiraBoards, async () => {
    const settings = await boardSettings.read();
    return listAccessibleJiraBoards(settings.status === "ready" ? settings.values.boardFilter : undefined);
  });
  server.handle(getJiraBoard, loadJiraBoard);
  server.handle(listJiraPullRequests, loadJiraPullRequests);
  server.handle(moveJiraIssue, moveIssueToColumn);
  server.handle(getDailyVerse, () => loadDailyVerse());
  server.handle(getProdPulse, () => loadProdPulse());
  server.handle(getProdPulseAutomation, () => loadProdPulseAutomation());
  // Off by default: schedules spend Claude credits, so they only appear once the drawer's
  // Automation switch is turned on. Off pauses them; nothing is ever deleted.
  let lastAutoSchedule: boolean | null = null;
  const syncPulseSettings = async (state: Awaited<ReturnType<typeof pulseSettings.read>>) => {
    if (state.status !== "ready" || state.values.autoSchedule === lastAutoSchedule) {
      return;
    }
    const first = lastAutoSchedule === null;
    lastAutoSchedule = state.values.autoSchedule;
    // At startup an off setting does nothing, so schedules made outside the plugin are left alone.
    if (first && !lastAutoSchedule) {
      return;
    }
    await applyProdPulseAutomation(lastAutoSchedule).catch(() => undefined);
  };
  const offPulseSettings = pulseSettings.subscribe(syncPulseSettings);
  void pulseSettings.read().then(syncPulseSettings, () => undefined);
  server.handle(listOrchestrationFolders, listFolders);
  server.handle(upsertOrchestrationStandupNote, upsertStandupNote);
  server.handle(listOrchestrationStandupTodos, listStandupTodos);
  server.handle(saveOrchestrationStandupTodos, saveStandupTodos);
  server.handle(listOrchestrationStandupWork, () => listMyWorkStories());
  server.handle(detectOrchestrationObsidian, detectObsidian);
  server.handle(listOrchestrationTemplates, listTemplates);
  server.handle(listOrchestrationMergedPrs, (_input, { paseo }) => {
    loop.rememberPaseo(paseo);
    return listMergedPrs();
  });
  const offBeforeCreate = server.before("agent.create", async ({ request }, { paseo }) => {
    const hostServers = pickMcpServers(
      await readHostMcpServers(request.config.cwd),
      mcpScopeFor(request.config.cwd),
      await readMcpExclude(),
    );
    const withServers =
      Object.keys(hostServers).length === 0
        ? request
        : {
            ...request,
            config: {
              ...request.config,
              mcpServers: {
                ...request.config.mcpServers,
                ...hostServers,
              },
            },
          };
    // Only voice-marked creates need the profile; a failed config read never blocks the create.
    if (request.env?.[VOICE_SESSION_ENV] !== "1") {
      const managed = applySultiSession(applyFactoryManager(withServers));
      return managed === request ? undefined : managed;
    }
    let profile = null;
    try {
      const state = await voiceSetting.read();
      profile = voiceProfileFor(
        profilesFromConfigGet(await paseo.config.get()),
        state.status === "ready" ? state.values.profile : "",
      );
    } catch (error) {
      console.warn("orchestrator: voice profile lookup failed", error);
    }
    return applyFactoryManager(applyVoiceSession(withServers, profile));
  });
  const offWorkspaceCreated = server.on("workspace.created", ({ workspace }) => {
    scopeWorkerWorkspace(workspace);
  });
  // The Story pipeline's CI watch runs on the tick, with the handle the last event gave.
  let pipelinePaseo: Parameters<typeof loop.rememberPaseo>[0] | null = null;
  // Set on every turn event: the resume fires later, from a timer, after the event has gone.
  let voicePaseo: Parameters<typeof loop.rememberPaseo>[0] | null = null;
  const voiceResume = createVoiceResume({
    send: async (agentId, text) => {
      if (voicePaseo) await voicePaseo.agents.ref(agentId).send(text);
    },
  });
  // The helper's ports read Paseo through this stand-in, which always points at the handle the last RPC gave.
  let helperPaseo: Parameters<typeof loop.rememberPaseo>[0] | null = null;
  const helperCwd = deps.voiceHelperCwd ?? VOICE_HELPER_CWD;
  const helperPorts = paseoVoiceHelperPorts(
    new Proxy({} as NonNullable<typeof helperPaseo>, { get: (_target, key) => helperPaseo![key as keyof typeof helperPaseo] }),
    helperCwd,
  );
  const voiceHelper = createVoiceHelper(helperPorts);
  // A second small agent writes the spoken summary of each long reply; it lives and dies with the interpret helper.
  const replySummary = createReplySummary(helperPorts);
  // Turn ends carry no labels, so the helper is also known by its own folder: a turn that ends just
  // after voice turns off (the id already forgotten) must still stay telemetry only.
  const isVoiceHelper = (agent: { id: string; cwd: string }) =>
    agent.id === voiceHelper.agentId() || resolve(agent.cwd) === resolve(helperCwd);
  // One interpret service for the Mac's RPCs and Sulti: it owns the switch, the helper's lifecycle and the fallback.
  const voiceInterpretService = createVoiceInterpret({
    start: async () => {
      await mkdir(helperCwd, { recursive: true });
      // One read per start, so the helper and the summariser always share a provider; anything unreadable or unknown is Claude.
      const state = await voiceSetting.read().catch(() => null);
      const provider = state?.status === "ready" && state.values.provider === "cursor" ? "cursor" : "claude";
      await Promise.all([voiceHelper.start(provider), replySummary.start(provider).catch((error) => console.warn("orchestrator: reply summary start failed", error))]);
    },
    stop: async () => {
      await Promise.all([voiceHelper.stop(), replySummary.stop()]);
    },
    interpret: (req) => voiceHelper.interpret(req),
    agentId: () => voiceHelper.agentId(),
  });
  server.handle(voiceHelperStart, async (_input, { paseo }) => {
    helperPaseo = paseo;
    await voiceInterpretService.start();
    return { ok: true };
  });
  server.handle(voiceHelperStop, async (_input, { paseo }) => {
    helperPaseo = paseo;
    await voiceInterpretService.stop();
    return { ok: true };
  });
  server.handle(voiceHelperSwitch, (input, { paseo }) => {
    helperPaseo = paseo;
    if (input.enabled !== undefined) voiceInterpretService.setEnabled(input.enabled);
    return { enabled: voiceInterpretService.enabled() };
  });
  server.handle(voiceInterpret, (input, { paseo }) => {
    helperPaseo = paseo;
    return voiceInterpretService.interpret(input.transcript, { sessionId: input.sessionId, sessions: input.sessions });
  });
  // The Mac's voice target as its last events poll reported it: its replies are said by the Mac's loop, so they get a summary.
  let macTarget: string | null = null;
  // Whether the phone plays lines in the cloned voice (voice.phoneAudio) is read once and kept current.
  const voice = voiceSetting;
  let phoneAudio = false;
  let referenceClip = "";
  // Ignore me: closed until the saved value is known, open if it can't be read (see server/voice/mic-off-gate.ts).
  const micOffGate = createMicOffGate(() => voice.read());
  const syncVoice = (state: Awaited<ReturnType<typeof voice.read>>) => {
    phoneAudio = state.status === "ready" && state.values.phoneAudio;
    referenceClip = state.status === "ready" ? state.values.referenceClip : "";
    micOffGate.sync(state);
  };
  const offVoiceSettings = voice.subscribe(syncVoice);
  void voice.read().then(syncVoice, () => undefined);
  void micOffGate.start();
  // The Speaker: the one voice for the Mac (voice runner, Speak replies, Sulti) and the phone. Its workers start now, so the cloned voice is
  // warm at launch, and stop on cleanup. Until they are up it answers "loading" and the Mac falls back to `say`.
  const speakerPorts = (deps.speakerPorts ?? realSpeakerPorts)(() =>
    resolveReferenceClip(referenceClip, existsSync, deps.defaultReferenceClip ?? DEFAULT_REFERENCE_CLIP),
  );
  const speak = createSpeaker(speakerPorts);
  server.handle(voiceSpeak, (input) => speak(input));
  speakerPorts.start();
  // Spoken replies on the Mac: a switched-on session says the short line (or, in full mode, the whole message) of each completed reply.
  const localVoice = createLocalVoice((deps.localPorts ?? realLocalPorts)(speak));
  const speakReplies = createSpeakReplies({ speak: (text) => localVoice.speak(text), hush: () => localVoice.hush() });
  server.handle(speakRepliesSet, async ({ agentId, mode }) => {
    await speakReplies.set(agentId, mode);
    return { ok: true };
  });
  server.handle(speakRepliesState, () => ({ modes: speakReplies.modes() }));
  const offTurnEnded = server.on("agent.turn_ended", (event, { paseo }) => {
    voicePaseo = paseo;
    // The Voice helper's own turns are telemetry only: its spend reaches the context card, and nothing
    // else (resume, loop, pipeline) may act on it.
    if (isVoiceHelper(event.agent)) {
      connection.rememberPaseo(paseo);
      void contextWatch.onTurnEnded(event).catch((error) => console.warn("orchestrator: context watch failed", error));
      return;
    }
    voiceResume.onTurnEnded(event);
    // A memory replay's agent is the runner's business only: the telemetry row first, then its result row.
    if (memoryReplay.pendingAgents().includes(event.agent.id)) {
      replayPaseo = paseo;
      connection.rememberPaseo(paseo);
      void contextWatch
        .onTurnEnded(event)
        .catch((error) => console.warn("orchestrator: context watch failed", error))
        .then(() =>
          event.outcome.kind === "completed"
            ? memoryReplay.onTurnEnded({ agentId: event.agent.id })
            : memoryReplay.onAgentFailed({
                agentId: event.agent.id,
                error: event.outcome.kind === "failed" ? event.outcome.error.message : `canceled: ${event.outcome.reason}`,
              }),
        )
        .catch((error) => console.warn("orchestrator: memory replay failed", error));
      return;
    }
    // A session set to speak replies is heard on one device only. Phone active with voice.phoneAudio on: its reply goes through the
    // router as a watched reply (a `voice-line`), and the Mac stays quiet. Otherwise the Speaker plays it on the Mac and its reply is
    // kept from the Mac and Sulti, so it is never said twice.
    // A reply is never heard nowhere: if every phone loop is asleep it would drop the watched reply, so the Mac plays it instead.
    const picked = speakRoute({
      pill: speakReplies.has(event.agent.id),
      phoneActive: sultiConnection?.isActive(Date.now()) ?? false,
      phoneAudio,
    });
    const route = picked === "phone" && !sulti.listening() ? "mac" : picked;
    if (route !== "phone") speakReplies.onTurnEnded(event);
    const events = turnEvents(event, { watched: route === "phone" }).filter((e) => !(e.type === "reply" && route === "mac"));
    // Only a reply a loop will say gets a summary: watched, or from a phone router's or the Mac's target (a Mac-route reply is filtered above). Off or late, it goes without.
    publishInOrder(async () =>
      Promise.all(
        events.map(async (e) => {
          if (e.type !== "reply" || !(e.watched || sulti.speaks(e.sessionId) || e.sessionId === macTarget) || !voiceInterpretService.enabled()) return e;
          const summary = await replySummary.summarize(e.text).catch(() => null);
          return summary ? { ...e, summary } : e;
        }),
      ),
    );
    loop.rememberPaseo(paseo);
    pipelinePaseo = paseo;
    void loop.onTurnEnded(event);
    void advancePipeline(paseo, event, readPipeline, readAgentConfig).catch((error) => {
      console.warn("orchestrator: pipeline advance failed", error);
    });
    // A factory slice's seat first: the stuck check on its story. The initiative loop ignores those agents.
    void factorySeatTurnEnded(paseo, event, {
      readFactoryRoot: async () => (await readHarness()).repo ?? null,
      readConfig: readLoopConfig,
      steer: (root, line, api, mission) => steerManager(root, line, neverSulti(api), mission),
      report: (root, line, api, mission) => steerSulti(root, line, api, mission, deps.sultiHome),
    }).catch((error) => {
      console.warn("orchestrator: factory seat check failed", error);
    });
    // Mapped inside the chain, so an event the loop can't read is a warning, not a throw in the hook.
    void Promise.resolve()
      .then(() => initiativeLoop.onTurnEnded(paseoLoopHost(paseo), loopTurnEnded(event)))
      .catch((error) => {
        console.warn("orchestrator: initiative loop failed", error);
      });
    connection.rememberPaseo(paseo);
    void contextWatch.onTurnEnded(event).catch((error) => {
      console.warn("orchestrator: context watch failed", error);
    });
  });
  // Paseo hands the plugin its API only inside events and RPCs, and the tick does nothing until it
  // has one. Any session event arms it, so after a restart supervision resumes as soon as a session
  // opens or starts a turn, not only at the next turn end.
  const arm = (paseo: Parameters<typeof loop.rememberPaseo>[0]) => {
    loop.rememberPaseo(paseo);
    connection.rememberPaseo(paseo);
    pipelinePaseo = paseo;
  };
  const offSessionOpen = server.before("agent.session_open", (_input, { paseo }) => {
    arm(paseo);
  });
  const offTurnStarted = server.on("agent.turn_started", (event, { paseo }) => {
    arm(paseo);
    voiceResume.onTurnStarted(event.agent.id);
    speakReplies.onTurnStarted(event.agent.id);
  });
  const offAgentCreated = server.on("agent.created", (_event, { paseo }) => arm(paseo));
  const offPermissionRequested = server.on("agent.permission_requested", (event, { paseo }) => {
    arm(paseo);
    publishInOrder(() => permissionEvents(event));
    // Mapped inside the chain, so an event the loop can't read is a warning, as before, not a throw in the hook.
    void Promise.resolve()
      .then(() => initiativeLoop.onPermissionRequested(paseoLoopHost(paseo), loopPermissionRequested(event)))
      .catch((error) => {
        console.warn("orchestrator: loop permission request failed", error);
      });
  });
  const offPermissionResolved = server.on("agent.permission_resolved", (event, { paseo }) => {
    arm(paseo);
    void initiativeLoop.onPermissionResolved(paseoLoopHost(paseo), loopPermissionResolved(event)).catch((error) => {
      console.warn("orchestrator: loop permission resolve failed", error);
    });
  });
  void loop.seedMergedPrs();
  const timer = setInterval(() => {
    void pollTick(loop, initiativeLoop);
    const paseo = pipelinePaseo;
    if (paseo) {
      void watchPipelinePrs(paseo, readPipeline, readAgentConfig).catch((error) => {
        console.warn("orchestrator: pipeline CI watch failed", error);
      });
      void readHarness()
        .then(({ repo }) => {
          if (!repo) return;
          return runFactoryTick(repo, factoryPorts(repo, paseo));
        })
        .catch((error) => {
          console.warn("orchestrator: factory tick failed", error);
        });
    }
  }, deps.prPollMs ?? PR_POLL_MS);
  timer.unref?.();
  // A Claude session starts the replay by writing the start file; any Paseo handle we have seen will do.
  const replayStart = deps.replayStart ?? { file: REPLAY_START_FILE, everyMs: REPLAY_START_POLL_MS };
  // The tick's Paseo handle for manager steers, except that it refuses to send to the Sulti session: a manager.md that
  // names Sulti must not make the manager steer land there. Status lines reach Sulti through `steerSulti` only.
  const neverSulti = (paseo: NonNullable<typeof pipelinePaseo>): NonNullable<typeof pipelinePaseo> => ({
    ...paseo,
    agents: {
      ...paseo.agents,
      ref: (id: string) => {
        if (id === readSultiId(deps.sultiHome)) throw new Error("The tick never steers the Sulti session.");
        return paseo.agents.ref(id);
      },
    },
  });
  // What the factory tick drives slices with: loop steps, the worktree for a fresh slice, the manager steer and a message to a seat.
  const factoryPorts = (repo: string, paseo: NonNullable<typeof pipelinePaseo>): TickPaseo => ({
    agents: paseo.agents,
    noteAgents: noteFactoryAgents,
    steps: {
      api: paseo,
      readPipeline: readLoopPipeline,
      readAgentConfig: async (step, mission) =>
        hearthplayStepConfig(step, mission, paseo, async () =>
          loadStepConfig(paseo, await readLoopConfig(), step, await readRunnerProfileId())),
    },
    commit: commitStory,
    cost: readCost,
    // A seat runs on its file's profile, else its role's tier; the tick falls back to the manager's models without one.
    profiles: async () => ({ list: profilesFromConfigGet(await paseo.config.get()), runnerProfileId: await readRunnerProfileId() }),
    steer: (line, mission) => steerManager(repo, line, neverSulti(paseo), mission),
    // A line for the human goes to the Sulti session while it is live; the manager hears only what it must act on.
    report: (line, mission) => steerSulti(repo, line, paseo, mission, deps.sultiHome),
    // A merged slice closes its Jira ticket the way a merged Story does: the user's setting with the slice's repo override, read even when the Story pipeline is off.
    closeTicket: closeIssue,
    closeOnMerge: async (cwd) => repoPipelineConfig((await readPipelineValues()) ?? pipelineSettings.schema.parse({}), cwd).closeOnMerge,
    send: (agentId, text) => paseo.agents.ref(agentId).send(text),
    host: paseoLoopHost(paseo),
  });
  const paseoNow = () => connection.paseo() ?? pipelinePaseo;
  const replayStartTimer = setInterval(() => {
    void tickReplayStart(replayStart.file, () => paseoNow() !== null, (input) => startReplay(input, paseoNow()!)).catch(
      (error) => console.warn("orchestrator: replay start file failed", error),
    );
  }, replayStart.everyMs);
  replayStartTimer.unref?.();
  // The same, filing the initiative's stories for the manager.
  const loopStart = deps.loopStart ?? { file: LOOP_START_FILE, everyMs: LOOP_START_POLL_MS };
  const loopStartTimer = setInterval(() => {
    void tickLoopStart(loopStart.file, () => paseoNow() !== null, (input) => fileForManager(paseoNow()!)(input)).catch(
      (error) => console.warn("orchestrator: initiative loop start file failed", error),
    );
  }, loopStart.everyMs);
  loopStartTimer.unref?.();
  // `/orbit` (skills/plan/orbit): New phase as on the Initiatives tab; Start and Stop run the story loop directly.
  const orbit = deps.orbit ?? { file: ORBIT_FILE, everyMs: ORBIT_POLL_MS };
  const orbitTimer = setInterval(() => {
    void tickOrbit(orbit.file, () => paseoNow() !== null, {
      plan: ({ repo, initiative, phase, title }) =>
        createPhase({ repo, initiative, initiativeTitle: title, epicTitle: phase, tracker: "local" }, paseoNow()!),
      start: ({ repo, initiative }) => startLoop({ repo, initiative }, paseoNow()!),
      stop: ({ repo, initiative }) => initiativeLoop.stop({ repo, initiative }),
    }).catch((error) => console.warn("orchestrator: orbit file failed", error));
  }, orbit.everyMs);
  orbitTimer.unref?.();
  const factoryTickFile = deps.factoryTick?.file ?? FACTORY_TICK_FILE;
  const factoryTickTimer = setInterval(() => {
    const paseo = paseoNow();
    if (!paseo) return;
    void readHarness().then(({ repo }) => {
      if (!repo) return;
      return tickFactoryTickFile(
        factoryTickFile,
        () => paseoNow() !== null,
        async () => (await readHarness()).repo ?? null,
        factoryPorts(repo, paseo),
      );
    }).catch((error) => console.warn("orchestrator: factory tick file failed", error));
  }, deps.factoryTick?.everyMs ?? FACTORY_TICK_POLL_MS);
  factoryTickTimer.unref?.();
  // Sulti: a provider whose sessions route what you say (Paseo voice mode) to the target each router picks by voice.
  // Providers get no Paseo handle, so it uses the last one any event or RPC gave.
  const sultiPaseo = () => {
    const paseo = paseoNow() ?? voicePaseo ?? helperPaseo;
    if (!paseo) throw new Error("Paseo isn't ready yet. Try again in a moment.");
    return paseo;
  };
  const liveAgents = async () => {
    const listed = await sultiPaseo().agents.list({ filter: { includeArchived: false }, page: { limit: 200 } });
    return listed.entries.map((entry) => entry.agent).filter((agent) => agent.status !== "closed" && !agent.archivedAt);
  };
  const sulti = createSultiRouter({
    sessions: async () => splitSessions(await liveAgents()),
    // "Status": the same live agents; the line itself is built in shared/voice/voice-status.ts.
    status: liveAgents,
    send: (sessionId, text) => sultiPaseo().agents.ref(sessionId).send(text, { activeTurnBehavior: "steer" }),
    interpreter: voiceInterpretService,
    create: voiceSessionCreator(sultiPaseo),
    // The Sulti session, the default target of a router that has none.
    sulti: async () => ensureSulti(sultiPaseo(), deps.sultiHome),
    // "Where are we": a cheap one-shot over the factory's files, so the manager isn't woken. Null when there is no factory.
    factoryStatus: async () => {
      const { repo } = await readHarness();
      if (!repo) return null;
      return factoryStatus([repo], {
        ask: defaultAsk(),
        unavailable: deps.askUnavailable ?? (() => askUnavailable()),
        alive: async (id) => !isDead((await sultiPaseo().agents.ref(id).refresh())?.agent),
      });
    },
    // "Good morning, Sulti": weather, the verse, your Jira stories and the priority initiative, one beat at a time.
    brief: createMorningBrief({
      weather: () => fetchWeather(),
      verse: () => loadDailyVerse(),
      stories: () => listMyWorkStories(),
      boards: async () => {
        const { repo } = await readHarness();
        return repo ? (await loadHarnessBoards([repo], await readHarness())).boards : [];
      },
    }),
  });
  // What each event says to the phone: the router steps it into every router's loop, and the open voice-mode
  // session says (or is owed) the lines. The Mac reads the same events from the hub.
  let sultiConnection: SultiConnection | null = null;
  publishVoice = (events) => {
    for (const event of events) {
      voiceHub.publish(event);
      void sulti
        .event(event)
        .then((byRouter) => Promise.all(Object.entries(byRouter).map(([routerId, lines]) => sultiConnection?.say(routerId, lines))))
        .catch((error) => console.warn("orchestrator: Sulti event failed", error));
    }
  };
  // The long poll (and brief/status below) leave their Paseo handle too, so the router can list sessions before any
  // turn event arrives.
  server.handle(voiceEvents, async ({ after, target, awake }, { paseo }) => {
    if (awake) lastAwakeMacPoll = Date.now();
    helperPaseo = paseo;
    macTarget = target ?? null;
    // The Mac picks this session when it has no target; a Sulti that can't be made leaves the field null, never fails the poll.
    const sultiSession = await ensureSulti(paseo, deps.sultiHome).catch((error) => {
      console.warn("orchestrator: Sulti session unavailable", error);
      return null;
    });
    return { ...(await voiceHub.read(after)), sultiSession, phoneActive: sultiConnection?.isActive(Date.now()) ?? false, voice: sultiConnection?.voiceState(Date.now()) ?? "unknown", settingsUnreadable: micOffGate.unreadable(), settingsChecking: micOffGate.checking() };
  });
  // The dashboard's Sulti strip: the Sulti session's latest reply, and typed text routed to it.
  const strip = createSultiStrip({
    sulti: () => ensureSulti(sultiPaseo(), deps.sultiHome),
    timeline: async (id) =>
      (await sultiPaseo().agents.ref(id).timeline.refetch({ direction: "tail", limit: 200, projection: "projected" })).entries,
    route: sulti.route,
  });
  server.handle(sultiStripRead, async (_input, { paseo }) => {
    helperPaseo = paseo;
    return strip.read();
  });
  server.handle(sultiPanelRead, async (_input, { paseo }) => {
    helperPaseo = paseo;
    return strip.messages();
  });
  // Panel only: a no-tools Haiku call that never touches the Sulti session or the router.
  const rephrase = createRephrase(deps.rephraseAsk ?? claudeCli(runClaudeWith(CLI_ENV, REPHRASE_TIMEOUT_MS), MODEL));
  server.handle(sultiRephrase, async (input) => ({ text: await rephrase(input) }));
  server.handle(sultiStripSend, async ({ text }, { paseo }) => {
    helperPaseo = paseo;
    return strip.send(text);
  });
  // The Mac's "good morning": the same briefing as Sulti, under its own router id so its open briefing is the Mac's.
  server.handle(voiceBrief, async ({ text }, { paseo }) => {
    helperPaseo = paseo;
    const briefed = await sulti.brief(MAC_ROUTER, text);
    return briefed && { spoken: briefed.spoken };
  });
  // The Mac's "status": the same line as Sulti says on the phone.
  server.handle(voiceStatus, async ({ text }, { paseo }) => {
    helperPaseo = paseo;
    const answered = await sulti.status(MAC_ROUTER, text);
    return answered && { spoken: answered.spoken };
  });
  // Paseo 0.11.0+ only, like the usage source.
  const sultiProvider = createSultiProvider({
    route: sulti.route,
    warm: voiceInterpretService.warm,
    owe: sulti.owe,
    playbackEnded: sulti.playbackEnded,
    phoneAudio: () => phoneAudio,
    // voice.micOff: what Paseo voice mode heard is dropped before the router; the Mac shows what got through.
    muted: () => micOffGate.muted(),
    heard: (_routerId, text) => voiceHub.publish({ type: "heard", text }),
    // On the Mac Sulti speaks through the same Speaker; false (an empty line, or a Speaker still loading) lets Paseo's `speak` take it.
    localSpeak: async (text) => (text.trim() ? (await localVoice.speak(text)) !== "unavailable" : false),
  });
  server.registerProvider?.({
    ...sultiProvider,
    async connect(...args) {
      const connection = (await sultiProvider.connect(...args)) as SultiConnection;
      sultiConnection = connection;
      return connection;
    },
  });
  return () => {
    offPulseSettings();
    offVoiceSettings();
    micOffGate.stop();
    stopPlanServer();
    stopConsoleServer();
    offBeforeCreate();
    offWorkspaceCreated();
    offTurnEnded();
    offSessionOpen();
    offTurnStarted();
    offAgentCreated();
    offPermissionRequested();
    offPermissionResolved();
    clearInterval(timer);
    clearInterval(replayStartTimer);
    clearInterval(loopStartTimer);
    clearInterval(orbitTimer);
    clearInterval(factoryTickTimer);
    slackDrawer.stop();
    voiceResume.stop();
    speakerPorts.stop();
    void voiceInterpretService.stop().catch((error) => console.warn("orchestrator: voice helper stop failed", error));
  };
}
