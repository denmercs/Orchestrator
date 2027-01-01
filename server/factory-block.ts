import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { FactorySlice } from "../shared/factory";
import type { Violation } from "../shared/guardrails";
import { STORY_FILE, alertEvents, type AlertStory } from "./alerts";
import { buildGateProblems } from "./factory-build-gate";
import { sliceDir, writeSliceState } from "./factory-layout";
import { factoryVerifyStep } from "./factory-verify-gate";
import { GuardrailRefusal } from "./guardrail-calls";
import { frontmatter, readStoryFiles, writeFrontmatter } from "./harness-layout";
import { block as loopBlock } from "./initiative-loop/common";
import type { TickPaseo, TickResult } from "./factory-tick";
import { applyStuck, missionStuckCaps, noteFailedRound } from "./factory-stuck-cap";
import { headSha, readText, sliceHarnessPath } from "./factory-seat-state";
import { nudgePrompt } from "./story-steps";

// A slice that cannot go on tells the manager once and leaves the runnable set (`ready: blocked`), so the next slice can run.
// The manager clears `ready` in the slice's state.md to put it back. Also the block for a seat that looks stuck at its turn end.
export async function block(
  root: string,
  slice: FactorySlice,
  ports: Pick<TickPaseo, "steer">,
  why: string,
  how = "Clear `ready` in its state.md once it is sorted out.",
  failedRound = true,
): Promise<TickResult> {
  // A block ends the round without passing: the manager clearing `ready` starts the next one, so it counts.
  if (failedRound) noteFailedRound(root, slice, "block", why);
  const line = `Slice ${slice.id} is blocked: ${why} ${how}`;
  await ports.steer?.(line, slice.mission);
  writeSliceState(root, slice.mission, slice.id, { ready: "blocked" });
  return { kind: "waiting", slice: slice.id, why };
}

// What a scout sent back to build still has open, in its slice folder; the next builder seat's prompt lists it.
export const FIX_LIST = "fix-list.md";

export const gateList = (problems: string[]) =>
  ["Build gate (checked by the plugin before QA):", ...problems.map((problem) => `- ${problem}`)].join("\n");

// The build gate's problems, or the slice's block when the policy denies one of the gate's commands. With a `verify` port, a
// `ship` slice whose build gate came back empty also runs the repo's Verify on its head: the result is that run's problems,
// or `waiting` while it runs. A run recorded for this head means the build gate already passed, so only the run is polled.
export async function runBuildGate(root: string, slice: FactorySlice, ports: TickPaseo): Promise<string[] | TickResult> {
  try {
    const head = ports.verify ? await headSha(slice.state.worktree).catch(() => "") : "";
    const running = head !== "" && frontmatter(readText(join(sliceDir(root, slice.mission, slice.id), "state.md"))).verify_job_sha === head;
    const problems = running ? [] : await (ports.buildGate ?? ((r, s) => buildGateProblems(r, s, ports.guardrails)))(root, slice);
    if (problems.length > 0 || !ports.verify || !head) return problems;
    const verified = await factoryVerifyStep(root, slice, head, { driver: ports.verify, home: ports.guardrails?.home });
    if (verified && !Array.isArray(verified)) {
      if (!missionStuckCaps(root, slice.mission)) return [verified.setup];
      return applyStuck(root, slice, ports, "setup", verified.setup);
    }
    return verified ?? { kind: "waiting", slice: slice.id, why: "verify running" };
  } catch (error) {
    if (error instanceof GuardrailRefusal) return blockSliceOnGuardrail(root, slice, ports, error.violation);
    throw error;
  }
}

// The build gate failed: the builder gets the list (in `fix-list.md`, and as a message when its session is still there) and
// must write a new `build-done` after fixing it. No round is spent.
export async function buildGateHold(
  root: string,
  slice: FactorySlice,
  ports: Pick<TickPaseo, "send">,
  hasSession: boolean,
  problems: string[],
  head: string,
  buildDoneSeen: number,
): Promise<TickResult> {
  const dir = sliceDir(root, slice.mission, slice.id);
  const list = gateList(problems);
  writeFileSync(join(dir, FIX_LIST), `${list}\n`, "utf8");
  writeFrontmatter(join(dir, "state.md"), { build_done_seen: String(buildDoneSeen), gate_head: head || null });
  if (slice.state.agent && ports.send && hasSession) {
    const ask = `${list}\nFix only these, commit, then write a new \`build-done\` line in this slice's \`proof.md\`.`;
    await ports.send(slice.state.agent, nudgePrompt(ask)).catch(() => undefined);
  }
  return { kind: "waiting", slice: slice.id, why: `the build gate found ${problems.length} problem(s) before QA` };
}

// A slice that needs a person ends its step without a retry: the slice goes `ready: blocked` and is not counted as a failed round.
// An initiative story gets the loop's own block (status, `alert: <cause>`, a decision line); any other slice gets the same alert
// built from its worktree state file. One alert goes out, with the loop's key, so the loop's sweep dedupes it. `cause` is the
// alert's (`guardrail`, `second-review`); a guardrail block is the policy's, any other the plugin's.
export async function blockSliceWithAlert(
  root: string,
  slice: FactorySlice,
  ports: Pick<TickPaseo, "steer" | "guardrails">,
  cause: "guardrail" | "second-review",
  why: string,
): Promise<TickResult> {
  const by = cause === "guardrail" ? "policy" : "plugin";
  const path = slice.state.story;
  const story = path && existsSync(path) && STORY_FILE.test(path) ? readStoryFiles(dirname(dirname(path))).find((file) => file.path === path) : undefined;
  let alertStory: AlertStory;
  let slug: string;
  if (story) {
    loopBlock(story, why, cause, "step", cause === "guardrail", undefined, cause, by);
    alertStory = { id: story.id, path: story.path, meta: frontmatter(readText(story.path)) };
    slug = /[\\/]initiatives[\\/]([^\\/]+)[\\/]/.exec(story.path)?.[1] ?? slice.mission;
  } else {
    const meta = { title: slice.id, status: "blocked", alert: cause, blocked_reason: why, blocked_at: new Date().toISOString() };
    alertStory = { id: slice.id, path: sliceHarnessPath(root, slice), meta };
    slug = slice.mission;
  }
  try {
    for (const event of alertEvents(slug, alertStory, "")) await ports.guardrails?.alert(event);
  } catch (error) {
    console.warn(`orchestrator: ${cause} alert failed`, slice.id, error);
  }
  return block(root, slice, ports, cause === "guardrail" ? `${why} (by policy).` : why, undefined, false);
}

// A guardrail refusal is that block, worded with the rule.
export const blockSliceOnGuardrail = (root: string, slice: FactorySlice, ports: Pick<TickPaseo, "steer" | "guardrails">, violation: Violation) =>
  blockSliceWithAlert(root, slice, ports, "guardrail", `Guardrail ${violation.rule}: ${violation.reason}`);
