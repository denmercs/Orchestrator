import { dirname } from "node:path";
import { pickProfile } from "../shared/agent-profiles";
import { checkGuardrail } from "../shared/guardrails";
import type { LoopHost } from "../shared/loop-host";
import { profilesFromConfigGet } from "./agent-runner";
import { guard, readGuardrails } from "./guardrails";
import { blockOnGuardrail, type StoryFile } from "./initiative-loop/common";
import type { LoopContext } from "./initiative-loop/context";
import { git, gitOrigin } from "./plugin-live";

// The call sites' helpers for the org policy. With no policy file each one allows at once: no git, no provider lookup.

// The home the policy is read from: the registry file is <home>/.orchestrator/initiative-loops.json.
export const guardHome = (ctx: LoopContext) => dirname(dirname(ctx.registryFile));

// True when there is a policy to enforce: rules, or a broken file (which fails closed).
export const hasRules = (home: string) => {
  const policy = readGuardrails(home);
  return policy.repos.length > 0 || policy.error !== undefined;
};

// True when the story may start on `provider` ("cursor/grok-4.7" counts as "cursor"). A block otherwise.
export async function guardProvider(ctx: LoopContext, story: StoryFile, provider: string | null): Promise<boolean> {
  const home = guardHome(ctx);
  if (!hasRules(home)) return true;
  return guard(story, { kind: "model", provider: provider?.split("/")[0] ?? "unknown" }, home);
}

// The model guard at a step start: the second Review's profile provider, else `stepProvider()` (the step's own).
export async function guardModel(
  ctx: LoopContext,
  host: LoopHost,
  story: StoryFile,
  stepProvider: () => Promise<string | null>,
  extra: { second?: { profile: string } } = {},
): Promise<boolean> {
  if (!hasRules(guardHome(ctx))) return true;
  let provider: string | null;
  try {
    provider = extra.second
      ? (pickProfile(profilesFromConfigGet(await host.readRunnerProfiles()), extra.second.profile)?.provider ?? null)
      : await stepProvider();
  } catch {
    provider = null;
  }
  return guardProvider(ctx, story, provider);
}

// The added (`+`) lines of the story's own changes since `base`, without the file headers.
export async function storyAddedLines(cwd: string, base: string): Promise<string[]> {
  const out = await git(cwd, ["diff", "-U0", `${base}...HEAD`]);
  const lines: string[] = [];
  let header = false;
  for (const line of out.split("\n")) {
    if (line.startsWith("diff --git")) header = true;
    else if (line.startsWith("@@")) header = false;
    else if (!header && line.startsWith("+")) lines.push(line.slice(1));
  }
  return lines;
}

export async function guardPush(ctx: LoopContext, story: StoryFile, cwd: string, base: string): Promise<boolean> {
  const home = guardHome(ctx);
  if (!hasRules(home)) return true;
  try {
    return await guard(story, { kind: "push", addedLines: await storyAddedLines(cwd, base) }, home);
  } catch (error) {
    blockOnGuardrail(story, "policy-unreadable", `push: the diff could not be read (${error instanceof Error ? error.message : String(error)})`);
    return false;
  }
}

export async function guardCommands(ctx: LoopContext, story: StoryFile, commands: string[]): Promise<boolean> {
  const home = guardHome(ctx);
  if (!hasRules(home)) return true;
  for (const command of commands) if (!(await guard(story, { kind: "command", command }, home))) return false;
  return true;
}

// A pure check, no block. `path` is a repo root or a story file inside one. The origin is resolved the way `guard` does.
export async function ntfyAllowed(path: string, home?: string): Promise<boolean> {
  const normal = path.replace(/\\/g, "/");
  const cut = normal.indexOf("/.harness/");
  const repo = cut === -1 ? path : path.slice(0, cut);
  const policy = readGuardrails(home);
  if (!policy.repos.length && policy.error === undefined) return true;
  return checkGuardrail(policy, { origin: await gitOrigin(repo), path: repo }, { kind: "outbound", target: "ntfy" }) === null;
}
