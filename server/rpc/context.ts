import type { PluginServerContext } from "@getpaseo/plugin/server";
import { readTelemetry, summariseTelemetry } from "../context-telemetry";
import { readPlanUsage } from "../plan-usage";
import { loadStoryContext } from "../story-context";
import { contextSessionsRpc, contextSummaryRpc, storyContextRpc } from "../../shared/context";
import { planUsageRpc } from "../../shared/plan-usage";
import type { RpcDeps } from "./deps";

export function registerContext(server: PluginServerContext, deps: RpcDeps) {
  const { connection, contextWatch, readPolicy } = deps;
  server.handle(contextSessionsRpc, ({ agentIds }, { paseo }) => {
    connection.rememberPaseo(paseo);
    return contextWatch.sessions(agentIds);
  });
  server.handle(contextSummaryRpc, ({ since, today }) => summariseTelemetry(since, undefined, today));
  server.handle(planUsageRpc, (_input, { paseo }) => readPlanUsage(paseo));
  server.handle(storyContextRpc, (input, { paseo }) => {
    connection.rememberPaseo(paseo);
    return loadStoryContext(input, {
      live: (agentId) => contextWatch.live(agentId),
      rows: () => readTelemetry(),
      policy: readPolicy,
    });
  });
}
