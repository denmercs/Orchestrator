import {
  materializeProfile,
  pickProfile,
  profileForStep,
  profilesFromConfigGet,
  resolveRunnerConfig,
  withProductPlanReviewStepConfig,
  type AgentCreateConfig,
} from "../shared/agent-runner";

export { profilesFromConfigGet, withProductPlanReviewStepConfig };
import type { LoopConfig, LoopStep } from "../shared/initiative-loop";

// All the runner helpers read from the host: the daemon's config. Paseo satisfies it; any other host can too.
export type RunnerProfiles = { config: { get(): Promise<unknown> } };

export async function loadRunnerConfig(paseo: RunnerProfiles, profileId: string): Promise<AgentCreateConfig> {
  try {
    const got = await paseo.config.get();
    return resolveRunnerConfig(profilesFromConfigGet(got), profileId).config;
  } catch (error) {
    console.warn("orchestrator: unable to read agent profiles", error);
    return resolveRunnerConfig([], profileId).config;
  }
}

// A pipeline phase's explicit profile when it names one that resolves in Paseo, else null.
export async function loadExplicitPhaseConfig(
  paseo: RunnerProfiles,
  profileId: string | undefined,
): Promise<AgentCreateConfig | null> {
  if (!profileId?.trim()) return null;
  try {
    const profile = pickProfile(profilesFromConfigGet(await paseo.config.get()), profileId);
    if (profile) return materializeProfile(profile);
    console.warn("orchestrator: no agent profile named", profileId);
  } catch (error) {
    console.warn("orchestrator: unable to read agent profiles", error);
  }
  return null;
}

// A pipeline phase's own profile, or `fallback` (the runner's config) when it names none or none is found.
export async function loadPhaseConfig(
  paseo: RunnerProfiles,
  profileId: string | undefined,
  fallback: AgentCreateConfig,
): Promise<AgentCreateConfig> {
  return (await loadExplicitPhaseConfig(paseo, profileId)) ?? fallback;
}

export async function loadStepConfig(
  paseo: RunnerProfiles,
  loop: Pick<LoopConfig, "profiles">,
  step: LoopStep,
  runnerProfileId: string,
): Promise<AgentCreateConfig> {
  try {
    const got = await paseo.config.get();
    return profileForStep(loop, step, profilesFromConfigGet(got), runnerProfileId).config;
  } catch (error) {
    console.warn("orchestrator: unable to read agent profiles", error);
    return profileForStep(loop, step, [], runnerProfileId).config;
  }
}
