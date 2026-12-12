import type { PluginServerContext } from "@getpaseo/plugin/server";
import { listAccessibleJiraBoards, loadJiraBoard, loadJiraPullRequests, moveIssueToColumn } from "../jira";
import { listParents, listSchedules } from "../orchestration";
import {
  getJiraBoard,
  listJiraBoards,
  listJiraPullRequests,
  listOrchestrationParents,
  listOrchestrationSchedules,
  moveJiraIssue,
} from "../../shared/orchestration";
import type { RpcDeps } from "./deps";

export function registerJira(server: PluginServerContext, deps: RpcDeps) {
  const { boardSettings } = deps;
  server.handle(listOrchestrationSchedules, listSchedules);
  server.handle(listOrchestrationParents, listParents);
  server.handle(listJiraBoards, async () => {
    const settings = await boardSettings.read();
    return listAccessibleJiraBoards(settings.status === "ready" ? settings.values.boardFilter : undefined);
  });
  server.handle(getJiraBoard, loadJiraBoard);
  server.handle(listJiraPullRequests, loadJiraPullRequests);
  server.handle(moveJiraIssue, moveIssueToColumn);
}
