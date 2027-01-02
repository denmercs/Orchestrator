import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { RpcDeps } from "../rpc/deps";
import type { registerLoop } from "../rpc/loop";
import type { registerSlackAndMemory } from "../rpc/slack-memory";
import { must } from "../../shared/must";
import type { PipelineConfig } from "../../shared/pipeline";
import { pipelineSettings } from "../../shared/pipeline";
import { loadStepConfig } from "../agent-runner";
import { missionFactoryStepConfig, steerManager } from "../factory/manager";
import { watchPipelinePrs } from "../pipeline-advance";
import { pollTick } from "../poll-tick";
import { closeIssue } from "../jira";
import { factoryRepos } from "../factory/repos";
import { runFactoryTick, type TickPaseo } from "../factory/tick";
import { commitStory } from "../story-git";
import { realVerifyDriver } from "../verify-gate";
import { realCaptureCorrections, realDistillMemory, realRefreshMemory } from "../initiative-loop";
import { noteFactoryAgents } from "../factory/agents";
import { repoPipelineConfig } from "../repo-pipeline";
import { paseoLoopHost } from "../loop-host-paseo";
import { profilesFromConfigGet } from "../../shared/agent-profiles";
import { PR_POLL_MS } from "../../shared/timing";
import { REPLAY_START_FILE, REPLAY_START_POLL_MS, tickReplayStart } from "../replay-trigger";
import { LOOP_START_FILE, LOOP_START_POLL_MS, tickLoopStart } from "../loop-trigger";
import { ORBIT_FILE, ORBIT_POLL_MS, tickOrbit } from "../orbit-trigger";
import { tickStartFile } from "../start-file";

// Request a factory tick from outside Paseo: the CLI or manager writes a file, the plugin polls it and runs
// `runFactoryTick` with a live Paseo handle (the same path as the 30s timer).
export const FACTORY_TICK_FILE = join(homedir(), ".orchestrator", "factory-tick.json");

export const FACTORY_TICK_POLL_MS = 5_000;

export const factoryTickRequest = z.object({
  action: z.literal("tick"),
  repo: z.string().optional(),
});

export type FactoryTickRequest = z.infer<typeof factoryTickRequest>;

export async function runFactoryTickFromRequest(
  input: FactoryTickRequest,
  readRepo: () => Promise<string | null>,
  ports: TickPaseo,
): Promise<object> {
  const repo = input.repo?.trim() || (await readRepo());
  if (!repo) throw new Error("No harness repo configured");
  const result = await runFactoryTick(repo, ports);
  return { repo, result };
}

export const tickFactoryTickFile = (
  file: string,
  ready: () => boolean,
  readRepo: () => Promise<string | null>,
  ports: TickPaseo,
) => tickStartFile(file, factoryTickRequest, ready, (input) => runFactoryTickFromRequest(input, readRepo, ports));

export type TimersDeps = {
  rpc: RpcDeps;
  readLoopPipeline: () => Promise<Pick<PipelineConfig, "phases" | "sources">>;
  loopAreas: Pick<ReturnType<typeof registerLoop>, "createPhase" | "startLoop" | "fileForManager">;
  startReplay: ReturnType<typeof registerSlackAndMemory>["startReplay"];
  // Test knobs: the poll interval and where each start file and its poll live.
  prPollMs?: number;
  replayStart?: { file: string; everyMs: number };
  loopStart?: { file: string; everyMs: number };
  orbit?: { file: string; everyMs: number };
  factoryTick?: { file: string; everyMs: number };
  // The home folder Debrief folders live under (tests pass a temp one); absent, the real home.
  debriefHome?: string;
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
      void watchPipelinePrs(paseo, readPipeline, readAgentConfig, rpc.guardrails).catch((error) => {
        console.warn("orchestrator: pipeline CI watch failed", error);
      });
      void readHarness()
        .then(({ repo }) => {
          if (!repo) return;
          // Each factory repo ticks on its own; one failing never stops the others.
          return Promise.all(
            factoryRepos(repo).map((root) =>
              runFactoryTick(root, factoryPorts(root, paseo)).catch((error) => {
                console.warn("orchestrator: factory tick failed", root, error);
              }),
            ),
          );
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
        missionFactoryStepConfig(
          step,
          mission,
          paseo,
          async () => loadStepConfig(paseo, await readLoopConfig(), step, await readRunnerProfileId()),
          repo,
        ),
    },
    commit: commitStory,
    cost: readCost,
    // A seat runs on its file's profile, else its role's tier; the tick falls back to the manager's models without one.
    profiles: async () => ({ list: profilesFromConfigGet(await paseo.config.get()), runnerProfileId: await readRunnerProfileId() }),
    steer: (line, mission) => steerManager(repo, line, paseo, mission),
    // A merged slice closes its Jira ticket the way a merged Story does: the user's setting with the slice's repo override, read even when the Story pipeline is off.
    closeTicket: closeIssue,
    debriefHome: deps.debriefHome ?? homedir(),
    closeOnMerge: async (cwd) => repoPipelineConfig((await readPipelineValues()) ?? pipelineSettings.schema.parse({}), cwd).closeOnMerge,
    send: (agentId, text) => paseo.agents.ref(agentId).send(text),
    host: paseoLoopHost(paseo),
    guardrails: rpc.guardrails,
    verify: realVerifyDriver,
    memory: { refresh: realRefreshMemory, distill: realDistillMemory, captureCorrections: realCaptureCorrections },
  });
  const paseoNow = () => connection.paseo() ?? handles.pipeline;
  const replayStartTimer = setInterval(() => {
    void tickReplayStart(replayStart.file, () => paseoNow() !== null, (input) => startReplay(input, must(paseoNow(), "paseo connection"))).catch(
      (error) => console.warn("orchestrator: replay start file failed", error),
    );
  }, replayStart.everyMs);
  replayStartTimer.unref?.();
  // The same, filing the initiative's stories for the manager.
  const loopStart = deps.loopStart ?? { file: LOOP_START_FILE, everyMs: LOOP_START_POLL_MS };
  const loopStartTimer = setInterval(() => {
    void tickLoopStart(loopStart.file, () => paseoNow() !== null, (input) => fileForManager(must(paseoNow(), "paseo connection"))(input)).catch(
      (error) => console.warn("orchestrator: initiative loop start file failed", error),
    );
  }, loopStart.everyMs);
  loopStartTimer.unref?.();
  // `/orbit` (skills/plan/orbit): New phase as on the Initiatives tab; Start and Stop run the story loop directly.
  const orbit = deps.orbit ?? { file: ORBIT_FILE, everyMs: ORBIT_POLL_MS };
  const orbitTimer = setInterval(() => {
    void tickOrbit(orbit.file, () => paseoNow() !== null, {
      plan: ({ repo, initiative, phase, title }) =>
        createPhase({ repo, initiative, initiativeTitle: title, epicTitle: phase, tracker: "local" }, must(paseoNow(), "paseo connection")),
      start: ({ repo, initiative }) => startLoop({ repo, initiative }, must(paseoNow(), "paseo connection")),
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
