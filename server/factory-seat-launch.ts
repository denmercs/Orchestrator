import { existsSync } from "node:fs";
import { join } from "node:path";
import { must } from "../shared/must";
import type { FactorySlice } from "../shared/factory";
import type { ReviewMode } from "../shared/pipeline";
import { readSection, type LoopStep, type readCycles } from "../shared/story-method";
import { profilesFromConfigGet, type AgentProfile } from "../shared/agent-runner";
import { GuardrailRefusal, providerViolation, slicePolicyPath } from "./guardrail-calls";
import type { TickPaseo, TickResult } from "./factory-tick";
import { readFactory, sliceDir, writeSliceState } from "./factory-layout";
import { isOrchestratorRepo } from "./factory-manager";
import { reviewStepDown, seatLadder, smallStory } from "./factory-seat-routing";
import { sliceRepoFolder } from "./factory-repo";
import { frontmatter, storyPhase, writeFrontmatter } from "./harness-layout";
import { readArm } from "./holdout";
import { materializeProfile, profileForTier } from "../shared/agent-profiles";
import { MEMORY_DIR } from "./memory";
import { factoryExpectedResult } from "./factory-memory";
import { repoKnownMistakes, repoSecondReview } from "./repo-pipeline";
import { secondReviewPaths } from "./second-review";
import { relatedForPlan } from "./related-story";
import { stepMemory } from "./step-memory";
import { highRiskTouched, launchStep } from "./story-steps";
import { quickpressSeatLines } from "./quickpress-rea-factory";
import { guardMissionSeat, missionModelsApply, missionStepModel, WISCODES_QUICKPRESS_MISSION, type MissionModel } from "./mission-models";
import { blockSliceOnGuardrail } from "./factory-phases";
import { setupGate } from "./factory-preflight";
import { e2eBusyFor, missionE2e } from "./factory-e2e";
import { noteRespawn, shipProvenLines } from "./factory-stuck-cap";
import { sliceHarness } from "./factory-slice-harness";
import { type ListedAgent, deltaReviewLines, listedSeatAgent, noteSeatStart, readText, retireAgent } from "./factory-seat-state";

// The question that points a fresh agent back at what the slice is for.
export const REFOCUS = "Does this step still serve the spec, the mission outcome and the project intent? If not, stop and say so in `proof.md`, and do not widen the change.";

// The builder's guard for proving a test: undoing a fix by hand must not take uncommitted work with it.
export const UNDO_GUARD =
  "When you re-verify a test by undoing a fix, undo only that change by hand. Never run a whole-file `git checkout`, `git restore` or `git stash` on a file with uncommitted work.";

// The builder's rule after a failed check: find the cause in the evidence before changing code, instead of guessing a fix.
// The same check failing again with no new `Diagnosis:` line counts as no progress (see `noteFailedRound`).
export const DIAGNOSIS_LINE =
  "Before you change code for a failing check, write one `Diagnosis: <cause> (<logs/file>)` line in this slice's `proof.md` that names the saved error context, trace, DOM snapshot or log showing the cause. If the evidence can't show the cause, add a probe or logging that captures it this round instead of guessing a fix. The same check failing again with no new Diagnosis line stops the slice as no progress.";

export const refocusLines =(mission: string, project: string) => [`Mission outcome: ${mission}`, `Project intent: ${project}`, REFOCUS];

export type Session = { status?: string; archivedAt?: string | null } | undefined | null;

export const isDead = (session: Session) =>
  !session || Boolean(session.archivedAt) || session.status === "closed" || session.status === "error";

export const LIVE = new Set(["running", "initializing", "idle"]);

// Whether a session the first read called dead really is. One empty or stale daemon answer would start a second agent in the
// same worktree, so a dead read is read once more and the agent list is checked; a read or list that throws isn't a
// confirmation, the next tick decides. No agent id has nothing to confirm.
export async function confirmDead(agents: TickPaseo["agents"], id: string | null | undefined, first: Session): Promise<boolean> {
  if (!isDead(first)) return false;
  if (!id) return true;
  try {
    if (!isDead((await agents.ref(id).refresh())?.agent)) return false;
    const listed = await agents.list?.({ filter: { includeArchived: false }, page: { limit: 200 } });
    const entry = listed?.entries.find((item) => item.agent.id === id)?.agent;
    return !entry || Boolean(entry.archivedAt) || !LIVE.has(entry.status ?? "");
  } catch {
    return false;
  }
}

// What telemetry attributes a slice's spend to. A story that lives in an initiative keeps that initiative's slug and its own id,
// so spend from before the factory adopted it adds up; any other story is the mission and the slice.
export function sliceSpendKey(slice: FactorySlice): { initiative: string; story: string; phase?: string } {
  const file = slice.state.story;
  const slug = file ? /[\\/]\.harness[\\/]initiatives[\\/]([^\\/]+)[\\/]/.exec(file)?.[1] : undefined;
  const id = slug && file && existsSync(file) ? frontmatter(readText(file)).id : undefined;
  // Story ids repeat across an initiative's phases, so the phase folder tells them apart.
  const phase = slug && id && file ? storyPhase(file) : undefined;
  return slug && id ? { initiative: slug, story: id, ...(phase ? { phase } : {}) } : { initiative: slice.mission, story: slice.id };
}

// Starts a seat's agent: through the host in the slice's workspace when it has one, else by `agents.create` in its worktree.
export async function startSeat(
  slice: FactorySlice,
  ports: TickPaseo,
  spec: { config: Parameters<TickPaseo["agents"]["create"]>[0]["config"]; prompt: string; title: string; labels: Record<string, string> },
): Promise<{ id: string }> {
  const { workspace, worktree } = slice.state;
  // A mission that pins its models (quickpress-rea) never starts a seat on anything else: refuse and log instead.
  guardMissionSeat(slice.mission, spec.config, `${spec.labels.seat ?? "seat"} on slice ${slice.id}`);
  const refused = ports.guardrails && (await providerViolation(ports.guardrails.home, slicePolicyPath(slice), spec.config.provider ?? null));
  if (refused) throw new GuardrailRefusal(refused);
  if (workspace && ports.host) {
    try {
      return await ports.host.startStepAgent(workspace, spec);
    } catch (error) {
      if (!worktree) throw error;
      // The host may have made the agent before it failed: a running agent with this seat's labels is that one, not a reason
      // to start a second in the same worktree.
      const made = await ports.agents
        .list?.({ filter: { includeArchived: false }, page: { limit: 200 } })
        .then(({ entries }) =>
          (entries as { agent: ListedAgent }[]).find(
            ({ agent }) =>
              !agent.archivedAt &&
              (agent.status === "running" || agent.status === "initializing") &&
              Object.entries(spec.labels).every(([key, value]) => agent.labels?.[key] === value),
          ),
        )
        .catch(() => undefined);
      if (made) return { id: made.agent.id };
      return ports.agents.create({ cwd: worktree, env: {}, ...spec });
    }
  }
  return ports.agents.create({ cwd: worktree, env: {}, ...spec });
}

// The first of `ids` whose agent is running or starting, or undefined. A failed read counts as not live, so a broken lookup
// never stalls a slice.
export async function liveStepAgent(ports: TickPaseo, ids: (string | undefined)[]): Promise<string | undefined> {
  for (const agentId of new Set(ids.filter((value): value is string => Boolean(value)))) {
    const session = await Promise.resolve()
      .then(() => ports.agents.ref(agentId).refresh())
      .then((read) => read?.agent)
      .catch(() => undefined);
    if (session?.status === "running" || session?.status === "initializing") return agentId;
  }
  return undefined;
}

// The daemon's agent profiles for a mission model (the tick's profile port, else the steps' config); none on a failed read.
export async function missionProfiles(ports: TickPaseo): Promise<AgentProfile[]> {
  try {
    if (ports.profiles) return (await ports.profiles()).list;
    if (ports.steps) return profilesFromConfigGet(await ports.steps.api.config.get());
  } catch {
    // The mission file still names the model; the profile only adds its mode and features.
  }
  return [];
}

// A loop step's model on a mission that pins its models; null for every other mission.
export async function missionLaunchModel(
  root: string,
  mission: string,
  step: LoopStep,
  ports: TickPaseo,
): Promise<MissionModel | null> {
  if (!missionModelsApply(mission)) return null;
  return missionStepModel(root, mission, step, await missionProfiles(ports));
}

// The second Review a story already in it runs again: the repo's secondReview profile over the branch's matching paths.
const secondOf = (worktree: string, base: string) => {
  const block = repoSecondReview(worktree);
  return block ? { profile: block.profile, paths: secondReviewPaths(worktree, base) } : undefined;
};

// Starts one loop step in the slice's worktree, as the slice's builder (the reviewer for Review), and records the agent. `attempt` marks a restart
// of a step whose session died: its prompt gets the refocus lines. `failing` is the checks a QA seat saw fail.
export function launcher(root: string, slice: FactorySlice, ports: TickPaseo, ctx: Parameters<typeof launchStep>[0]["ctx"]) {
  const { id, mission, state } = slice;
  const steps = must(ports.steps, "ports.steps");
  const factory = readFactory(root);
  const outcome = factory.missions.find((item) => item.id === mission)?.outcome ?? "";
  const spend = sliceSpendKey(slice);
  return async (step: LoopStep, round: number, extra: { cycle?: ReturnType<typeof readCycles>[number]; cycles?: ReturnType<typeof readCycles>; attempt?: number; failing?: string; reviewMode?: ReviewMode; second?: { profile: string; paths: string[] } } = {}) => {
    const seat = step === "review" ? "reviewer" : "builder";
    // The second Review, by what the caller asked for or, on a restart or a stale-head relaunch, by the story's own `second_review`:
    // it runs on the repo's secondReview profile whatever pins or routing would pick.
    const second =
      extra.second ??
      (step === "review" && state.story && existsSync(state.story) && frontmatter(readText(state.story)).second_review
        ? secondOf(state.worktree, ctx.base || "origin/main")
        : undefined);
    // One step agent per slice: while the slice's seat or the story's agent is still working, nothing new starts. A manager
    // that rewrites the story's step mid-review would otherwise get a second reviewer one tick later, reloading every skill.
    const live = await liveStepAgent(ports, [state.agent, state.story && existsSync(state.story) ? frontmatter(readText(state.story)).agent : undefined]);
    if (live) return { kind: "alive", slice: id, agent: live } as TickResult;
    // A seat agent the daemon still runs for this slice that the state doesn't name (a second tick's start, or one whose id
    // was lost) also holds the slice: two agents must never work one worktree.
    const orphan = await listedSeatAgent(root, slice, ports, { exclude: state.agent ? [state.agent] : [] });
    if (orphan) return { kind: "waiting", slice: id, why: `seat agent ${orphan} is still running on this slice` } as TickResult;
    // A mission that pins its models (quickpress-rea) takes the step's model from its own pipeline.json, whatever the
    // product, Orchestrator or Hearthplay defaults would pick. A model it can't resolve, or one outside its allowed set,
    // starts nothing.
    const pinned = await missionLaunchModel(root, mission, step, ports);
    if (pinned && "refused" in pinned) {
      console.warn(`orchestrator: refused to start ${mission} ${step} on slice ${id}: ${pinned.refused}`);
      return { kind: "waiting", slice: id, why: `model refused: ${pinned.refused}` } as TickResult;
    }
    // A broken preview site or browser port is the setup's problem: nothing starts and no restart is counted. The story keeps
    // the step, round and failing checks, so the launch resumes as it was once the setup answers.
    if (step !== "review") {
      const busy = e2eBusyFor(root, slice, ports.e2e);
      const setup = (await setupGate(root, slice, ports)) ?? (busy ? ({ kind: "waiting", slice: id, why: busy } as TickResult) : null);
      if (setup) {
        if (state.story && existsSync(state.story)) writeFrontmatter(state.story, { step, round, ...(extra.failing ? { failing: JSON.stringify(extra.failing) } : {}) });
        return setup;
      }
    }
    // A restart of the same step in the same round counts against the mission's restart cap.
    if (extra.attempt) {
      const stuck = await noteRespawn(root, slice, ports);
      if (stuck) return stuck;
    }
    // The head this step starts on, so a verdict written after the branch moved on is not taken for the current head.
    await noteSeatStart(root, slice, seat);
    // The policy refusing this seat's provider blocks the slice, with no retry and no restart counted.
    const { stateRel } = sliceHarness(root, slice);
    const memoryRoot = sliceRepoFolder(root, slice);
    const hasMemory = Boolean(state.worktree && state.story) && existsSync(join(memoryRoot, MEMORY_DIR));
    if (hasMemory && existsSync(state.story)) {
      try {
        writeFrontmatter(state.story, { memory_step_loaded: null });
      } catch {
        // stepMemory will report story write failures as warnings without failing the seat.
      }
    }
    const memory: Awaited<ReturnType<typeof stepMemory>> =
      hasMemory && ["plan", "implement", "review", "fix"].includes(step)
        ? await stepMemory({
            root: memoryRoot,
            worktree: state.worktree,
            storyFile: state.story,
            story: `${spend.initiative}/${spend.story}`,
            step,
            plan: readSection(readText(join(state.worktree, stateRel)), "Plan"),
            storyText: `${ctx.title}\n${ctx.body}`,
            cycle: extra.cycle?.number,
            failing: extra.failing,
            base: ctx.base || "origin/main",
            // Factory seats never trigger model-cost seeding on their own; missing memory is a clean no-op above.
            seed: async () => {},
            inflight: new Map(),
            knownMistakes: repoKnownMistakes(state.worktree),
          })
        : { brief: [], warnings: [] };
    // Model routing, in order: a pin wins; a holdout story gets none; then a small story (Implement and Fix on "fast", Review
    // round 1 on "deep"); then Review round 2 one rung cheaper; then the ladder trial. Only on the Orchestrator repo, and
    // manager.md can turn each lever off. The small and round 2 levers trial nothing, so they pass no ladder.
    const switches = factory.manager.seatRoute;
    const routed = !pinned && isOrchestratorRepo(memoryRoot);
    const holdout = Boolean(state.story) && existsSync(state.story) && readArm(state.story, `${spend.initiative}/${ctx.id}`) === "holdout";
    const profiles = routed && !holdout ? await missionProfiles(ports) : [];
    // A branch on the repo's secondReview paths keeps the step's own (or tuned high-risk) profile.
    const highRisk = profiles.length > 0 && highRiskTouched(state.worktree, ctx.base || "origin/main", readText(join(state.worktree, stateRel)));
    const small =
      profiles.length > 0 &&
      !highRisk &&
      switches.small &&
      (step === "implement" || step === "fix" || (step === "review" && round < 2)) &&
      smallStory(readText(join(state.worktree, stateRel)));
    const smallProfile = small ? profileForTier(profiles, step === "review" ? "deep" : "fast", "claude") : null;
    const stepDown = !smallProfile && !highRisk && switches.r2 && step === "review" && round >= 2;
    const routes = routed && !holdout && !smallProfile && !stepDown && switches.ladder;
    const routeLadder = routes ? seatLadder(profiles) : [];
    // Expected result runs after stepMemory, which sets the holdout arm.
    const expected = hasMemory ? await factoryExpectedResult(root, slice, step, ports) : null;
    if (expected && existsSync(state.story)) {
      try {
        writeFrontmatter(state.story, { expected_shown: "true" });
      } catch {
        // Non-fatal: never block the seat launch on a frontmatter stamp.
      }
    }
    // Plan's previous related story, not gated on memory: relatedForPlan assigns the arm when none is set.
    const related = step === "plan" && existsSync(state.story) ? relatedForPlan(state.worktree, { id: spend.story, path: state.story }) : undefined;
    let agent: string;
    try {
      agent = await launchStep({
        api: steps.api,
        storyFile: state.story,
        worktree: state.worktree,
        ctx,
        step,
        round,
        labels: {
          kind: "factory-seat",
          seat,
          "factory-slice": id,
          "factory-mission": mission,
          ...(hasMemory ? { "loop-repo": memoryRoot } : {}),
          "loop-initiative": spend.initiative,
          "loop-story": spend.story,
          ...(spend.phase ? { "loop-phase": spend.phase } : {}),
          "loop-step": step,
          "loop-round": String(round),
          ...(extra.cycles ? { "loop-cycles": "subagents" } : {}),
        },
        readPipeline: steps.readPipeline,
        readAgentConfig: () => steps.readAgentConfig(step, mission),
        ...(second ? { second } : {}),
        routeLadder,
        ...(routeLadder.length ? { routeOverPhase: true } : {}),
        brief: memory.brief,
        mistakes: memory.mistakes,
        memoryWarnings: memory.warnings,
        ...(expected ? { expected } : {}),
        ...(related ? { related } : {}),
        ...(hasMemory ? { tuningRoot: memoryRoot } : {}),
        create: (spec) => {
          // Honor the wiscodes-quickpress Review r2 step-down from Neon to Helium over pipeline.json's pinned reviewer model.
          const reviewR2Helium =
            mission === WISCODES_QUICKPRESS_MISSION &&
            step === "review" &&
            round >= 2 &&
            spec.config.provider === "antigravity/gemini-helium";
          let config = second || reviewR2Helium ? spec.config : (pinned?.config ?? spec.config);
          // `route_kind` tells the learning report this story ran in a factory seat, not the initiative loop.
          const marks: Record<string, string> = routed ? { route_kind: "factory-seat" } : {};
          if (second) {
            // The second Review's profile stays: no small lever, step-down or pin.
          } else if (smallProfile) {
            config = materializeProfile(smallProfile);
            marks.seat_route_small = "true";
          } else if (stepDown) {
            const cheaper = reviewStepDown(seatLadder(profiles), profiles, config, round);
            if (cheaper) {
              config = materializeProfile(cheaper);
              marks.seat_route_r2 = cheaper.id;
            }
          }
          if (Object.keys(marks).length && state.story && existsSync(state.story)) writeFrontmatter(state.story, marks);
          return startSeat(slice, ports, {
            config,
            prompt: [
              spec.prompt,
              ...(step === "implement"
                ? [
                    extra.cycle
                      ? `When this cycle is done, commit your work on the slice branch (or let the plugin commit on \`implement-done\`) and set \`## Status\` to \`implement-done\` in \`${stateRel}\`. Do not write \`build-done\` in \`proof.md\` while other cycles remain.`
                      : `When done, commit your work on the slice branch (or let the plugin commit on \`implement-done\`), set \`## Status\` to \`implement-done\` in \`${stateRel}\`, and write \`build-done\` in this slice's \`proof.md\`.`,
                    UNDO_GUARD,
                  ]
                : []),
              ...(extra.attempt ? refocusLines(outcome, factory.project) : []),
              ...(seat === "builder" && extra.failing ? [DIAGNOSIS_LINE] : []),
              ...(seat === "reviewer" ? deltaReviewLines(sliceDir(root, mission, id)) : []),
              ...quickpressSeatLines(slice, seat, Boolean(missionE2e(root, mission))),
              ...shipProvenLines(readText(join(sliceDir(root, mission, id), "state.md")), seat, Boolean(missionE2e(root, mission))),
            ].join("\n"),
            title: spec.title,
            labels: spec.labels,
          });
        },
        cycle: extra.cycle,
        cycles: extra.cycles,
        failing: extra.failing,
        attempt: extra.attempt,
        ...(extra.reviewMode ? { reviewMode: extra.reviewMode } : {}),
      });
    } catch (error) {
      if (error instanceof GuardrailRefusal) return blockSliceOnGuardrail(root, slice, ports, error.violation);
      throw error;
    }
    // The agent this one replaces is done with the slice; the spawn guard must not take it back.
    if (state.agent && state.agent !== agent) retireAgent(root, slice, state.agent);
    writeSliceState(root, mission, id, { seat, agent, attempt: state.attempt + (extra.attempt ? 1 : 0) });
    return { kind: "restarted", slice: id, agent } as TickResult;
  };
}

