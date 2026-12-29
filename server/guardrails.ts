import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { checkGuardrail, type GuardrailAction, type GuardrailPolicy, type RepoRule, type Violation } from "../shared/guardrails";
import { blockOnGuardrail, type StoryFile } from "./initiative-loop/common";
import { gitOrigin } from "./plugin-live";

// The one org policy file. It lives in the person's home, never in a repo and never synced.
export const guardrailsFile = (home = homedir()) => join(home, ".orchestrator", "guardrails.json");

const KEYS = new Set(["match", "providers", "phonePush", "deniedCommands", "secrets"]);
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

// Returns the first thing wrong with one entry, or null. An unknown key is wrong: a typo must not turn a rule off.
function entryError(entry: unknown): string | null {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return "an entry is not an object";
  const rule = entry as Record<string, unknown>;
  const unknown = Object.keys(rule).find((key) => !KEYS.has(key));
  if (unknown) return `unknown key "${unknown}"`;
  if (!isStrings(rule.match) || rule.match.length === 0) return "match must be a non-empty list of strings";
  if (rule.providers !== undefined && !isStrings(rule.providers)) return "providers must be a list of strings";
  if (rule.deniedCommands !== undefined && !isStrings(rule.deniedCommands)) return "deniedCommands must be a list of strings";
  if (rule.phonePush !== undefined && typeof rule.phonePush !== "boolean") return "phonePush must be true or false";
  const { secrets } = rule;
  if (secrets !== undefined && secrets !== "default" && secrets !== false) {
    if (!isStrings(secrets)) return 'secrets must be "default", false or a list of patterns';
    for (const source of secrets) {
      try {
        new RegExp(source);
      } catch {
        return `secrets pattern "${source}" is not a valid regex`;
      }
    }
  }
  return null;
}

// Reads the policy on every call, so an edit takes effect with no restart. A missing file means no rules; a file
// that cannot be read or does not fit the shape fails closed (`error` set).
export function readGuardrails(home?: string): GuardrailPolicy {
  let text: string;
  try {
    text = readFileSync(guardrailsFile(home), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { repos: [] };
    return { repos: [], error: "the file could not be read" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { repos: [], error: "the file is not valid JSON" };
  }
  const root = parsed as { repos?: unknown } | null;
  if (typeof root !== "object" || root === null || Array.isArray(root) || Object.keys(root).some((key) => key !== "repos") || !Array.isArray(root.repos)) {
    return { repos: [], error: 'the file must be an object with one "repos" list' };
  }
  for (const entry of root.repos) {
    const problem = entryError(entry);
    if (problem) return { repos: [], error: problem };
  }
  return { repos: root.repos as RepoRule[] };
}

function actionLabel(action: GuardrailAction): string {
  switch (action.kind) {
    case "model":
      return `model ${action.provider}`;
    case "push":
      return "push";
    case "command":
      return `command ${action.command}`;
    case "outbound":
      return `outbound ${action.target}`;
  }
}

// The repo root of a story file or state file: the path cut at its `/.harness/`. A repo root stays as it is.
export function repoRootOf(path: string): string {
  const cut = path.replace(/\\/g, "/").indexOf("/.harness/");
  return cut === -1 ? path : path.slice(0, cut);
}

// The violation of `action` in the repo `path` belongs to (a repo root, or a story or state file inside one), or null.
// It never throws: anything that goes wrong is a policy-unreadable violation, so the action is still refused.
export async function violationAt(path: string, action: GuardrailAction, home?: string): Promise<Violation | null> {
  try {
    const root = repoRootOf(path);
    const found = checkGuardrail(readGuardrails(home), { origin: await gitOrigin(root), path: root }, action);
    return found ? { rule: found.rule, reason: `${actionLabel(action)}: ${found.reason}` } : null;
  } catch (error) {
    return { rule: "policy-unreadable", reason: `${actionLabel(action)}: the guardrail check failed (${error instanceof Error ? error.message : String(error)})` };
  }
}

// True when the action may go ahead. On a violation the story is blocked with a guardrail alert and this returns
// false. It never throws: if even the block fails the answer is still false.
export async function guard(story: StoryFile, action: GuardrailAction, home?: string): Promise<boolean> {
  const violation = await violationAt(story.path, action, home);
  return !violation || refuse(story, violation);
}

// Blocks the story on a violation and returns false. If even the block fails the action is still refused.
export function refuse(story: StoryFile, violation: Violation): false {
  try {
    blockOnGuardrail(story, violation.rule, violation.reason);
  } catch {
    // Nothing more to do.
  }
  return false;
}
