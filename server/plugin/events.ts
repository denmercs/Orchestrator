import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { RpcDeps } from "../rpc/deps";
import type { registerVoice } from "../voice/rpc";
import type { registerSlackAndMemory } from "../rpc/slack-memory";
import { neverSulti } from "./never-sulti";
import { pickMcpServers, readHostMcpServers } from "../host-mcp";
import { mcpScopeFor, scopeWorkerWorkspace } from "../mcp-scope";
import { applyFactoryManager, steerManager } from "../factory-manager";
import { applySultiSession, steerSulti } from "../voice/sulti-session";
import { applyVoiceSession, VOICE_SESSION_ENV, voiceProfileFor } from "../../shared/voice/voice-session";
import { profilesFromConfigGet } from "../../shared/agent-profiles";
import { advancePipeline } from "../pipeline-advance";
import { factorySeatTurnEnded } from "../factory-slice-stuck";
import { loopPermissionRequested, loopPermissionResolved, loopTurnEnded, paseoLoopHost } from "../loop-host-paseo";
import { permissionEvents } from "../turn-events";
import { fetchTimeline, withTimeline } from "../turn-timeline";

export type EventsDeps = {
  rpc: RpcDeps;
  voice: ReturnType<typeof registerVoice>;
  memoryReplay: ReturnType<typeof registerSlackAndMemory>["memoryReplay"];
  readMcpExclude: () => Promise<string[]>;
  // Where the Sulti session's folder and id file live (tests use a temp dir).
  sultiHome?: string;
};

// The plugin's event hooks, in the order they were registered: the create hook that adds MCP servers and the voice/factory
// session settings, the workspace scope, the turn end (voice, replay, loop, pipeline, factory seat, context watch), and the
// events that arm the loop with a Paseo handle. Returns the function that removes every hook.
export function registerEvents(server: PluginServerContext, { rpc, voice, memoryReplay, readMcpExclude, sultiHome }: EventsDeps) {
  const { handles, connection, contextWatch, loop, initiativeLoop, voiceSetting, readPipeline, readAgentConfig, readHarness, readLoopConfig } = rpc;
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
  const offTurnEnded = server.on("agent.turn_ended", (event, { paseo }) => {
    handles.voice = paseo;
    // The daemon sends an empty timeline on a turn end, so the watch rows of a replay or loop agent get the agent's own, fetched from Paseo.
    // The voice helper's telemetry-only turns skip it.
    const watched = () => withTimeline(event, () => fetchTimeline(paseo, event.agent.id)).then((filled) => contextWatch.onTurnEnded(filled));
    // The Voice helper's own turns are telemetry only: its spend reaches the context card, and nothing
    // else (resume, loop, pipeline) may act on it.
    if (voice.isHelper(event.agent)) {
      connection.rememberPaseo(paseo);
      void contextWatch.onTurnEnded(event).catch((error) => console.warn("orchestrator: context watch failed", error));
      return;
    }
    voice.onTurnEnded(event);
    // A memory replay's agent is the runner's business only: the telemetry row first, then its result row.
    if (memoryReplay.pendingAgents().includes(event.agent.id)) {
      handles.replay = paseo;
      connection.rememberPaseo(paseo);
      void watched()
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
    voice.routeTurnEnded(event);
    loop.rememberPaseo(paseo);
    handles.pipeline = paseo;
    void loop.onTurnEnded(event);
    void advancePipeline(paseo, event, readPipeline, readAgentConfig).catch((error) => {
      console.warn("orchestrator: pipeline advance failed", error);
    });
    // A factory slice's seat first: the stuck check on its story. The initiative loop ignores those agents.
    void factorySeatTurnEnded(paseo, event, {
      readFactoryRoot: async () => (await readHarness()).repo ?? null,
      readConfig: readLoopConfig,
      steer: (root, line, api, mission) => steerManager(root, line, neverSulti(api, sultiHome), mission),
      report: (root, line, api, mission) => steerSulti(root, line, api, mission, sultiHome),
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
    void watched().catch((error) => {
      console.warn("orchestrator: context watch failed", error);
    });
  });
  // Paseo hands the plugin its API only inside events and RPCs, and the tick does nothing until it
  // has one. Any session event arms it, so after a restart supervision resumes as soon as a session
  // opens or starts a turn, not only at the next turn end.
  const arm = (paseo: Parameters<typeof loop.rememberPaseo>[0]) => {
    loop.rememberPaseo(paseo);
    connection.rememberPaseo(paseo);
    handles.pipeline = paseo;
  };
  const offSessionOpen = server.before("agent.session_open", (_input, { paseo }) => {
    arm(paseo);
  });
  const offTurnStarted = server.on("agent.turn_started", (event, { paseo }) => {
    arm(paseo);
    voice.onTurnStarted(event.agent.id);
  });
  const offAgentCreated = server.on("agent.created", (_event, { paseo }) => arm(paseo));
  const offPermissionRequested = server.on("agent.permission_requested", (event, { paseo }) => {
    arm(paseo);
    voice.publishInOrder(() => permissionEvents(event));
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
  return () => {
    offBeforeCreate();
    offWorkspaceCreated();
    offTurnEnded();
    offSessionOpen();
    offTurnStarted();
    offAgentCreated();
    offPermissionRequested();
    offPermissionResolved();
  };
}
