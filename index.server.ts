import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createHandles, createVoiceOut, type RpcDeps } from "./server/rpc/deps";
import { registerJira } from "./server/rpc/jira";
import { registerLoop } from "./server/rpc/loop";
import { registerSkills } from "./server/rpc/skills";
import { registerContext } from "./server/rpc/context";
import { registerControlRoom } from "./server/rpc/control-room";
import { registerSlackAndMemory } from "./server/rpc/slack-memory";
import { registerToday } from "./server/today/rpc";
import { registerVoice } from "./server/voice/rpc";
import { registerEvents } from "./server/plugin/events";
import { startTimers } from "./server/plugin/timers";
import { loadRunnerConfig, loadStepConfig } from "./server/agent-runner";
import { stopPlanServer } from "./server/plan-server";
import { closeMergedStories } from "./server/pipeline-advance";
import { createLoopAdvance } from "./server/loop-advance";
import { createInitiativeLoop, type ReadCost } from "./server/initiative-loop";
import { createLoopTrees } from "./server/loop-trees";
import { repoPipelineConfig } from "./server/repo-pipeline";
import { createManagerPush, managerPushFile } from "./server/manager-push";
import { ntfyAllowed } from "./server/guardrail-calls";
import { alertsFile, createAlerts, type Toast } from "./server/alerts";
import { readBranchInitials } from "./server/git-identity";
import { createContextWatch, paseoPort } from "./server/context-watch";
import { contextWatchFile, loadContextWatch, saveContextWatch } from "./server/context-watch-store";
import { createControlRoomConnection } from "./server/control-room-connection";
import { controlRoomFile as defaultControlRoomFile, loadControlRoomState, withParallelOverride } from "./server/control-room-state";
import { breachEvents, createRepoTargets, fileSource, targetsLink } from "./server/repo-targets";
import { readTelemetry } from "./server/context-telemetry";
import { createStoryRecords } from "./server/story-record";
import { kiroUsageSource } from "./server/kiro-usage";
import { createMemoryReplay } from "./server/memory-replay";
import { type LocalPorts } from "./server/voice/voice-local";
import { type SpeakerPorts } from "./server/voice/voice-speaker";
import { dirname, join } from "node:path";
import { type HubPorts } from "./server/voice/voice-turns";
import { orchestratorStepConfig } from "./server/factory-manager";
import { namedStories } from "./server/factory-layout";
import { type Ask } from "./server/claude-cli";
import { contextSettings, DEFAULT_CONTEXT_CONFIG } from "./shared/context";
import { DEFAULT_LOOP_CONFIG, initiativeLoopSettings } from "./shared/initiative-loop";
import { agentRunnerSettings } from "./shared/agent-runner";
import { type SlackDrawerDeps } from "./server/slack-drawer-poller";
import { budgetSettings, dashboardSettings, sultiSidebarSettings, voiceSettings, gitSettings, harnessSettings, jiraBoardSettings, mcpSettings, prodPulseSettings, standupSettings } from "./shared/settings";
import { DEFAULT_PHASES, pipelineSettings } from "./shared/pipeline";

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
  // The four Paseo handles the last event or RPC left, shared by every area; voiceOut is filled in by voice.
  const handles = createHandles();
  const voiceOut = createVoiceOut();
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
  const pipeline = server.registerSettings(pipelineSettings);
  const readPipelineValues = async () => {
    const state = await pipeline.read();
    return state.status === "ready" ? state.values : null;
  };
  // Per-repo loop trees, shared by the RPCs and the loop. A repo's default is built from the same config its stories run
  // on: the host's pipeline settings with the repo's own `.orchestrator/pipeline.json` applied.
  const loopTrees = createLoopTrees({
    file: deps.loopTreesFile,
    config: async (repo) => repoPipelineConfig((await readPipelineValues()) ?? pipelineSettings.schema.parse({}), repo),
  });
  const loopSettings = server.registerSettings(initiativeLoopSettings);
  // The Paseo setting alone, before the Control Room's own override is applied.
  // The alert settings as the last read left them: the alerts pass needs them synchronously, and the tick reads the setting first.
  let alertSettings = DEFAULT_LOOP_CONFIG.alerts;
  const readLoopSetting = async () => {
    const state = await loopSettings.read();
    const values = state.status === "ready" ? state.values : DEFAULT_LOOP_CONFIG;
    alertSettings = values.alerts;
    return values;
  };
  // What the loop, the factory and the board read: the Control Room's parallel override wins over the setting.
  // Per-repo targets, memoised: the alerts pass reads them each tick, and the console `targets` read can share this instance.
  const repoTargets = createRepoTargets({ source: fileSource() });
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
  const hostNotify = (server as { notifications?: { send(input: Toast): Promise<unknown> } }).notifications;
  const initiativeLoop = createInitiativeLoop(
    readLoopConfig,
    async (host, step, loop) =>
      loadStepConfig({ config: { get: () => host.readRunnerProfiles() } }, loop, step, await readRunnerProfileId()),
    readLoopPipeline,
    readInitials,
    readCost,
    (sessionId) => voiceOut.publish([{ type: "notice", kind: "costCap", sessionId }]),
    // The loop leaves a story to the factory tick when a slice of the harness repo's factory names it.
    async () => {
      const { repo } = await readHarness();
      return repo ? namedStories(repo) : new Set<string>();
    },
    // A slice agent's labels name its slice; its factory is the harness repo's.
    async () => (await readHarness()).repo ?? null,
    // The round 3 nudge: said through Voice only while someone is listening, else it stays pending and the loop tries again.
    (sessionId, line, detail) => voiceOut.nudgeLive(sessionId, line, detail),
    deps.initiativeLoopsFile,
    // Manager push: what needs the human goes to the repo's factory manager; its record sits beside the registry.
    createManagerPush(deps.initiativeLoopsFile ? join(dirname(deps.initiativeLoopsFile), "manager-push.json") : managerPushFile()),
    // A story's loop tree: the repo's saved one only (none = the default runs live).
    (repo) => loopTrees.readSaved(repo),
    undefined,
    // Alerts: a story that needs you goes to ntfy and/or the host notification, once. Host notifications arrived in
    // Paseo 0.19; an older host has none, so the host adapter is off and ntfy alone carries it. The record sits beside the registry.
    {
      alerts: createAlerts({
        file: deps.initiativeLoopsFile ? join(dirname(deps.initiativeLoopsFile), "alerts.json") : alertsFile(),
        ntfy: () => alertSettings.ntfyTopicUrl,
        host: () => alertSettings.host && Boolean(hostNotify),
        notify: (toast: Toast) => hostNotify?.send(toast),
        // The policy file sits in the same ~/.orchestrator as the alerts record, so home is two levels up from the registry.
        ntfyAllowed: (alert) => ntfyAllowed(alert.story, deps.initiativeLoopsFile ? dirname(dirname(deps.initiativeLoopsFile)) : undefined),
      }),
      // The full link opens the story in the Control Room: the token and bound port come from its state file.
      link: (root, slug, id) => {
        const { port, token } = loadControlRoomState(deps.controlRoomFile ?? defaultControlRoomFile());
        return `http://127.0.0.1:${port}/${token}/story/${encodeURIComponent(id)}?repo=${encodeURIComponent(root)}&initiative=${encodeURIComponent(slug)}`;
      },
      // A repo's breach alerts link to the Landed section of the Control Room on that repo, where the targets show.
      targets: async (repo) => {
        const { port, token } = loadControlRoomState(deps.controlRoomFile ?? defaultControlRoomFile());
        return breachEvents(repo, await repoTargets(repo), targetsLink(`http://127.0.0.1:${port}/${token}/`, repo));
      },
    },
    // Story records: a merged or given-up story's decisions and links, under ~/.orchestrator/stories, pruned after 90 days.
    createStoryRecords(),
  );
  // Every handler and event that gets a Paseo handle remembers it here: it arms the loop and is the handle the context watch reads.
  const connection = createControlRoomConnection({ loop: initiativeLoop, probeEveryMs: 30_000, probeTimeoutMs: 5_000 });
  const context = server.registerSettings(contextSettings);
  const readPolicy = async () => {
    const state = await context.read();
    return state.status === "ready" ? state.values : DEFAULT_CONTEXT_CONFIG;
  };
  const readAutoCompact = async () => {
    const state = await context.read();
    return state.status === "ready" ? state.values.autoCompact : true;
  };
  const contextWatch = createContextWatch(paseoPort(() => connection.paseo(), readPolicy, readAutoCompact, initiativeLoop), {
    load: () => loadContextWatch(contextWatchFile()),
    save: (snapshot) => saveContextWatch(contextWatchFile(), snapshot),
  });
  const readPipeline = async () => {
    const values = await readPipelineValues();
    return values?.enabled ? values : null;
  };
  const loop = createLoopAdvance((paseo, fresh) =>
    closeMergedStories(paseo, fresh, readPipeline),
  );
  const rpcDeps: RpcDeps = {
    readPipelineValues,
    readPipeline,
    readAgentConfig,
    boardSettings,
    pulseSettings,
    loop,
    handles,
    voiceOut,
    voiceSetting,
    voice: {
      helperCwd: deps.voiceHelperCwd,
      speakerPorts: deps.speakerPorts,
      localPorts: deps.localPorts,
      defaultReferenceClip: deps.defaultReferenceClip,
      hubPorts: deps.hubPorts,
      sultiHome: deps.sultiHome,
      rephraseAsk: deps.rephraseAsk,
    },
    connection,
    contextWatch,
    readPolicy,
    readLoopSetting,
    readRunnerProfileId,
    readInitials,
    readHarness,
    readLoopConfig,
    readCost,
    controlRoom: {
      roomFile: deps.controlRoomFile,
      activityFile: deps.controlActivityFile,
      port: deps.controlPort,
      repos: deps.controlRepos,
      initiativeLoopsFile: deps.initiativeLoopsFile,
      targets: repoTargets,
    },
    readLoopStepAgentConfig,
    initiativeLoop,
    loopTrees,
    testHooks: { replay: deps.replay, askUnavailable: deps.askUnavailable, slackDrawer: deps.slackDrawer },
  };
  const { createPhase, startLoop, fileForManager } = registerLoop(server, rpcDeps);
  registerSkills(server, rpcDeps);
  registerJira(server, rpcDeps);
  registerContext(server, rpcDeps);
  const { stop: stopConsoleServer } = registerControlRoom(server, rpcDeps);
  const { startReplay, memoryReplay, stop: stopSlackAndMemory } = registerSlackAndMemory(server, rpcDeps);
  const offToday = registerToday(server, rpcDeps);
  const voice = registerVoice(server, rpcDeps);
  const offEvents = registerEvents(server, { rpc: rpcDeps, voice, memoryReplay, readMcpExclude, sultiHome: deps.sultiHome });
  const stopTimers = startTimers({
    rpc: rpcDeps,
    readLoopPipeline,
    loopAreas: { createPhase, startLoop, fileForManager },
    startReplay,
    sultiHome: deps.sultiHome,
    prPollMs: deps.prPollMs,
    replayStart: deps.replayStart,
    loopStart: deps.loopStart,
    orbit: deps.orbit,
    factoryTick: deps.factoryTick,
  });
  return () => {
    offToday();
    stopPlanServer();
    stopConsoleServer();
    offEvents();
    stopTimers();
    stopSlackAndMemory();
    voice.stop();
  };
}
