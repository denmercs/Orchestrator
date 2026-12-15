import { globMatch } from "./runtime-evidence";

// One org rule entry. Every field but `match` is optional: absent means that action is unrestricted.
export type RepoRule = {
  match: string[];
  providers?: string[];
  phonePush?: boolean;
  deniedCommands?: string[];
  secrets?: "default" | false | string[];
};
// `error` marks a policy file that could not be read or validated: every check then fails closed.
export type GuardrailPolicy = { repos: RepoRule[]; error?: string };
export type RepoId = { origin: string; path: string };
export type GuardrailAction =
  | { kind: "model"; provider: string }
  | { kind: "push"; addedLines: string[] }
  | { kind: "command"; command: string }
  | { kind: "outbound"; target: string };
export type Violation = { rule: string; reason: string };

// Built-in secret shapes: private key blocks, cloud access keys and common token prefixes.
export const DEFAULT_SECRET_PATTERNS: { label: string; pattern: RegExp }[] = [
  { label: "private key block", pattern: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/ },
  { label: "AWS access key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { label: "GitHub token", pattern: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
  { label: "Slack token", pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { label: "API secret key", pattern: /\bsk-[A-Za-z0-9_-]{20,}/ },
  { label: "Google API key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
];

// "https://host/org/repo.git" and "git@host:org/repo.git" both become "host/org/repo", lowercase.
function normalizeOrigin(origin: string) {
  return origin
    .trim()
    .toLowerCase()
    .replace(/^[a-z+]+:\/\//, "")
    .replace(/^[^@/]+@/, "")
    .replace(/^([^/:]+):\d+(?=\/)/, "$1")
    .replace(/^([^/:]+):/, "$1/")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
}
const normalizePath = (path: string) => path.trim().replace(/\\/g, "/").toLowerCase();

// A command glob where `*` matches any characters, `/` included, unlike a path glob.
function commandMatches(glob: string, command: string) {
  const source = glob.toLowerCase().replace(/[.+^${}()|[\]\\?]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${source}$`, "s").test(command.trim().toLowerCase());
}

function matchingRule(policy: GuardrailPolicy, repo: RepoId) {
  const origin = normalizeOrigin(repo.origin);
  const path = normalizePath(repo.path);
  return policy.repos.find((entry) => entry.match.some((glob) => {
    const g = glob.toLowerCase();
    return (origin !== "" && globMatch(g, origin)) || (path !== "" && globMatch(g, path));
  }));
}

function checkRule(rule: RepoRule, action: GuardrailAction): Violation | null {
  if (action.kind === "model") {
    if (!rule.providers || rule.providers.some((p) => p.toLowerCase() === action.provider.toLowerCase())) return null;
    return { rule: "providers", reason: `model ${action.provider} is not in the allowed providers (${rule.providers.join(", ")})` };
  }
  if (action.kind === "command") {
    const glob = rule.deniedCommands?.find((g) => commandMatches(g, action.command));
    return glob === undefined ? null : { rule: "deniedCommands", reason: `command ${action.command} matches the denied pattern ${glob}` };
  }
  if (action.kind === "outbound") {
    if (action.target !== "ntfy" || rule.phonePush !== false) return null;
    return { rule: "phonePush", reason: `outbound ${action.target} is off: phone push is not allowed for this repo` };
  }
  if (!rule.secrets) return null;
  const extras = rule.secrets === "default" ? [] : rule.secrets.map((source) => ({ label: `extra pattern ${source}`, pattern: new RegExp(source) }));
  const patterns = [...DEFAULT_SECRET_PATTERNS, ...extras];
  for (const [index, line] of action.addedLines.entries()) {
    const hit = patterns.find(({ pattern }) => pattern.test(line));
    if (hit) return { rule: "secrets", reason: `push adds a ${hit.label} on added line ${index + 1}` };
  }
  return null;
}

// Null when the action is allowed. An unreadable policy fails every action, matched repo or not.
export function checkGuardrail(policy: GuardrailPolicy, repo: RepoId, action: GuardrailAction): Violation | null {
  if (policy.error !== undefined) return { rule: "policy-unreadable", reason: `the policy file is unreadable (${policy.error}), so ${action.kind} is refused` };
  const rule = matchingRule(policy, repo);
  return rule ? checkRule(rule, action) : null;
}
