import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { FactorySlice } from "../shared/factory";
import { factoryDir, sliceDir, writeSliceState } from "./factory-layout";
import { sliceRepoRoot } from "./factory-manager";
import { resolveSliceRepo } from "./factory-repo";
import { toHuman } from "./factory-report";
import { frontmatter, writeFrontmatter } from "./harness-layout";

type QuickpressTickPorts = {
  steer?: (line: string, mission?: string) => Promise<unknown>;
  report?: (line: string, mission?: string) => Promise<unknown>;
  agents: {
    ref(id: string): {
      refresh(): Promise<{ agent: { status?: string } } | null>;
    };
  };
};

type QuickpressTickResult = { kind: "waiting"; slice: string; why: string };
import { REPO_PIPELINE_FILE, parseRepoPipeline } from "../shared/repo-pipeline";

export const QUICKPRESS_REA_MISSION = "quickpress-rea";
const DEFAULT_QA_FAIL_CAP = 3;

const readText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");

export function quickpressReaMissionQaFailCap(root: string): number {
  const file = join(factoryDir(root), "missions", QUICKPRESS_REA_MISSION, "mission.md");
  const fields = frontmatter(readText(file));
  const fromMission = Number(fields.qa_fail_cap);
  if (Number.isInteger(fromMission) && fromMission >= 1) return fromMission;
  return DEFAULT_QA_FAIL_CAP;
}

function repoFactoryQaFailCap(worktree: string): number | null {
  const file = join(worktree, REPO_PIPELINE_FILE);
  if (!existsSync(file)) return null;
  const { override } = parseRepoPipeline(readText(file));
  const cap = override?.factoryQaFailCap;
  return typeof cap === "number" && cap >= 1 ? cap : null;
}

export function resolveQuickpressQaFailCap(root: string, slice: FactorySlice): number {
  const repo = resolveSliceRepo(root, slice);
  const worktree = slice.state.worktree;
  if (repo.ok && worktree) {
    const fromRepo = repoFactoryQaFailCap(sliceRepoRoot(worktree, factoryDir(root)));
    if (fromRepo) return fromRepo;
  }
  return quickpressReaMissionQaFailCap(root);
}

function sliceFields(root: string, slice: FactorySlice): Record<string, string> {
  return frontmatter(readText(join(sliceDir(root, slice.mission, slice.id), "state.md")));
}

function authoritativeAgentIds(fields: Record<string, string>): string[] {
  return Object.entries(fields)
    .filter(([key, value]) => key.startsWith("qa_agent_authoritative") && value.trim())
    .map(([, value]) => value.trim());
}

async function authoritativeQaLive(slice: FactorySlice, ports: QuickpressTickPorts, fields: Record<string, string>): Promise<boolean> {
  for (const id of authoritativeAgentIds(fields)) {
    const session = (await ports.agents.ref(id).refresh())?.agent;
    if (session?.status === "running" || session?.status === "initializing") return true;
  }
  return false;
}

function headOf(fields: Record<string, string>, slice: FactorySlice): string {
  return (fields.head || fields.commit || slice.state.head || "").trim();
}

function qaFailuresBlocked(fields: Record<string, string>, cap: number): boolean {
  if (fields.qa_cap_hold === "on") return true;
  const streak = Number(fields.qa_fail_streak) || 0;
  return streak >= cap;
}

// After a factory Test seat turn ends, count failures on the same HEAD (slice `verdict`, not only worktree markers).
export async function quickpressOnQaTurnEnded(root: string, slice: FactorySlice, ports: QuickpressTickPorts): Promise<void> {
  if (slice.mission !== QUICKPRESS_REA_MISSION || slice.state.phase !== "test") return;
  const fields = sliceFields(root, slice);
  const verdict = (fields.verdict || "").trim();
  if (verdict !== "test-failed" && verdict !== "test-done") return;
  const head = headOf(fields, slice);
  const cap = resolveQuickpressQaFailCap(root, slice);
  const stateFile = join(sliceDir(root, slice.mission, slice.id), "state.md");
  if (verdict === "test-done") {
    writeFrontmatter(stateFile, { qa_fail_streak: "0", qa_fail_head: head, qa_cap_hold: null, qa_resume: null });
    return;
  }
  const priorHead = (fields.qa_fail_head || "").trim();
  const prior = Number(fields.qa_fail_streak) || 0;
  const streak = head && head === priorHead ? prior + 1 : 1;
  const patch: Record<string, string | number | null> = { qa_fail_streak: String(streak), qa_fail_head: head };
  if (streak >= cap) {
    patch.qa_cap_hold = "on";
    patch.qa_resume = null;
    writeSliceState(root, slice.mission, slice.id, { run: false });
    await toHuman(ports)?.(
      `QuickPress slice ${slice.id} hit QA fail cap (${streak}/${cap}) on HEAD ${head || "(unknown)"}. \`run: off\` until a new HEAD or \`qa_resume: on\` + \`run: on\` in slice state.`,
      slice.mission,
    );
  }
  writeFrontmatter(stateFile, patch);
}

// Block tick-spawned Test seats when authoritative QA is live, the cap fired, or run is off.
export async function quickpressQaSpawnGate(
  root: string,
  slice: FactorySlice,
  seat: string,
  ports: QuickpressTickPorts,
): Promise<QuickpressTickResult | null> {
  if (slice.mission !== QUICKPRESS_REA_MISSION || seat !== "qa" || slice.state.phase !== "test") return null;
  if (!slice.state.run) return { kind: "waiting", slice: slice.id, why: "run is off (QA cap or manager)" };
  const fields = sliceFields(root, slice);
  const stateFile = join(sliceDir(root, slice.mission, slice.id), "state.md");
  if (fields.qa_resume === "on") {
    writeFrontmatter(stateFile, { qa_resume: null, qa_cap_hold: null, qa_fail_streak: "0" });
  } else if (fields.qa_cap_hold === "on") {
    return { kind: "waiting", slice: slice.id, why: "QA fail cap — set qa_resume: on and run: on, or push a new HEAD via fix round" };
  }
  const cap = resolveQuickpressQaFailCap(root, slice);
  if (qaFailuresBlocked(fields, cap)) {
    if (slice.state.run) {
      writeSliceState(root, slice.mission, slice.id, { run: false });
      writeFrontmatter(stateFile, { qa_cap_hold: "on" });
    }
    return { kind: "waiting", slice: slice.id, why: `QA fail cap (${cap} consecutive failures on the same HEAD)` };
  }
  if (await authoritativeQaLive(slice, ports, fields)) {
    return { kind: "waiting", slice: slice.id, why: "authoritative QA seat is still running (no parallel tick Test)" };
  }
  for (const id of authoritativeAgentIds(fields)) {
    const session = (await ports.agents.ref(id).refresh())?.agent;
    if (session?.status === "running" || session?.status === "initializing") {
      return { kind: "waiting", slice: slice.id, why: "authoritative QA seat is still running (no parallel tick Test)" };
    }
  }
  return null;
}