import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { AgentCreateConfig } from "../shared/agent-runner";
import { phaseLabel, type HarnessTracker } from "../shared/orchestration";
import { architectureMethod } from "./architecture-method";
import { refreshPlanFromJira, syncPlanFromStories } from "./plan-status";
import { withMcpScope } from "./mcp-scope";
import { PHASE_FILE, createHarnessEpic, epicDirFor, frontmatter, initiativeTitle, initiativeTracker, initiativesDir } from "./harness-layout";
import { createAgentInFolder } from "../shared/folder-agent";
import { claudeOnlyStepConfig } from "./factory/manager";
import { pathKey } from "./repo-picker";

// The plugin's own architecture step. Creating a phase starts one agent in the repo that
// explores the code, writes the phase's architecture.md and a story file per stage, then
// asks the open decisions one at a time, rewriting both after each answer. The method it
// follows lives in server/architecture-method.ts.

type PaseoApi = PluginHandlerContext["paseo"];

const ARCHITECT_KIND = "phase-architect";
// Marks architecture sessions in the session list, like ★ marks harness sessions.
const ARCHITECT_MARK = "📐";

export function architectPrompt(input: {
  root: string;
  epicPath: string;
  initiativePath: string;
  initiative: string;
  tracker: HarnessTracker;
  number: string;
  phase: string;
  title: string;
}) {
  const { root, epicPath, initiativePath, initiative, tracker, number, phase, title } = input;
  // Name the repo's vocabulary files only when it has them.
  const hasIndex = existsSync(join(root, "CONTEXT.md"));
  const hasAreas = existsSync(join(root, "docs/context"));
  const indexRead = hasIndex ? `CONTEXT.md${hasAreas ? " (an index; its terms live in docs/context/)" : ""}, ` : "";
  const longFileNote = hasAreas ? " (an area file under docs/context/ can be)" : "";
  return `You are planning the architecture for ${phase} "${title}" of the initiative "${initiative}".
Work only inside ${epicPath}/. Do not edit code, do not commit, do not touch other phases.
Call it "${phase}" in everything you write and say.

## Tracker
${tracker === "jira"
  ? "This initiative publishes to Jira (see Publishing below)."
  : "This initiative is tracked locally: its phases and stories/ in .harness are the epic and stories. Never create Jira issues for it."}

## This phase
- Plan file: ${epicPath}/architecture.md, frontmatter phase: ${number}, title: ${title},
  heading "# ${phase} — ${title}: architecture".
- Stories: ${epicPath}/stories/.
- If either already exists, resume from it. Never start over.

## Read before writing
- ${initiativePath}/initiative.md: the initiative's outcome.
- Every other phase's architecture.md under ${initiativePath}/phases/: what is already decided.
- The repo's AGENTS.md, CLAUDE.md, ${indexRead}docs/adr/, package or build files, entry points.
  When a file is long${longFileNote}, search it for the terms this phase
  touches and read only those sections.
- The modules this phase touches. Apply the deletion test; note shallow modules and callers
  that reach past an interface.

When the draft is written, give me the two paths in two lines, then start the decision loop.

${architectureMethod(hasIndex ? "CONTEXT.md, README" : "README")}`;
}

async function architectRunning(paseo: PaseoApi, dir: string) {
  const listed = await paseo.agents.list({ filter: { includeArchived: false }, page: { limit: 200 } });
  return listed.entries.some(
    ({ agent }) =>
      agent.labels?.kind === ARCHITECT_KIND && agent.labels?.["harness-phase"] === dir && agent.status !== "closed",
  );
}

// Starts the architecture agent for a phase (repo-relative epic folder). Refused while one is open.
export async function startPhaseArchitect(
  paseo: PaseoApi,
  input: { repo: string; epic: string },
  agentConfig: AgentCreateConfig,
) {
  try {
    const root = resolve(input.repo);
    const epicDir = epicDirFor(root, input.epic);
    if (!epicDir) throw new Error(`${input.epic} is not a phase under .harness/initiatives.`);
    const epicPath = relative(root, epicDir).split(sep).join("/");
    if (await architectRunning(paseo, epicPath)) {
      throw new Error("This phase already has an architecture session open. Continue it there.");
    }
    const slug = relative(initiativesDir(root), epicDir).split(sep)[0];
    const initiativeDir = join(initiativesDir(root), slug);
    // Start from current tracker status; a failed refresh (no credentials, offline) is not fatal.
    await refreshPlanFromJira(epicDir);
    syncPlanFromStories(epicDir);
    const meta = frontmatter(readFileSync(join(epicDir, PHASE_FILE), "utf8"));
    const phase = phaseLabel(meta.phase ?? "");
    const title = meta.title || epicPath.split("/").pop() || "";
    const tracker = initiativeTracker(initiativeDir);
    // Only an initiative that publishes to Jira needs a Jira server; nothing else needs MCP.
    const agent = await withMcpScope(root, tracker === "jira" ? "jira" : "none", () =>
      createAgentInFolder(paseo, root, {
        title: `${ARCHITECT_MARK} ${phase} architecture — ${title}`.slice(0, 60),
        // An initiative with `models: claude` plans on Claude's Plan model, never Cursor.
        config: claudeOnlyStepConfig("plan", root, slug) ?? agentConfig,
        prompt: architectPrompt({
          root,
          epicPath,
          initiativePath: relative(root, initiativeDir).split(sep).join("/"),
          initiative: initiativeTitle(initiativeDir),
          tracker,
          number: meta.phase ?? "",
          phase,
          title,
        }),
        labels: { kind: ARCHITECT_KIND, "harness-phase": epicPath },
      }),
    );
    return { ok: true, error: null, agentId: agent.id };
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : String(cause), agentId: null };
  }
}

// Plan an initiative, from the Control Room's empty-repo view: the initiative and its first phase's files, then that
// phase's architecture session (the same step a new phase starts). Refused for a repo the Control Room does not list.
export async function startInitiativeArchitect(
  paseo: PaseoApi,
  input: { repo: string; title: string; phase: string },
  listed: string[],
  agentConfig: (repo: string) => Promise<AgentCreateConfig>,
) {
  const root = resolve(input.repo);
  if (!listed.some((repo) => pathKey(repo) === pathKey(root))) return { ok: false, error: "That repo is not listed in the Control Room.", epic: null, agentId: null };
  const created = await createHarnessEpic({ repo: root, initiative: "", initiativeTitle: input.title, epicTitle: input.phase || input.title });
  if (!created.ok || !created.epic) return { ok: false, error: created.error, epic: null, agentId: null };
  const started = await startPhaseArchitect(paseo, { repo: root, epic: created.epic }, await agentConfig(root));
  return { ok: started.ok, error: started.error, epic: created.epic, agentId: started.agentId };
}
