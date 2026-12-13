import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { LoopConfig } from "../shared/initiative-loop";
import type { LoopHost } from "../shared/loop-host";
import { phaseLabel } from "../shared/orchestration";
import { readSection } from "../shared/story-method";
import { readOnlyConfig } from "./advisor";
import { readStoryFiles, refreshInitiativeIndex, slugOf, writeFrontmatter } from "./harness-layout";
import type { LoopContext } from "./initiative-loop/context";
import { stepAgentConfig } from "./initiative-loop/steps";
import { KIND, confirmGone, isMerged, phaseDirs, phaseMeta, readText, type Initiative, type StoryFile } from "./initiative-loop/common";
import { gh as defaultGh } from "./pr-checks";
import { turnItems } from "./stuck-carry";
import type { LoopTurnEnded } from "../shared/loop-host";

// A phase is done when every story is merged and its acceptance check passed.
// An absent `acceptance` means the phase finished before the check existed, so it stays done.
export function phaseAccepted(phaseDir: string) {
  const stories = readStoryFiles(phaseDir);
  if (stories.length === 0 || !stories.every(isMerged)) return false;
  const acceptance = phaseMeta(phaseDir).acceptance?.trim().toLowerCase();
  return !acceptance || acceptance === "pass";
}

// The merge of `story` may have finished the phase: mark acceptance pending, once per merge.
// The key is the story id and its merge time, so a later merge (such as a gap story) asks again.
export function markAcceptanceDue(phaseDir: string, story: StoryFile) {
  const stories = readStoryFiles(phaseDir);
  if (stories.length === 0 || !stories.every(isMerged)) return;
  const mergedAt = stories.find((item) => item.id === story.id)?.meta.merged_at ?? "";
  const key = `${story.id}@${mergedAt}`;
  if (phaseMeta(phaseDir).acceptance_for === key) return;
  writeFrontmatter(join(phaseDir, "phase.md"), { acceptance: "pending", acceptance_for: key });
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

export function acceptancePrompt(inputs: AcceptanceInputs) {
  const stories = inputs.stories.map((s) => `### ${s.id}: ${s.title}\nOutcome:\n${s.outcome || "(none recorded)"}\nFiles changed:\n${s.files}`).join("\n\n");
  return [
    "Every story in this phase has merged. Check the phase goal and its \"Gaps this phase closes\" list against what merged. Read the repo as needed; do not change anything.",
    `## Phase\n${inputs.phase}`,
    `## Architecture\n${inputs.architecture}`,
    `## Merged stories\n${stories}`,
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
  if (state === "failed") return `${label} acceptance failed: ${readSection(readText(file), "Acceptance").trim() || "see phase.md"}`;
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
      config: readOnlyConfig(agentConfig),
      prompt,
      labels: { kind: KIND, "loop-repo": init.root, "loop-initiative": init.slug, "loop-phase": basename(phaseDir), "loop-step": "acceptance" },
    });
    writeFrontmatter(file, { acceptance_agent: agent.id });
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

// The acceptance agent's turn ended: file its verdict in phase.md, file gap stories, and refresh the index.
export function finishAcceptance(init: Initiative, phaseDir: string, event: LoopTurnEnded) {
  const file = join(phaseDir, "phase.md");
  // A late turn end from an agent that phase.md no longer records must not overwrite the current check.
  if (phaseMeta(phaseDir).acceptance_agent !== event.agentId) return;
  const failed = (why: string) => setVerdict(file, "failed", why);
  const reply = turnItems(event.timeline)
    .filter((item): item is typeof item & { text: string } => item.type === "assistant_message" && typeof (item as { text?: unknown }).text === "string")
    .at(-1)?.text;
  const verdict = reply ? parseAcceptance(reply) : { kind: "invalid" as const };
  if (event.outcome.kind === "canceled") failed("The acceptance agent was stopped before it answered.");
  else if (event.outcome.kind === "failed") failed(`The acceptance agent's turn failed: ${event.outcome.message}.`);
  else if (verdict.kind === "pass") setVerdict(file, "pass", `Passed ${new Date().toISOString().slice(0, 10)}`);
  else if (verdict.kind === "gaps") {
    fileGapStories(init, phaseDir, verdict.gaps);
    setVerdict(file, "gaps", verdict.gaps.map((gap) => `- ${gap.title}${gap.detail ? ` — ${gap.detail}` : ""}`).join("\n"));
  } else failed("The acceptance agent's reply had no `Result: pass` or `Result: gaps` line with gap lines.");
  refreshInitiativeIndex(init.dir);
}
