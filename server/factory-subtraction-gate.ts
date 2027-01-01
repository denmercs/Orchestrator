import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FactorySlice } from "../shared/factory";
import { parseRepoPipeline, REPO_PIPELINE_FILE } from "../shared/repo-pipeline";
import { factoryDir, readFactory, sliceDir, writeSliceState } from "./factory-layout";
import { frontmatter, textAfterFrontmatter, writeFrontmatter } from "./harness-layout";
import type { StoryFile } from "./initiative-loop/common";
import { recordNetLines } from "./net-lines";
import { SUBTRACT_BODY } from "./subtraction-gate";

// At a factory merge: writes the slice's net source lines as `net_lines` on its state.md (counted by the loop's own
// `recordNetLines`) and, when it has a linked story, mirrors them there with `net_from: factory`.
export function recordSliceNetLines(root: string, slice: FactorySlice, mergeCommit?: string): void {
  const path = join(sliceDir(root, slice.mission, slice.id), "state.md");
  const storyPath = slice.state.story;
  const text = readFileSync(path, "utf8");
  const base = (storyPath && existsSync(storyPath) && frontmatter(readFileSync(storyPath, "utf8")).base) || "origin/main";
  const view = { path, id: slice.id, meta: { worktree: slice.state.worktree, base }, body: textAfterFrontmatter(text) } as unknown as StoryFile;
  recordNetLines(view, mergeCommit);
  const net = frontmatter(readFileSync(path, "utf8")).net_lines;
  if (net === undefined || !storyPath || !existsSync(storyPath)) return;
  writeFrontmatter(storyPath, { net_lines: Number(net), net_from: "factory" });
}

const stateOf = (root: string, slice: FactorySlice) => frontmatter(readFileSync(join(sliceDir(root, slice.mission, slice.id), "state.md"), "utf8"));
const isSubtract = (root: string, slice: FactorySlice) => stateOf(root, slice).shape === "subtract";

// The mission's net source lines since its last merged subtraction slice: the sum of `net_lines` over its merged slices
// whose `merged` time is after that slice's (all of them when none has merged). `merged` times are ISO strings.
export function missionNetLines(root: string, missionId: string): number {
  const mission = readFactory(root).missions.find((m) => m.id === missionId);
  if (!mission) return 0;
  const merged = mission.slices.filter((slice) => slice.state.merged);
  const since = merged.filter((slice) => isSubtract(root, slice)).reduce((latest, slice) => (slice.state.merged > latest ? slice.state.merged : latest), "");
  return merged.filter((slice) => slice.state.merged > since).reduce((sum, slice) => sum + (Number(stateOf(root, slice).net_lines) || 0), 0);
}

// The repo's `subtractLine` from `.orchestrator/pipeline.json`; 0 (gate off) when it sets none or the file is missing.
export function factorySubtractLine(repo: string): number {
  const file = join(repo, REPO_PIPELINE_FILE);
  if (!existsSync(file)) return 0;
  return parseRepoPipeline(readFileSync(file, "utf8")).override?.subtractLine ?? 0;
}

// Runs at a factory merge. `off`: `line` is 0 or the mission's mission.md says `subtraction_gate: off`. `clear`: the
// mission is under `line`. `waiting`: its subtraction slice is still open. `filed`: over the line, so one `kind: ship`,
// `run: on`, `shape: subtract` slice was filed (id `subtract`, then `subtract-2`, ...).
export function gateFactorySubtraction(root: string, missionId: string, line: number): "off" | "clear" | "filed" | "waiting" {
  const missionFile = join(factoryDir(root), "missions", missionId, "mission.md");
  const disabled = existsSync(missionFile) && frontmatter(readFileSync(missionFile, "utf8")).subtraction_gate === "off";
  if (line <= 0 || disabled) return "off";
  const mission = readFactory(root).missions.find((m) => m.id === missionId);
  if (!mission) return "clear";
  if (mission.slices.some((slice) => isSubtract(root, slice) && !slice.state.merged)) return "waiting";
  if (missionNetLines(root, missionId) <= line) return "clear";
  let id = "subtract";
  for (let n = 2; existsSync(sliceDir(root, missionId, id)); n++) id = `subtract-${n}`;
  mkdirSync(sliceDir(root, missionId, id), { recursive: true });
  writeFileSync(join(sliceDir(root, missionId, id), "spec.md"), `${SUBTRACT_BODY}\n`, "utf8");
  writeSliceState(root, missionId, id, { kind: "ship", run: true });
  writeFrontmatter(join(sliceDir(root, missionId, id), "state.md"), { shape: "subtract", discovered_from: "subtraction-gate" });
  return "filed";
}
