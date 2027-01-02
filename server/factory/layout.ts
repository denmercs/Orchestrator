import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Factory, type FactoryMission, type FactorySlice, type SliceState, parseManager, parseSeat, parseSliceState, runnableSlices } from "../../shared/factory";
import { dirsIn, frontmatter, textAfterFrontmatter, writeFrontmatter } from "../harness-layout";

export const factoryDir = (root: string) => join(root, ".harness", "factory");
export const sliceDir = (root: string, mission: string, slice: string) =>
  join(factoryDir(root), "missions", mission, "slices", slice);

const readText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
const body = (text: string) => textAfterFrontmatter(text).trim();

export function readSlice(root: string, mission: string, id: string): FactorySlice {
  const dir = sliceDir(root, mission, id);
  return {
    id,
    mission,
    state: parseSliceState(frontmatter(readText(join(dir, "state.md")))),
    spec: body(readText(join(dir, "spec.md"))),
    design: body(readText(join(dir, "design.md"))),
    proof: body(readText(join(dir, "proof.md"))),
  };
}

function readMission(root: string, id: string): FactoryMission {
  const dir = join(factoryDir(root), "missions", id);
  const text = readText(join(dir, "mission.md"));
  const fields = frontmatter(text);
  return {
    id,
    manager: fields.manager ?? "",
    model: fields.model ?? "",
    repo: fields.repo ?? "",
    ...(fields.subtraction_gate === "off" ? { subtractionOff: true } : {}),
    outcome: body(text),
    slices: dirsIn(join(dir, "slices")).map((slice) => readSlice(root, id, slice)),
  };
}

export function readFactory(root: string): Factory {
  const home = factoryDir(root);
  const seatsDir = join(home, "seats");
  const seats = existsSync(seatsDir)
    ? readdirSync(seatsDir)
        .filter((name) => name.endsWith(".md"))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
        .map((name) => {
          const text = readText(join(seatsDir, name));
          return parseSeat(name.slice(0, -3), frontmatter(text), body(text));
        })
    : [];
  return {
    project: body(readText(join(home, "project.md"))),
    manager: parseManager(frontmatter(readText(join(home, "manager.md")))),
    culture: body(readText(join(home, "culture.md"))),
    seats,
    missions: dirsIn(join(home, "missions")).map((id) => readMission(root, id)),
  };
}

// Every slice that should run now (empty: no factory, or nothing runnable).
export const factoryTick = (root: string): FactorySlice[] => runnableSlices(readFactory(root));

// A story file's identity for the one-owner rule: resolved against `base`, then through symlinks when the file exists.
export function storyKey(file: string, base = "") {
  const path = resolve(base, file);
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

// The story files the factory's slices name (real paths, relative ones taken from the factory root), so the initiative loop can leave them to the tick.
export const namedStories = (factoryRoot: string): Set<string> => sliceStories(readFactory(factoryRoot), factoryRoot).named;

// The story files a factory's slices name, split by who runs them: `named` for the factory's own, `external` for an outside pipeline's.
export function sliceStories(factory: Factory, factoryRoot: string) {
  const named = new Set<string>();
  const external = new Set<string>();
  for (const slice of factory.missions.flatMap((mission) => mission.slices)) {
    if (slice.state.story) (slice.state.external ? external : named).add(storyKey(slice.state.story, factoryRoot));
  }
  return { named, external };
}

type SliceStatePatch = { [K in keyof SliceState]?: SliceState[K] | null };

// Sets (or, with null, removes) machine fields in a slice's state.md; every other line stays as it was.
export function writeSliceState(root: string, mission: string, slice: string, patch: SliceStatePatch) {
  const file = join(sliceDir(root, mission, slice), "state.md");
  const prior = parseSliceState(frontmatter(readText(file)));
  const fields: Record<string, string | number | null> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    fields[key] = value === null ? null : Array.isArray(value) ? value.join(", ") : typeof value === "boolean" ? (value ? "on" : "off") : value;
  }
  if ("phase" in patch && patch.phase !== undefined && patch.phase !== prior.phase) {
    fields.phase_since = new Date().toISOString();
    fields.idle_since = null;
    fields.stall = null;
  }
  writeFrontmatter(file, fields);
}
