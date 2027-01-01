import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { RpcDeps } from "../rpc/deps";
import type { registerSlackAndMemory } from "../rpc/slack-memory";
import { pickMcpServers, readHostMcpServers } from "../host-mcp";
import { mcpScopeFor, scopeWorkerWorkspace } from "../mcp-scope";
import { applyFactoryManager } from "../factory-manager";
import { advancePipeline } from "../pipeline-advance";
import { factorySeatTurnEnded } from "../factory-slice-stuck";
import { loopPermissionRequested, loopPermissionResolved, loopTurnEnded, paseoLoopHost } from "../loop-host-paseo";
import { homedir } from "node:os";
import { debriefTurnEnded, initiativeOfStory } from "../debrief";
import { renderDebrief } from "../debrief-render";
import { readLearningReport } from "../learning-report";
import { repoSource } from "../factory-memory";
import { utcToday } from "../veto-list";
import { fetchTimeline, turnEndTimeline } from "../turn-timeline";

export type EventsDeps = {
  rpc: RpcDeps;
  memoryReplay: ReturnType<typeof registerSlackAndMemory>["memoryReplay"];
  readMcpExclude: () => Promise<string[]>;
  // The factory seat's stuck check; a seam for tests.
  factorySeat?: typeof factorySeatTurnEnded;
};

// The plugin's event hooks, in the order they were registered: the create hook that adds MCP servers and the factory
// manager prompt, the workspace scope, the turn end (replay, loop, pipeline, factory seat, context watch), and the
// events that arm the loop with a Paseo handle. Returns the function that removes every hook.
export function registerEvents(server: PluginServerContext, { rpc, memoryReplay, readMcpExclude, factorySeat = factorySeatTurnEnded }: EventsDeps) {
  const { handles, connection, contextWatch, loop, initiativeLoop, readPipeline, readAgentConfig, readHarness, readLoopConfig } = rpc;
  const offBeforeCreate = server.before("agent.create", async ({ request }) => {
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
    const managed = applyFactoryManager(withServers);
    return managed === request ? undefined : managed;
  });
  const offWorkspaceCreated = server.on("workspace.created", ({ workspace }) => {
    scopeWorkerWorkspace(workspace);
  });
  const offTurnEnded = server.on("agent.turn_ended", (event, { paseo }) => {
    // The daemon sends an empty timeline on a turn end, so the readers get the agent's own, fetched from Paseo once and shared.
    const filled = turnEndTimeline(event, () => fetchTimeline(paseo, event.agent.id));
    const watched = () => filled().then((full) => contextWatch.onTurnEnded(full));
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
    // An on-demand Debrief's agent: render its page now. The event carries no labels, so they are read from the session.
    // The loop and the pipeline ignore these agents (their labels name no story), so they run as before.
    void paseoLoopHost(paseo)
      .refreshSession(event.agent.id)
      .then((session) =>
        debriefTurnEnded(session, {
          render: renderDebrief,
          home: homedir(),
          readFactoryRoot: async () => (await readHarness()).repo || null,
          learning: (resolved, target) => readLearningReport(resolved.repoRoot, initiativeOfStory(target.path), repoSource(), utcToday()),
        }),
      )
      .then((done) => {
        if (done) console.info(`orchestrator: debrief ready at ${done.url ?? "(not rendered)"}${done.problems.length ? `; problems: ${done.problems.join("; ")}` : ""}`);
      })
      .catch((error) => console.warn("orchestrator: debrief failed", error));
    loop.rememberPaseo(paseo);
    handles.pipeline = paseo;
    void loop.onTurnEnded(event);
    void advancePipeline(paseo, event, readPipeline, readAgentConfig, rpc.guardrails).catch((error) => {
      console.warn("orchestrator: pipeline advance failed", error);
    });
    // A factory slice's seat first: the stuck check on its story. The initiative loop ignores those agents.
    void filled()
      .then((full) =>
        factorySeat(paseo, full, {
          readFactoryRoot: async () => (await readHarness()).repo ?? null,
          readConfig: readLoopConfig,
        }),
      )
      .catch((error) => {
        console.warn("orchestrator: factory seat check failed", error);
      });
    // Mapped inside the chain, so an event the loop can't read is a warning, not a throw in the hook.
    void filled()
      .then((full) => initiativeLoop.onTurnEnded(paseoLoopHost(paseo), loopTurnEnded(full)))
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
  const offTurnStarted = server.on("agent.turn_started", (_event, { paseo }) => arm(paseo));
  const offAgentCreated = server.on("agent.created", (_event, { paseo }) => arm(paseo));
  const offPermissionRequested = server.on("agent.permission_requested", (event, { paseo }) => {
    arm(paseo);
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
