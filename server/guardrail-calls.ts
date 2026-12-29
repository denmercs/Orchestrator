import { existsSync } from "node:fs";
import { dirname } from "node:path";
import type { FactorySlice } from "../shared/factory";
import { pickProfile } from "../shared/agent-profiles";
import { checkGuardrail, type Violation } from "../shared/guardrails";
import type { LoopHost } from "../shared/loop-host";
import { profilesFromConfigGet } from "./agent-runner";
import { STORY_FILE, type AlertEvent } from "./alerts";
import { readGuardrails, refuse, repoRootOf, violationAt } from "./guardrails";
import type { StoryFile } from "./initiative-loop/common";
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

const providerName = (provider: string | null) => provider?.split("/")[0] ?? "unknown";

// The violation of starting on `provider` ("cursor/grok-4.7" counts as "cursor") in the repo `path` belongs to, or null.
export async function providerViolation(home: string, path: string, provider: string | null): Promise<Violation | null> {
  if (!hasRules(home)) return null;
  return violationAt(path, { kind: "model", provider: providerName(provider) }, home);
}

// The violation of pushing the changes in `cwd` since `base`; a diff that cannot be read counts as one.
export async function pushViolation(home: string, path: string, cwd: string, base: string): Promise<Violation | null> {
  if (!hasRules(home)) return null;
  try {
    return await violationAt(path, { kind: "push", addedLines: await storyAddedLines(cwd, base) }, home);
  } catch (error) {
    return { rule: "policy-unreadable", reason: `push: the diff could not be read (${error instanceof Error ? error.message : String(error)})` };
  }
}

// The first violation among `commands`, or null.
export async function commandViolation(home: string, path: string, commands: string[]): Promise<Violation | null> {
  if (!hasRules(home)) return null;
  for (const command of commands) {
    const found = await violationAt(path, { kind: "command", command }, home);
    if (found) return found;
  }
  return null;
}

// True when the story may start on `provider`. A block otherwise.
export async function guardProvider(home: string, story: StoryFile, provider: string | null): Promise<boolean> {
  const found = await providerViolation(home, story.path, provider);
  return !found || refuse(story, found);
}

// The model guard at a step start: the second Review's profile provider, else `stepProvider()` (the step's own).
export async function guardModel(
  home: string,
  host: LoopHost,
  story: StoryFile,
  stepProvider: () => Promise<string | null>,
  extra: { second?: { profile: string } } = {},
): Promise<boolean> {
  if (!hasRules(home)) return true;
  let provider: string | null;
  try {
    provider = extra.second
      ? (pickProfile(profilesFromConfigGet(await host.readRunnerProfiles()), extra.second.profile)?.provider ?? null)
      : await stepProvider();
  } catch {
    provider = null;
  }
  return guardProvider(home, story, provider);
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

export async function guardPush(home: string, story: StoryFile, cwd: string, base: string): Promise<boolean> {
  const found = await pushViolation(home, story.path, cwd, base);
  return !found || refuse(story, found);
}

export async function guardCommands(home: string, story: StoryFile, commands: string[]): Promise<boolean> {
  const found = await commandViolation(home, story.path, commands);
  return !found || refuse(story, found);
}

// A pure check, no block. `path` is a repo root or a story file inside one. The origin is resolved the way `guard` does.
export async function ntfyAllowed(path: string, home?: string): Promise<boolean> {
  const repo = repoRootOf(path);
  const policy = readGuardrails(home);
  if (!policy.repos.length && policy.error === undefined) return true;
  return checkGuardrail(policy, { origin: await gitOrigin(repo), path: repo }, { kind: "outbound", target: "ntfy" }) === null;
}

// A seat start the org policy refuses. `launcher` and the tick's seat loop turn it into a slice block, not a retry.
export class GuardrailRefusal extends Error {
  violation: Violation;
  constructor(violation: Violation) {
    super(`Guardrail ${violation.rule}: ${violation.reason}`);
    this.violation = violation;
  }
}

// The path a slice's policy is looked up by: its initiative story file when it names one (the repo the loop checks), else its worktree.
export const slicePolicyPath = (slice: FactorySlice): string => {
  const { story, worktree } = slice.state;
  return story && STORY_FILE.test(story) && existsSync(story) ? story : worktree;
};

// What Factory and the Story pipeline are given to enforce the policy: where it lives, and where an alert goes (`alerts.send`).
export type GuardrailPorts = { home: string; alert: (event: AlertEvent) => Promise<void> };
