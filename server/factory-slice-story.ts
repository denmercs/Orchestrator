import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { factoryDir, readFactory } from "./factory-layout";
import { factoryRepos } from "./factory-repos";
import { buildContext } from "./factory-tick";
import { frontmatter, textAfterFrontmatter } from "./harness-layout";

// The repo root that holds a mission: the harness repo's, or one listed in its `repos.json`; null when there is no factory.
export async function missionRoot(readFactoryRoot: () => Promise<string | null>, mission: string) {
  const harness = await readFactoryRoot();
  return harness ? (factoryRepos(harness).find((item) => existsSync(join(factoryDir(item), "missions", mission))) ?? harness) : null;
}

// The story a factory slice agent's labels point at, found through the slice's state.md and the factory root that holds
// its mission (the harness repo's, or one listed in its `repos.json`); null when there is no factory, or the slice or its
// story is gone. No initiative is involved, and no Paseo.
export async function sliceStory(readFactoryRoot: () => Promise<string | null>, labels: Record<string, string>) {
  const [slice, mission] = [labels["factory-slice"], labels["factory-mission"]];
  if (labels.kind !== "factory-seat" || !slice || !mission) return null;
  const root = await missionRoot(readFactoryRoot, mission);
  const state = root ? readFactory(root).missions.find((item) => item.id === mission)?.slices.find((item) => item.id === slice) : null;
  if (!root || !state?.state.story) return null;
  const path = resolve(root, state.state.story);
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf8");
  const meta = frontmatter(text);
  const story = { path, id: meta.id || slice, meta, body: textAfterFrontmatter(text) };
  return { root, mission, slice: state, story, ctx: buildContext(state) };
}
