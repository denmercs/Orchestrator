import { MARKERS, readCycles, readMarker, readSection, type LoopStep } from "./story-method";

const DONE_MARKER: Partial<Record<LoopStep, string>> = {
  plan: MARKERS.planDone,
  diagnose: MARKERS.diagnoseDone,
};

// The done/answer markers each step may write (mirrors `STEP_ANSWERS` in the server loop).
const OWN_MARKERS: Partial<Record<LoopStep, string[]>> = {
  plan: [MARKERS.planDone],
  diagnose: [MARKERS.diagnoseDone, MARKERS.diagnoseBlocked],
  implement: [MARKERS.implementDone, MARKERS.implementBlocked],
  review: [MARKERS.reviewDone, MARKERS.reviewFailed],
  pr: [MARKERS.prDone],
};
const ALL_ANSWERS = new Set(Object.values(OWN_MARKERS).flat());

// True when `## Plan` has a `**Files:**` list with at least one backticked path (the shape `planFilesIn` reads).
const hasPlannedFile = (plan: string) => {
  const block = /^\*\*Files:\*\*\s*$([\s\S]*?)(?=^\*\*|(?![\s\S]))/m.exec(plan)?.[1] ?? "";
  return block.split(/\r?\n/).some((line) => /^\s*[-*]\s+`[^`]+`/.test(line));
};

// The format problems in a finished step's `state.md`, in plain words; [] when it is fine. `finished` is the cycle the
// Implement agent owned: its number, "all" for a subagents parent, or null/undefined to skip the unticked-cycle check.
export function checkStepOutput(step: LoopStep, state: string, finished?: number | "all" | null): string[] {
  const { marker } = readMarker(state);
  const own = OWN_MARKERS[step];
  if (marker && own && ALL_ANSWERS.has(marker) && !own.includes(marker)) {
    return [`\`## Status\` says \`${marker}\`, which belongs to another step; this is the ${step} step, so write one of: ${own.join(", ")}.`];
  }
  const problems: string[] = [];
  if (marker === MARKERS.implementDone && finished != null) {
    const cycles = readCycles(state);
    const open = cycles.find((cycle) => !cycle.done && (finished === "all" || cycle.number === finished));
    if (open) problems.push(`Cycle ${open.number} is not ticked in \`## Cycles\`; tick it (\`- [x]\`) before writing implement-done.`);
  }
  const done = DONE_MARKER[step];
  if (!done || marker !== done) return problems;
  const plan = readSection(state, "Plan");
  if (!plan.trim()) problems.push("`## Plan` is missing or empty; write the plan under a `## Plan` heading.");
  else if (!hasPlannedFile(plan)) {
    problems.push("`## Plan` has no `**Files:**` list; add one with a backticked path on each bullet.");
  }
  if (!readCycles(state).some((cycle) => /^[-*]\s*\[[ xX]\]\s*Cycle\s+\d+/i.test(cycle.line))) {
    problems.push("`## Cycles` is missing or has no `- [ ] Cycle N — …` line; list the cycles as numbered checkboxes.");
  }
  return problems;
}
