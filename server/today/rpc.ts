import type { PluginServerContext } from "@getpaseo/plugin/server";
import { listMergedPrs } from "../github-prs";
import { listMyWorkStories } from "../jira";
import { detectObsidian, listTemplates } from "../obsidian";
import {
  detectOrchestrationObsidian,
  getDailyVerse,
  getProdPulse,
  getProdPulseAutomation,
  listOrchestrationFolders,
  listOrchestrationMergedPrs,
  listOrchestrationStandupTodos,
  listOrchestrationStandupWork,
  listOrchestrationTemplates,
  saveOrchestrationStandupTodos,
  upsertOrchestrationStandupNote,
} from "../../shared/orchestration";
import type { RpcDeps } from "../rpc/deps";
import { loadDailyVerse } from "./bible-verse";
import { loadProdPulse } from "./prod-pulse";
import { applyProdPulseAutomation, loadProdPulseAutomation } from "./prod-pulse-schedule";
import { listFolders, listStandupTodos, saveStandupTodos, upsertStandupNote } from "./standup";

// The Today drawer's RPCs. Returns the pulse settings unsubscribe for the plugin's final cleanup.
export function registerToday(server: PluginServerContext, deps: RpcDeps): () => void {
  const { loop, pulseSettings } = deps;
  server.handle(getDailyVerse, () => loadDailyVerse());
  server.handle(getProdPulse, () => loadProdPulse());
  server.handle(getProdPulseAutomation, () => loadProdPulseAutomation());
  // Off by default: schedules spend Claude credits, so they only appear once the drawer's
  // Automation switch is turned on. Off pauses them; nothing is ever deleted.
  let lastAutoSchedule: boolean | null = null;
  const syncPulseSettings = async (state: Awaited<ReturnType<typeof pulseSettings.read>>) => {
    if (state.status !== "ready" || state.values.autoSchedule === lastAutoSchedule) {
      return;
    }
    const first = lastAutoSchedule === null;
    lastAutoSchedule = state.values.autoSchedule;
    // At startup an off setting does nothing, so schedules made outside the plugin are left alone.
    if (first && !lastAutoSchedule) {
      return;
    }
    await applyProdPulseAutomation(lastAutoSchedule).catch(() => undefined);
  };
  const offPulseSettings = pulseSettings.subscribe(syncPulseSettings);
  void pulseSettings.read().then(syncPulseSettings, () => undefined);
  server.handle(listOrchestrationFolders, listFolders);
  server.handle(upsertOrchestrationStandupNote, upsertStandupNote);
  server.handle(listOrchestrationStandupTodos, listStandupTodos);
  server.handle(saveOrchestrationStandupTodos, saveStandupTodos);
  server.handle(listOrchestrationStandupWork, () => listMyWorkStories());
  server.handle(detectOrchestrationObsidian, detectObsidian);
  server.handle(listOrchestrationTemplates, listTemplates);
  server.handle(listOrchestrationMergedPrs, (_input, { paseo }) => {
    loop.rememberPaseo(paseo);
    return listMergedPrs();
  });
  return offPulseSettings;
}
