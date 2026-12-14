import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { AgentCreateConfig } from "../shared/agent-profiles";
import { DEFAULT_LOOP_CONFIG, type LoopConfig } from "../shared/initiative-loop";
import { bump, clearCauses, formatTally, nextRecovery, parseTally } from "../shared/recovery";
import type { LoopHost } from "../shared/loop-host";
import { phaseLabel } from "../shared/orchestration";
import { readSection } from "../shared/story-method";
import type { AlertStory } from "./alerts";
import { readStoryFiles, refreshInitiativeIndex, slugOf, writeFrontmatter } from "./harness-layout";
import type { LoopContext } from "./initiative-loop/context";
import { recordDecisionIn } from "./decision-log";
import { stepAgentConfig } from "./initiative-loop/steps";
import { KIND, confirmGone, isMerged, phaseDirs, phaseMeta, readText, type Initiative, type StoryFile } from "./initiative-loop/common";
import { gh as defaultGh } from "./pr-checks";
import { turnItems } from "./stuck-carry";
import { summarizeAfterPass, type WriteDeps } from "./phase-summary";
import type { LoopTurnEnded } from "../shared/loop-host";

// A phase is done when every story is merged and its acceptance check passed.
// An absent `acceptance` means the phase finished before the check existed, so it stays done.
export function phaseAccepted(phaseDir: string) {
  const stories = readStoryFiles(phaseDir);
  if (stories.length === 0 || !stories.every(isMerged)) return false;
  const acceptance = phaseMeta(phaseDir).acceptance?.trim().toLowerCase();
  return !acceptance || acceptance === "pass";
}

// The frontmatter that forgets bad-output: its count and the block it caused. Other counts stay.
const withoutBadOutput = (phaseDir: string) => ({ cause_tally: formatTally(clearCauses(parseTally(phaseMeta(phaseDir).cause_tally), ["bad-output"])), block_cause: null, blocked_at: null });

// The merge of `story` may have finished the phase: mark acceptance pending, once per merge.
// The key is the story id and its merge time, so a later merge (such as a gap story) asks again.
export function markAcceptanceDue(phaseDir: string, story: StoryFile) {
  const stories = readStoryFiles(phaseDir);
  if (stories.length === 0 || !stories.every(isMerged)) return;
  const mergedAt = stories.find((item) => item.id === story.id)?.meta.merged_at ?? "";
  const key = `${story.id}@${mergedAt}`;
  if (phaseMeta(phaseDir).acceptance_for === key) return;
  writeFrontmatter(join(phaseDir, "phase.md"), { acceptance: "pending", acceptance_for: key, ...withoutBadOutput(phaseDir) });
}

type Gh = (args: string[], cwd: string) => Promise<string>;
// Sets `acceptance` and replaces the `## Acceptance` section, so a re-run never leaves two.
function setVerdict(file: string, state: string, body: string) {
  const kept = readText(file).replace(/^##[ \t]+Acceptance[ \t]*\r?\n[\s\S]*?(?=^##[ \t]|(?![\s\S]))/m, "").trimEnd();
  writeFileSync(file, `${kept}\n\n## Acceptance\n\n${body}\n`, "utf8");
  writeFrontmatter(file, { acceptance: state });
}

export type AcceptanceInputs = {
  phase: string;
  architecture: string;
  stories: { id: string; title: string; outcome: string; files: string }[];
};

// What the acceptance agent reads: the phase, its architecture, and what each merged story did.
export async function gatherAcceptanceInputs(init: Initiative, phaseDir: string, gh: Gh = defaultGh): Promise<AcceptanceInputs> {
  const phaseText = readText(join(phaseDir, "phase.md"));
  // An older verdict would bias a new check, so it stays out.
  const old = readSection(phaseText, "Acceptance");
  const phase = old ? phaseText.replace(new RegExp(`^##\\s+Acceptance\\s*\\n${old.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "m"), "") : phaseText;
  const stories = await Promise.all(
    readStoryFiles(phaseDir).filter(isMerged).map(async (story: StoryFile) => {
      const files = story.meta.pr
        ? await gh(["pr", "diff", story.meta.pr, "--name-only"], init.root).then((out) => out.trim() || "(none)", () => "file list unavailable")
        : "file list unavailable";
      return { id: story.id, title: story.meta.title || story.id, outcome: readSection(readText(story.path), "Outcome").trim(), files };
    }),
  );
  return { phase, architecture: readText(join(phaseDir, "architecture.md")), stories };
}

// A read-only check with no plan tool: in plan mode Claude put its verdict in a plan block. Default mode has no
// ExitPlanMode; the prompt says not to write files.
export function acceptanceConfig(config: AgentCreateConfig): AgentCreateConfig {
  const provider = config.provider.split("/")[0];
  if (provider === "claude") return { ...config, modeId: "default" };
  if (provider === "cursor") return { ...config, modeId: "ask" };
  return config;
}

export function acceptancePrompt(inputs: AcceptanceInputs) {
  const stories = inputs.stories.map((s) => `### ${s.id}: ${s.title}\nOutcome:\n${s.outcome || "(none recorded)"}\nFiles changed:\n${s.files}`).join("\n\n");
  return [
    "Every story in this phase has merged. Check the phase goal and its \"Gaps this phase closes\" list against what merged. Read the repo as needed; do not change anything.",
    `## Phase\n${inputs.phase}`,
    `## Architecture\n${inputs.architecture}`,
    `## Merged stories\n${stories}`,
    "Put the verdict in your reply; do not call ExitPlanMode or write files.",
    "Reply with `Result: pass` when the phase meets its goal. Otherwise reply `Result: gaps`, then one line per gap:\n- Gap: <title> — <what is missing>",
  ].join("\n\n");
}

// Every story in the phase has merged: start the one acceptance agent, or watch the one that is running.
// Returns the loop reason. Never starts a second agent for the same check.
export async function runAcceptance(ctx: LoopContext, host: LoopHost, config: LoopConfig, init: Initiative, phaseDir: string) {
  const meta = phaseMeta(phaseDir);
  const label = phaseLabel(meta.phase ?? "");
  const file = join(phaseDir, "phase.md");
  const fail = (why: string) => {
    setVerdict(file, "failed", why);
    return `${label} acceptance failed: ${why}`;
  };
  const state = (meta.acceptance ?? "").trim().toLowerCase();
  if (state === "blocked") return `${label} acceptance blocked: ${readSection(readText(file), "Acceptance").trim() || "see phase.md"}`;
  if (state === "failed") {
    const why = readSection(readText(file), "Acceptance").trim();
    // A failure from before bad-output was counted gets one more check: it counts as attempt 1, so a second unreadable reply blocks.
    const legacy = why === UNREADABLE && !parseTally(meta.cause_tally)["bad-output"];
    if (!legacy) return `${label} acceptance failed: ${why || "see phase.md"}`;
    writeFrontmatter(file, { cause_tally: formatTally(bump(parseTally(meta.cause_tally), "bad-output")) });
  }
  if (state === "running") {
    if (meta.acceptance_agent && (await confirmGone(host, meta.acceptance_agent))) return fail("the acceptance agent is gone");
    return `checking ${label} against its goal`;
  }
  // Claim the check before the first await: advance has three callers, and a second one must see `running`.
  writeFrontmatter(file, { acceptance: "running", acceptance_agent: null, acceptance_at: new Date().toISOString() });
  try {
    const agentConfig = await stepAgentConfig(ctx, host, config, "review", init.root, init.root, init.slug);
    if (!agentConfig) return fail("the agent config can't be read");
    const prompt = acceptancePrompt(await gatherAcceptanceInputs(init, phaseDir));
    const workspace = (await host.listWorkspaces()).find((item) => item.directory === init.root) ?? (await host.adoptStoryWorkspace({ title: basename(init.root), directory: init.root }));
    const agent = await host.startStepAgent(workspace.id, {
      title: `${label} acceptance`,
      config: acceptanceConfig(agentConfig),
      prompt,
      labels: { kind: KIND, "loop-repo": init.root, "loop-initiative": init.slug, "loop-phase": basename(phaseDir), "loop-step": "acceptance" },
    });
    writeFrontmatter(file, { acceptance_agent: agent.id, acceptance_model: agentConfig.provider });
    return `checking ${label} against its goal`;
  } catch (error) {
    return fail(`could not start: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export type Acceptance = { kind: "pass" } | { kind: "gaps"; gaps: { title: string; detail: string }[] } | { kind: "invalid" };

// Read the agent's verdict. The last `Result:` line wins; `gaps` needs at least one `- Gap:` line.
export function parseAcceptance(text: string): Acceptance {
  const lines = text.split(/\r?\n/);
  const results = lines.map((line, i) => ({ i, m: /^[\s>*_`#-]*Result\s*:?[*_`\s]*:?\s*(\w+)/i.exec(line) })).filter((r) => r.m);
  const last = results[results.length - 1];
  if (!last?.m) return { kind: "invalid" };
  const verdict = last.m[1].toLowerCase();
  if (verdict === "pass") return { kind: "pass" };
  if (verdict !== "gaps") return { kind: "invalid" };
  const gaps: { title: string; detail: string }[] = [];
  for (const line of lines.slice(last.i + 1)) {
    const body = /^\s*[-*•]\s*[*_`]*Gap[*_`]*\s*:?[*_`]*\s*(.+)$/i.exec(line)?.[1]?.trim();
    if (!body) continue;
    const split = /\s*—\s*|\s+-\s+|\s*:\s+/.exec(body);
    const title = (split ? body.slice(0, split.index) : body).replace(/[*_`]/g, "").trim();
    const detail = split ? body.slice(split.index + split[0].length).trim() : "";
    if (title) gaps.push({ title, detail });
  }
  return gaps.length ? { kind: "gaps", gaps } : { kind: "invalid" };
}

const MAX_GAP_STORIES = 5;

// Files each gap as a todo story: the next NN after the highest in the phase, and the next id in the phase's style (`S16` after `S15`).
function fileGapStories(init: Initiative, phaseDir: string, gaps: { title: string; detail: string }[]) {
  const here = readStoryFiles(phaseDir);
  let nn = Math.max(0, ...here.map((s) => Number(/^(\d+)-/.exec(basename(s.path))?.[1]) || 0));
  const prefix = /^(.*?)\d+$/.exec(here.at(-1)?.id ?? "")?.[1] ?? "S";
  let n = Math.max(0, ...phaseDirs(init).flatMap((dir) => readStoryFiles(dir)).map((s) => (s.id.startsWith(prefix) ? Number(s.id.slice(prefix.length)) || 0 : 0)));
  for (const gap of gaps.slice(0, MAX_GAP_STORIES)) {
    const id = `${prefix}${++n}`;
    const body = `---\nid: ${id}\ntitle: ${gap.title.replace(/\n/g, " ")}\nstatus: todo\ndiscovered_from: acceptance\n---\n\n${gap.detail || gap.title}\n`;
    writeFileSync(join(phaseDir, "stories", `${String(++nn).padStart(2, "0")}-${slugOf(gap.title) || id.toLowerCase()}.md`), body, "utf8");
  }
}

// The text the agent answered with: its assistant messages and plan blocks in order. The newest one that parses
// as a verdict wins (a plan block can follow a message that only announced it); else the newest text, else null.
export function readVerdict(event: LoopTurnEnded): string | null {
  const texts: string[] = [];
  for (const item of turnItems(event.timeline)) {
    const text = item.type === "assistant_message" ? (item as { text?: unknown }).text : item.type === "tool_call" && item.detail?.type === "plan" ? item.detail.text : undefined;
    if (typeof text === "string") texts.push(text);
  }
  return [...texts].reverse().find((text) => parseAcceptance(text).kind !== "invalid") ?? texts.at(-1) ?? null;
}

// A reply with no verdict is cause bad-output, counted with the recovery policy. The first run is attempt 1, so with
// cap 2 the first unreadable reply sends the check back for a fresh agent and the second blocks the phase.
export const UNREADABLE = "The acceptance agent's reply had no `Result: pass` or `Result: gaps` line with gap lines.";
function unreadable(phaseDir: string, cap: number): "retry" | "blocked" {
  const file = join(phaseDir, "phase.md");
  const tally = bump(parseTally(phaseMeta(phaseDir).cause_tally), "bad-output");
  const cause_tally = formatTally(tally);
  if (nextRecovery("bad-output", tally, { cap }).action === "retry") {
    writeFrontmatter(file, { acceptance: "pending", acceptance_agent: null, cause_tally });
    return "retry";
  }
  setVerdict(file, "blocked", UNREADABLE);
  writeFrontmatter(file, { block_cause: "bad-output", blocked_at: new Date().toISOString(), cause_tally });
  return "blocked";
}

// A blocked phase as an alert target: the story alert path needs a status, an alert cause and a block time.
// The key is the phase file and `blocked_at`, so one block sends one alert.
export function phaseAlertStory(phaseDir: string): AlertStory | null {
  const meta = phaseMeta(phaseDir);
  if (meta.acceptance?.trim().toLowerCase() !== "blocked" || !meta.block_cause) return null;
  const path = join(phaseDir, "phase.md");
  return {
    id: phaseLabel(meta.phase ?? ""),
    path,
    meta: { status: "blocked", alert: meta.block_cause, title: "Acceptance check", blocked_at: meta.blocked_at ?? "", blocked_reason: readSection(readText(path), "Acceptance").trim() },
  };
}

// The acceptance agent's turn ended: file its verdict in phase.md, file gap stories, and refresh the index.
export function finishAcceptance(init: Initiative, phaseDir: string, event: LoopTurnEnded, cap = DEFAULT_LOOP_CONFIG.maxRetries, summary: WriteDeps = {}): Promise<void> {
  const file = join(phaseDir, "phase.md");
  // A late turn end from an agent that phase.md no longer records must not overwrite the current check.
  if (phaseMeta(phaseDir).acceptance_agent !== event.agentId) return Promise.resolve();
  let summarized: Promise<void> = Promise.resolve();
  const label = phaseLabel(phaseMeta(phaseDir).phase ?? "");
  // The verdict has no story, so its line goes to the initiative with story null.
  const note = (text: string, why: string) => recordDecisionIn(init.dir, null, { kind: "acceptance", text, by: phaseMeta(phaseDir).acceptance_model || "acceptance", why });
  const failed = (why: string) => {
    setVerdict(file, "failed", why);
    note(`Acceptance failed for ${label}`, why);
  };
  const reply = readVerdict(event);
  const verdict = reply ? parseAcceptance(reply) : { kind: "invalid" as const };
  if (event.outcome.kind === "canceled") failed("The acceptance agent was stopped before it answered.");
  else if (event.outcome.kind === "failed") failed(`The acceptance agent's turn failed: ${event.outcome.message}.`);
  else if (verdict.kind === "pass") {
    setVerdict(file, "pass", `Passed ${new Date().toISOString().slice(0, 10)}`);
    writeFrontmatter(file, withoutBadOutput(phaseDir));
    note(`Acceptance passed ${label}`, "the acceptance agent found the phase meets its goal");
    // Built from files on disk after the verdict is filed; it never throws, so the verdict stands.
    summarized = summarizeAfterPass(init, phaseDir, summary);
  } else if (verdict.kind === "gaps") {
    fileGapStories(init, phaseDir, verdict.gaps);
    setVerdict(file, "gaps", verdict.gaps.map((gap) => `- ${gap.title}${gap.detail ? ` — ${gap.detail}` : ""}`).join("\n"));
    writeFrontmatter(file, withoutBadOutput(phaseDir));
    note(`Acceptance found ${verdict.gaps.length} gap${verdict.gaps.length === 1 ? "" : "s"} in ${label}`, verdict.gaps.map((gap) => gap.title).join("; "));
  } else {
    const next = unreadable(phaseDir, cap);
    note(`Acceptance reply for ${label} was unreadable, ${next === "retry" ? "so the check is asked again" : "so the phase is blocked"}`, UNREADABLE);
  }
  refreshInitiativeIndex(init.dir);
  return summarized;
}
