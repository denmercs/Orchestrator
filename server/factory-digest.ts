import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Factory, type FactorySlice, heldBy, mergeWatch, runnableSlices } from "../shared/factory";
import { factoryDir, readFactory } from "./factory-layout";
import { managerModelsFor, missingManagerModel } from "./factory-manager";

const line = (slice: FactorySlice, why = "") => `- ${slice.mission}/${slice.id}: phase ${slice.state.phase}${why ? `, ${why}` : ""}`;
const section = (title: string, lines: string[]) => [`## ${title}`, ...(lines.length ? lines : ["(none)"]), ""];
// A closed, archived or done slice is finished: it neither runs nor waits on anyone, whatever leftover `ready` or `steered`
// its state.md still shows. A done slice whose PR still waits on a merge is the one exception.
const finished = (slice: FactorySlice, waiting: Set<FactorySlice>) =>
  slice.state.close || slice.state.archived || (slice.state.phase === "done" && !waiting.has(slice));

// The factory in a few lines for someone who only wants to know what runs, what is stuck and what waits on them: the project
// intent, then Running, Blocked and Needs you. It uses no model, no Paseo and no clock, so the same files give the same bytes.
// `alerts` are extra Needs you lines that aren't about one slice (a manager with no model).
export function renderDigest(factory: Factory, alerts: string[] = []): string {
  const waiting = new Set(mergeWatch(factory));
  const slices = factory.missions.flatMap((mission) => mission.slices.map((slice) => ({ slice, mission }))).filter(({ slice }) => !slice.state.external && !finished(slice, waiting));
  const external = factory.missions.flatMap((mission) => mission.slices.filter((slice) => slice.state.external).map((slice) => `- ${mission.id}/${slice.id}: external`));
  const blocked: string[] = [];
  const blockedSlices = new Set<FactorySlice>();
  for (const { slice, mission } of slices) {
    const cause =
      slice.state.ready === "blocked"
        ? "blocked"
        : slice.state.setup_hold
          ? `waiting on its setup: ${slice.state.setup_hold}`
          : heldBy(slice, mission);
    if (!cause) continue;
    blocked.push(line(slice, cause));
    blockedSlices.add(slice);
  }
  const needsWhy = (slice: FactorySlice) => {
    // A stuck slice waits on the supervisor or you (`resolve` in its state.md), whatever else it shows.
    if (slice.state.hold === "stuck") return `stuck${slice.state.stuck_reason ? ` (${slice.state.stuck_reason})` : ""}: see stuck.md`;
    if (slice.state.ready === "review") return "review is clean";
    if (waiting.has(slice)) return `PR ${slice.state.pr} waits on your merge`;
    // `steered: plan` is not cleared on approve, so an approved plan (`plan_approved` or `approve: plan`) no longer waits on you.
    const planApproved = slice.state.plan_approved === "on" || slice.state.approve === "plan";
    if (!planApproved && (slice.state.steered === "plan" || slice.state.steered.startsWith("plan@"))) return "plan awaits your approval";
    if (slice.state.prompt) return `${slice.state.prompt_steered === "stalled" ? "stalled on" : "waits on"} a permission prompt since ${slice.state.prompt_since}: ${slice.state.prompt_what}`;
    if (slice.state.stall) return slice.state.stall;
    return "";
  };
  const live = new Set(slices.map(({ slice }) => slice));
  const running = runnableSlices(factory)
    .filter((slice) => live.has(slice) && !blockedSlices.has(slice) && !needsWhy(slice))
    .map((slice) => line(slice));
  const needs = [...alerts, ...slices.flatMap(({ slice }) => (needsWhy(slice) ? [line(slice, needsWhy(slice))] : []))];
  return [`Project: ${factory.project}`, "", ...section("Running", running), ...section("Blocked", blocked), ...section("Needs you", needs), ...(external.length ? section("External", external) : [])].join("\n");
}

// Writes `.harness/factory/digest.md` from the factory's files, only when the content changed. A repo with no factory gets no file.
export function writeDigest(root: string): void {
  const factory = readFactory(root);
  if (!factory.project && factory.missions.length === 0) return;
  const file = join(factoryDir(root), "digest.md");
  const text = renderDigest(factory, managerAlerts(root, factory));
  if (existsSync(file) && readFileSync(file, "utf8") === text) return;
  writeFileSync(file, text);
}

// One Needs you line per manager that couldn't be created for want of a model, for missions with a slice still open:
// a mission with its own `manager:` gets its own line, the missions sharing manager.md's one line between them.
export function managerAlerts(root: string, factory: Factory = readFactory(root)): string[] {
  const waiting = new Set(mergeWatch(factory));
  const open = factory.missions.filter((mission) => mission.slices.some((slice) => !slice.state.external && !finished(slice, waiting)));
  const missing = open.filter((mission) => !managerModelsFor(root, mission.id, factory).length);
  const own = missing.filter((mission) => mission.manager.trim());
  const shared = missing.length > own.length ? [`- manager.md: ${missingManagerModel()}`] : [];
  return [...shared, ...own.map((mission) => `- ${mission.id}: ${missingManagerModel(mission.id)}`)];
}
