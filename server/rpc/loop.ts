import { homedir } from "node:os";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import type { RpcInput } from "@getpaseo/plugin";
import { registerMcpScope } from "../mcp-scope";
import { readIssueStatuses } from "../jira";
import { deleteInitiative, loadHarnessBoards } from "../harness-board";
import { startPhaseArchitect } from "../harness-architect";
import { openPhasePlan, refreshPhasePlan } from "../phase-plan";
import { createHarnessEpic, listHarness } from "../harness-layout";
import { openDebrief, startDebrief } from "../debrief";
import { paseoLoopHost } from "../loop-host-paseo";
import { startLocalTicket, startTicket } from "../ticket-start";
import { type Filed, fileInitiative, fileSlice } from "../factory/file";
import { promoteSessionToStory } from "../../shared/promote";
import { getBranchInitials } from "../../shared/naming";
import { copyLoopTree, exportLoopTree, getLoopTree, importLoopTree, resetLoopTree, saveLoopTree } from "../../shared/loop-tree";
import { fileInitiativeRpc, fileSliceRpc } from "../../shared/factory-file";
import { startInitiativeLoop, stopInitiativeLoop } from "../../shared/initiative-loop";
import {
  createHarnessEpicRpc,
  debriefOpenRpc,
  debriefStartRpc,
  startTicketRpc,
  deleteEpicInitiative,
  getEpicBoards,
  listHarnessInitiatives,
  planHarnessPhaseRpc,
  openPhasePlanRpc,
  refreshPhasePlanRpc,
  registerMcpScopeRpc,
} from "../../shared/orchestration";
import type { RpcDeps } from "./deps";

// The initiative loop's RPCs: branch initials, epic boards, phases, loop trees, start/stop, filing, phase plans, MCP scope.
// Returns what the orbit and start-file timers in `server/plugin/timers.ts` call.
export function registerLoop(server: PluginServerContext, deps: RpcDeps) {
  const {
    connection,
    initiativeLoop,
    readHarness,
    readInitials,
    readLoopStepAgentConfig,
    loopTrees,
  } = deps;
  server.handle(getBranchInitials, async () => ({ initials: await readInitials() }));
  server.handle(getEpicBoards, async ({ repos }, { paseo }) => {
    // The board polls every few seconds, so this keeps the loop's Paseo handle fresh for its timer.
    connection.rememberPaseo(paseo);
    return loadHarnessBoards(repos, await readHarness());
  });
  server.handle(deleteEpicInitiative, deleteInitiative);
  // An on-demand Debrief: starts its agent and returns; the page is rendered when the agent's turn ends (plugin/events.ts).
  server.handle(debriefStartRpc, async (input, { paseo }) => {
    const host = paseoLoopHost(paseo);
    connection.rememberPaseo(paseo);
    return startDebrief(input, {
      host,
      home: homedir(),
      readFactoryRoot: async () => (await readHarness()).repo || null,
      readConfig: (worktree, repoRoot) => initiativeLoop.reviewConfig(host, worktree, repoRoot),
    });
  });
  server.handle(debriefOpenRpc, async (input) =>
    openDebrief(input, { home: homedir(), readFactoryRoot: async () => (await readHarness()).repo || null }),
  );
  server.handle(listHarnessInitiatives, ({ repos }) => listHarness(repos));
  // New phase, from the Initiatives tab or `/orbit plan`: the phase's files, then its architecture session.
  const createPhase = async (input: RpcInput<typeof createHarnessEpicRpc>, paseo: PluginHandlerContext["paseo"]) => {
    const created = await createHarnessEpic(input);
    if (!created.ok || !created.epic) return { ...created, agentId: null, warning: null };
    const started = await startPhaseArchitect(
      paseo,
      { repo: input.repo, epic: created.epic },
      await readLoopStepAgentConfig(paseo, input.repo, "plan"),
    );
    return { ...created, agentId: started.agentId, warning: started.error };
  };
  server.handle(createHarnessEpicRpc, (input, { paseo }) => createPhase(input, paseo));
  server.handle(planHarnessPhaseRpc, async (input, { paseo }) =>
    startPhaseArchitect(paseo, input, await readLoopStepAgentConfig(paseo, input.repo, "plan")),
  );
  server.handle(getLoopTree, ({ repo }) => loopTrees.get(repo));
  server.handle(saveLoopTree, ({ repo, tree }) => loopTrees.save(repo, tree));
  server.handle(resetLoopTree, ({ repo }) => loopTrees.reset(repo));
  server.handle(exportLoopTree, ({ repo }) => loopTrees.exportTree(repo));
  server.handle(importLoopTree, ({ repo, text }) => loopTrees.importTree(repo, text));
  server.handle(copyLoopTree, ({ from, to }) => loopTrees.copyTree(from, to));
  // `orbit start` starts the loop here. The Initiatives tab's Start buttons and the loop start file file slices for
  // the factory manager instead (`fileInitiativeRpc`, `fileForManager`).
  const startLoop = (input: RpcInput<typeof startInitiativeLoop>, paseo: PluginHandlerContext["paseo"]) =>
    initiativeLoop.start(paseoLoopHost(paseo), input);
  server.handle(startInitiativeLoop, (input, { paseo }) => startLoop(input, paseo));
  server.handle(stopInitiativeLoop, (input) => initiativeLoop.stop(input));
  // Ticket start and promote file slices into the harness repo's factory; the manager decides when they run.
  const fileForManager = (paseo: PluginHandlerContext["paseo"]) => async (input: { repo: string; initiative: string }) => {
    const { repo } = await readHarness();
    if (!repo) throw new Error("Pick a harness repo in settings first.");
    const { ids, warning } = await fileInitiative(repo, input, { paseo });
    if (warning) console.warn("orchestrator: filed slices but the manager wasn't told:", warning);
    return ids;
  };
  // The Initiatives tab's Start buttons and the Start input's typed text. Files that land stay `ok` when only the
  // steer fails: the slice waits in the inbox for the manager's next read.
  const filing = async (file: (root: string) => Promise<Filed>) => {
    const { repo } = await readHarness();
    if (!repo) return { ok: false, error: "Pick a harness repo in settings first.", slices: [], warning: null };
    try {
      const { ids, warning } = await file(repo);
      return { ok: true, error: null, slices: ids, warning };
    } catch (cause) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause), slices: [], warning: null };
    }
  };
  server.handle(fileInitiativeRpc, (input, { paseo }) =>
    filing((root) => fileInitiative(root, input, { paseo })),
  );
  server.handle(fileSliceRpc, (input, { paseo }) =>
    filing((root) => fileSlice(root, { title: input.title }, { paseo })),
  );
  server.handle(startTicketRpc, (input, { paseo }) =>
    startTicket(input, {
      readIssue: async (key) => (await readIssueStatuses([key])).get(key),
      file: fileForManager(paseo),
    }),
  );
  server.handle(promoteSessionToStory, async (input, { paseo }) => {
    const fail = (error: string) => ({ ok: false, error, ticketKey: null, agentId: null });
    try {
      const workspace = paseo.workspaces.ref(input.workspaceId);
      const repo = workspace.directory ?? (await workspace.refresh())?.workspaceDirectory ?? null;
      if (!repo) return fail("That workspace has no directory on disk.");
      const result = await startLocalTicket(
        { repo, title: input.title, kind: input.kind },
        { file: fileForManager(paseo) },
      );
      return { ok: result.ok, error: result.error, ticketKey: result.key, agentId: result.agentId };
    } catch (cause) {
      return fail(cause instanceof Error ? cause.message : String(cause));
    }
  });
  server.handle(openPhasePlanRpc, openPhasePlan);
  server.handle(refreshPhasePlanRpc, refreshPhasePlan);
  server.handle(registerMcpScopeRpc, (input) => {
    registerMcpScope(input);
    return { ok: true as const };
  });
  return { createPhase, startLoop, fileForManager };
}
