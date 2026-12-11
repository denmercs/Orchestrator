import type { PluginServerContext } from "@getpaseo/plugin/server";
import { startStory } from "../pipeline-advance";
import { attachSkills } from "../skill-attach";
import { addSource, checkSource, loadCatalog, removeSourceCheckout } from "../skill-sources";
import { searchSkillsSh } from "../skills-sh";
import {
  addSkillSource,
  attachSkill,
  checkSkillSource,
  getSkillCatalog,
  removeSkillSource,
  searchSkillRegistry,
  startPipelineStory,
} from "../../shared/pipeline";
import type { RpcDeps } from "./deps";

export function registerSkills(server: PluginServerContext, deps: RpcDeps) {
  const { readPipelineValues, readPipeline, readAgentConfig } = deps;
  server.handle(getSkillCatalog, async () => loadCatalog((await readPipelineValues())?.sources ?? []));
  server.handle(addSkillSource, ({ location }) => addSource(location));
  server.handle(checkSkillSource, async ({ id }) => {
    const source = (await readPipelineValues())?.sources.find((s) => s.id === id);
    if (!source) {
      return { ok: false, error: "That source is not connected.", head: null, commits: [], changedSkills: [] };
    }
    return checkSource(source);
  });
  server.handle(removeSkillSource, ({ id }) => removeSourceCheckout(id));
  server.handle(searchSkillRegistry, async ({ query }) =>
    searchSkillsSh(query, { fetch, sources: (await readPipelineValues())?.sources ?? [] }),
  );
  server.handle(attachSkill, async ({ query }) => attachSkills(query, (await readPipelineValues())?.sources ?? []));
  server.handle(startPipelineStory, async (input, { paseo }) => {
    const config = await readPipeline();
    if (!config) {
      throw new Error("The Story pipeline is off. Turn it on in Skills first.");
    }
    return startStory(paseo, config, input, await readAgentConfig(paseo));
  });
}
