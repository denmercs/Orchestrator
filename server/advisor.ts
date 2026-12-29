import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { AgentCreateConfig } from "../shared/agent-profiles";
import type { LoopStep } from "../shared/initiative-loop";
import type { LoopHost, LoopTurnEnded } from "../shared/loop-host";
import { clearCauses, formatTally, parseTally } from "../shared/recovery";
import { readCycles } from "../shared/story-method";
import { readStoryFiles, writeFrontmatter } from "./harness-layout";
import { guardHome, guardProvider } from "./guardrail-calls";
import { recordDecision } from "./decision-log";
import { KIND, block, confirmGone, git, isDeadSession, readText, stateFile, type Initiative, type StoryFile } from "./initiative-loop/common";
import type { LoopContext } from "./initiative-loop/context";
import { startStep, stepAgentConfig } from "./initiative-loop/steps";
import { clearStuckTally, type RecoveryEvidence } from "./recovery";
import { testorchView } from "./testorch-view";
import { turnItems } from "./stuck-carry";
import { briefRuns } from "./turn-progress";

// How many diff lines the advisor sees; a longer diff is cut and says how much was left out.
export const ADVISOR_DIFF_LINES = 400;

export type AdvisorInputs = {
  cycle: string;
  failing: string[];
  group: string;
  logTails: string[];
  diff: string;
};

function cappedDiff(diff: string) {
  const lines = diff.split("\n");
  if (lines.length <= ADVISOR_DIFF_LINES) return diff;
  const left = lines.length - ADVISOR_DIFF_LINES;
  return `${lines.slice(0, ADVISOR_DIFF_LINES).join("\n")}\n... ${left} more lines not shown`;
}

// The read-only advisor's prompt: the same tests keep failing, so say why in three lines.
export function advisorPrompt(input: AdvisorInputs) {
  return [
    "The same tests keep failing after repeated retries. You are the advisor: find out why and say what to change.",
    "",
    `Cycle: ${input.cycle}`,
    "",
    "Failing tests:",
    ...input.failing.map((name) => `- ${name}`),
    "",
    "Root cause group:",
    input.group,
    "",
    "Recent log tails:",
    ...input.logTails.flatMap((tail) => [tail, ""]),
    "Story diff:",
    cappedDiff(input.diff),
    "",
    "Answer in three lines: the cause, what to change, which file.",
    "Reply with the answer only. Do not write any files and do not call ExitPlanMode.",
  ].join("\n");
}

// Keeps the advisor read-only through its mode, the one lever the host gives both providers:
// Claude plans, Cursor asks. Other providers keep their mode; the prompt still says reply only.
export function readOnlyConfig(config: AgentCreateConfig): AgentCreateConfig {
  const provider = config.provider.split("/")[0];
  if (provider === "claude") return { ...config, modeId: "plan" };
  if (provider === "cursor") return { ...config, modeId: "ask" };
  return config;
}

export const ADVISOR_LOG_LINES = 40;
const STOP_LINE = "An advisor is looking at why these tests keep failing. Stop and wait; do not edit or run anything until you are told to continue.";

// What the advisor reads, gathered from the story's worktree. Parts that can't be read come back empty.
export async function gatherInputs(story: StoryFile): Promise<AdvisorInputs> {
  const { meta } = story;
  const worktree = meta.worktree;
  let failing: string[] = [];
  try {
    const parsed: unknown = JSON.parse(meta.fail_tests || "[]");
    if (Array.isArray(parsed)) failing = parsed.map(String);
  } catch {
    // an unreadable list is no list
  }
  const cycle = readCycles(readText(stateFile(worktree))).find((item) => String(item.number) === meta.cycle);
  const group = testorchView(worktree)?.groups.find((item) => item.tests.some((name) => failing.includes(name)));
  const logTails = briefRuns(worktree, meta.step || "implement", 0)
    .slice(-2)
    .map((run) => readText(join(worktree, ".harness", "logs", run.name)).split("\n").slice(-ADVISOR_LOG_LINES).join("\n"));
  const base = meta.base || "origin/main";
  const committed = await git(worktree, ["diff", `${base}...HEAD`]).catch(() => "");
  const uncommitted = await git(worktree, ["diff", "HEAD"]).catch(() => "");
  return {
    cycle: cycle?.line ?? "none",
    failing,
    group: group ? `${group.cause}: ${group.tests.join(", ")}` : "none",
    logTails,
    diff: [committed, uncommitted].filter(Boolean).join("\n"),
  };
}

// Starts the one read-only advisor for a story whose same tests keep failing. Never loops: a host that can't
// start it, or no config for it, blocks the story with the alert.
export async function adviseOnce(
  ctx: LoopContext,
  story: StoryFile,
  failure: RecoveryEvidence,
  gather: (story: StoryFile) => Promise<AdvisorInputs> = gatherInputs,
): Promise<boolean> {
  const giveUp = (why: string) => {
    block(story, `${failure.blockReason ?? failure.reason} ${why}`, "same-test-failing", "stuck", true, failure.signal, "same-test-failing");
    return true;
  };
  const { meta } = story;
  const host = ctx.host;
  if (!host || !failure.loop) return giveUp("The same tests keep failing, and no advisor could be started.");
  const { init } = failure.loop;
  try {
    const config = await stepAgentConfig(ctx, host, await ctx.readConfig(), "review", meta.worktree, init.root, init.slug);
    if (!config) return giveUp("The same tests keep failing, and the advisor's agent config can't be read.");
    if (!(await guardProvider(guardHome(ctx), story, config.provider))) return true;
    const prompt = advisorPrompt(await gather(story));
    const step = meta.step || "implement";
    const round = Number(meta.round) || 1;
    const agent = await host.startStepAgent(meta.workspace, {
      title: `${story.id} advisor`,
      config: readOnlyConfig(config),
      prompt,
      labels: {
        kind: KIND,
        "loop-repo": init.root,
        "loop-initiative": init.slug,
        "loop-story": story.id,
        "loop-phase": basename(failure.loop.phaseDir),
        "loop-step": "advisor",
        "loop-round": String(round),
      },
    });
    writeFrontmatter(story.path, {
      advised_at: new Date().toISOString(),
      advised_for: `${step}:${round}`,
      advisor_agent: agent.id,
      cause_tally: formatTally(clearCauses(parseTally(meta.cause_tally), ["same-test-failing"])),
    });
    // The Implement turn stops and waits; if it is already gone there is nothing to stop.
    await host.sendToStep(meta.agent, STOP_LINE, { activeTurnBehavior: "interrupt" }).catch(() => undefined);
    return true;
  } catch (error) {
    return giveUp(`The same tests keep failing, and the advisor could not start: ${error instanceof Error ? error.message : String(error)}.`);
  }
}

// The most the written verdict keeps, so a rambling advisor can't fill state.md.
export const ADVISOR_VERDICT_CHARS = 1500;

// state.md with `## Advisor` holding the verdict: an earlier section is replaced, otherwise one is appended.
export function writeAdvisorSection(state: string, verdict: string) {
  const section = `## Advisor\n\n${verdict.trim().slice(0, ADVISOR_VERDICT_CHARS)}\n`;
  const existing = /^##\s+Advisor\s*\n[\s\S]*?(?=^##\s|(?![\s\S]))/m;
  if (existing.test(state)) return state.replace(existing, () => `${section}\n`);
  return `${state.trimEnd()}\n\n${section}`;
}

const STUCK_COUNTERS = { idle_turns: null, fail_tests: null, fail_runs: null, ceremony_turns: null, fail_edits: null, stuck_ack: null };

// The advisor's turn ended. A good reply goes into `## Advisor` and a fresh Implement starts told to read it; an
// empty reply or a failed turn blocks with the alert; a turn you canceled blocks without one (you are already in it).
export async function finishAdvice(ctx: LoopContext, host: LoopHost, init: Initiative, phaseDir: string, story: StoryFile, event: LoopTurnEnded) {
  const { meta } = story;
  if (!meta.advisor_agent || event.agentId !== meta.advisor_agent) return;
  const stop = (why: string, alert: boolean) => {
    writeFrontmatter(story.path, { advisor_agent: null });
    block(story, `${why} Read the failing tests in the worktree.`, "same-test-failing", "stuck", true, undefined, alert ? "same-test-failing" : undefined);
  };
  if (event.outcome.kind === "canceled") return stop("The advisor was stopped before it answered.", false);
  if (event.outcome.kind === "failed") return stop(`The advisor's turn failed: ${event.outcome.message}.`, true);
  const reply = turnItems(event.timeline)
    .filter((item): item is typeof item & { text: string } => item.type === "assistant_message" && typeof (item as { text?: unknown }).text === "string")
    .at(-1)?.text;
  if (!reply?.trim()) return stop("The advisor finished without an answer.", true);
  const worktree = meta.worktree;
  writeFileSync(stateFile(worktree), writeAdvisorSection(readText(stateFile(worktree)), reply), "utf8");
  writeFrontmatter(story.path, { advisor_agent: null, ...STUCK_COUNTERS });
  clearStuckTally(story);
  const fresh = readStoryFiles(phaseDir).find((item) => item.id === story.id) ?? story;
  const cycle = readCycles(readText(stateFile(worktree))).find((item) => String(item.number) === meta.cycle);
  recordDecision(fresh, { kind: "advisor", text: `Advisor answered ${story.id}`, by: "advisor", why: reply.trim() });
  await startStep(ctx, host, await ctx.readConfig(), init, phaseDir, fresh, ((meta.step || "implement") as LoopStep), Number(meta.round) || 1, { cycle, advised: true });
}

// How long an advisor may take before the story blocks for the person.
export const ADVISOR_TIMEOUT_MS = 30 * 60_000;

// The supervision tick's look at a story that is waiting on its advisor (its Implement turn was stopped on
// purpose, so it is never nudged or restarted). A session that is confirmed gone, or an advisor past its time,
// blocks the story with the alert; a host that doesn't answer, or a live advisor within its time, changes nothing.
export async function checkAdvisor(_ctx: LoopContext, loopHost: LoopHost, story: StoryFile) {
  const id = story.meta.advisor_agent;
  if (!id) return;
  const session = await loopHost.refreshSession(id);
  if (session === undefined) return;
  const gone = isDeadSession(session) && (await confirmGone(loopHost, id));
  const advisedAt = Date.parse(story.meta.advised_at ?? "");
  const late = !Number.isNaN(advisedAt) && Date.now() - advisedAt > ADVISOR_TIMEOUT_MS;
  if (!gone && !late) return;
  const why = gone ? "The advisor's session is gone." : `The advisor took more than ${ADVISOR_TIMEOUT_MS / 60_000} minutes.`;
  writeFrontmatter(story.path, { advisor_agent: null });
  block(story, `${why} The same tests keep failing. Read the failing tests in the worktree.`, "same-test-failing", "stuck", true, undefined, "same-test-failing");
}
