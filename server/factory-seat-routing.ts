import { materializeProfile, type AgentProfile, type AgentCreateConfig } from "../shared/agent-profiles";
import { proofOf } from "../shared/proof";
import { planShape, storyShape } from "../shared/story-shape";
import { defaultRouteLadder, neighbourFor, providerOf } from "./model-routing";
import { planFilesIn } from "./plan-files";

const SMALL_MAX_FILES = 3;
const BIG_SHAPES = ["feature", "perf", "experiment"];

// The Claude rungs of the default ladder, cheapest first; a seat never routes to another provider.
export const seatLadder = (profiles: AgentProfile[]): string[] =>
  defaultRouteLadder(profiles).filter((id) => {
    const found = profiles.find((p) => p.id === id);
    return found !== undefined && providerOf(materializeProfile(found)) === "claude";
  });

// Small: the Proof is docs-exempt, or the Plan lists at most 3 files and its shape is not feature, perf or experiment.
export function smallStory(stateText: string): boolean {
  const proof = proofOf(stateText);
  if (proof.kind === "exempt" && /^docs\b/i.test(proof.why)) return true;
  const plan = /^## Plan\s*$([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(stateText)?.[1];
  if (plan === undefined) return false;
  const files = planFilesIn(stateText).length;
  if (files === 0 || files > SMALL_MAX_FILES) return false;
  return !BIG_SHAPES.includes(storyShape({ shape: planShape(plan)?.shape }));
}

export type SeatSwitches = { ladder: boolean; small: boolean; r2: boolean };

// manager.md frontmatter: each lever is on unless its key says `off`.
export const seatSwitches = (fields: Record<string, string>): SeatSwitches => ({
  ladder: fields.seat_route_ladder !== "off",
  small: fields.seat_route_small !== "off",
  r2: fields.seat_route_r2 !== "off",
});

// Review round 2 and later starts one rung cheaper on the ladder; null on round 1, at the bottom rung or off the ladder.
export const reviewStepDown = (ladder: string[], profiles: AgentProfile[], current: AgentCreateConfig, round: number): AgentProfile | null =>
  round >= 2 ? neighbourFor(ladder, profiles, current, "cheaper") : null;
