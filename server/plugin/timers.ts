import { readSultiId, steerSulti } from "../voice/sulti-session";
import type { RpcDeps, PaseoHandle } from "../rpc/deps";
import type { registerLoop } from "../rpc/loop";
import type { registerSlackAndMemory } from "../rpc/slack-memory";
import type { PipelineConfig } from "../../shared/pipeline";
import { pipelineSettings } from "../../shared/pipeline";
import { loadStepConfig } from "../agent-runner";
import { steerManager, hearthplayStepConfig } from "../factory-manager";
import { watchPipelinePrs } from "../pipeline-advance";
import { pollTick } from "../poll-tick";
import { closeIssue } from "../jira";
import { runFactoryTick, type TickPaseo } from "../factory-tick";
import { commitStory } from "../story-git";
import { noteFactoryAgents } from "../factory-agents";
import { repoPipelineConfig } from "../repo-pipeline";
import { paseoLoopHost } from "../loop-host-paseo";
import { profilesFromConfigGet } from "../../shared/agent-profiles";
import { PR_POLL_MS } from "../../shared/timing";
import { REPLAY_START_FILE, REPLAY_START_POLL_MS, tickReplayStart } from "../replay-trigger";
import { LOOP_START_FILE, LOOP_START_POLL_MS, tickLoopStart } from "../loop-trigger";
import { ORBIT_FILE, ORBIT_POLL_MS, tickOrbit } from "../orbit-trigger";
import { FACTORY_TICK_FILE, FACTORY_TICK_POLL_MS, tickFactoryTickFile } from "../factory-tick-trigger";

// The tick's Paseo handle for manager steers, except that it refuses to send to the Sulti session: a manager.md that
// names Sulti must not make the manager steer land there. Status lines reach Sulti through `steerSulti` only.
export const neverSulti = (paseo: PaseoHandle, sultiHome?: string): PaseoHandle => ({
  ...paseo,
  agents: {
    ...paseo.agents,
    ref: (id: string) => {
      if (id === readSultiId(sultiHome)) throw new Error("The tick never steers the Sulti session.");
      return paseo.agents.ref(id);
    },
  },
});

export type TimersDeps = {
  rpc: RpcDeps;
  readLoopPipeline: () => Promise<Pick<PipelineConfig, "phases" | "sources">>;
  loopAreas: Pick<ReturnType<typeof registerLoop>, "createPhase" | "startLoop" | "fileForManager">;
  startReplay: ReturnType<typeof registerSlackAndMemory>["startReplay"];
  sultiHome?: string;
  // Test knobs: the poll interval and where each start file and its poll live.
  prPollMs?: number;
  replayStart?: { file: string; everyMs: number };
  loopStart?: { file: string; everyMs: number };
  orbit?: { file: string; everyMs: number };
  factoryTick?: { file: string; everyMs: number };
};

// The plugin's timers: the PR poll with the factory tick, and the start-file polls (replay, initiative loop, orbit,
// factory tick file). Each runs only once some event or RPC has given it a Paseo handle. Returns the function that stops them.
export function startTimers(deps: TimersDeps) {
  const { rpc, readLoopPipeline, startReplay } = deps;
  const { createPhase, startLoop, fileForManager } = deps.loopAreas;
  const { handles, connection, loop, initiativeLoop, readPipeline, readAgentConfig, readHarness, readLoopConfig, readRunnerProfileId, readCost, readPipelineValues } = rpc;
  void loop.seedMergedPrs();
  const timer = setInterval(() => {
    void pollTick(loop, initiativeLoop);
    const paseo = handles.pipeline;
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
  // What the factory tick drives slices with: loop steps, the worktree for a fresh slice, the manager steer and a message to a seat.
  const factoryPorts = (repo: string, paseo: NonNullable<typeof handles.pipeline>): TickPaseo => ({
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
    steer: (line, mission) => steerManager(repo, line, neverSulti(paseo, deps.sultiHome), mission),
    // A line for the human goes to the Sulti session while it is live; the manager hears only what it must act on.
    report: (line, mission) => steerSulti(repo, line, paseo, mission, deps.sultiHome),
    // A merged slice closes its Jira ticket the way a merged Story does: the user's setting with the slice's repo override, read even when the Story pipeline is off.
    closeTicket: closeIssue,
    closeOnMerge: async (cwd) => repoPipelineConfig((await readPipelineValues()) ?? pipelineSettings.schema.parse({}), cwd).closeOnMerge,
    send: (agentId, text) => paseo.agents.ref(agentId).send(text),
    host: paseoLoopHost(paseo),
  });
  const paseoNow = () => connection.paseo() ?? handles.pipeline;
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
  return () => {
    clearInterval(timer);
    clearInterval(replayStartTimer);
    clearInterval(loopStartTimer);
    clearInterval(orbitTimer);
    clearInterval(factoryTickTimer);
  };
}
