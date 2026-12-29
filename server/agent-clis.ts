// The one place that names the agent CLIs the headless runner can drive. Ids match the Paseo provider ids.
export const AGENT_CLI_IDS = ["claude", "codex", "cursor", "opencode"] as const;
export type AgentCliId = (typeof AGENT_CLI_IDS)[number];

export type AgentCli = {
  command: string;
  // Base args that put the CLI in non-interactive mode.
  args: string[];
  // Permission mode args; change a mode by editing its row.
  mode: string[];
  modelFlag: string;
  // Only claude: pin a session id on the first run, resume it after.
  resume?: { first: string; next: string };
};

export const AGENT_CLIS: Record<AgentCliId, AgentCli> = {
  claude: {
    command: "claude",
    args: ["-p"],
    mode: ["--permission-mode", "bypassPermissions"],
    modelFlag: "--model",
    resume: { first: "--session-id", next: "--resume" },
  },
  codex: { command: "codex", args: ["exec"], mode: ["--full-auto"], modelFlag: "--model" },
  cursor: { command: "cursor-agent", args: ["-p"], mode: ["--force"], modelFlag: "--model" },
  opencode: { command: "opencode", args: ["run"], mode: [], modelFlag: "--model" },
};

export type CliRunOptions = {
  prompt: string;
  model?: string;
  resumeId?: string;
  // True when resumeId names a session an earlier run already started.
  followUp?: boolean;
};

// The prompt is the last, positional argument.
// `table` is injectable so a test can swap a row for a fake CLI.
export function cliArgs(
  cli: AgentCliId,
  { prompt, model, resumeId, followUp }: CliRunOptions,
  table: Record<AgentCliId, AgentCli> = AGENT_CLIS,
): string[] {
  const row = table[cli];
  const resume = resumeId && row.resume ? [followUp ? row.resume.next : row.resume.first, resumeId] : [];
  return [...row.args, ...row.mode, ...(model ? [row.modelFlag, model] : []), ...resume, prompt];
}

// "claude/opus" -> claude with model "opus"; a bare id has no model; an unknown CLI gives null.
export function parseCliModel(spec: string): { cli: AgentCliId; command: string; model?: string } | null {
  const slash = spec.indexOf("/");
  const id = slash < 0 ? spec : spec.slice(0, slash);
  const model = slash < 0 ? "" : spec.slice(slash + 1);
  if (!(AGENT_CLI_IDS as readonly string[]).includes(id)) return null;
  const cli = id as AgentCliId;
  return { cli, command: AGENT_CLIS[cli].command, ...(model ? { model } : {}) };
}
