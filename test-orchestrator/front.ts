import { z } from "zod";
import { OrchestratorConfigError, PLATFORMS } from "./types.ts";
import type { Orchestrator, TestChangesRequest } from "./types.ts";

// What every command call returns: the core's text, whether it is an error for an MCP client, and the CLI exit code.
export type CommandResult = { text: string; isError: boolean; exitCode: number };

// How a CLI argument is read before the schema checks it.
type Kind = "string" | "number" | "list";

export type Command = {
  /** The MCP tool name. */
  name: string;
  /** The CLI subcommand. */
  cli: string;
  description: string;
  /** Usage line for the CLI. */
  usage: string;
  schema: z.ZodObject<z.ZodRawShape>;
  /** Input names (snake_case) of the positional arguments, in order. */
  positional: string[];
  /** Input names (snake_case) read from `--kebab-name` flags, with how to read each. */
  fields: Record<string, Kind>;
  call(orchestrator: Orchestrator, input: Record<string, unknown>): Promise<CommandResult>;
};

const answer = (text: string, exitCode = 0): CommandResult => ({ text, isError: false, exitCode });

const testChangesSchema = z.object({
  base: z.string().min(1).optional(),
  scope: z.enum(["auto", "unit", "e2e", "all"]).optional(),
  platforms: z.array(z.enum(PLATFORMS, { error: `expected one of ${PLATFORMS.join(", ")}` })).optional(),
  token_budget: z.number().int().positive().optional(),
  seed: z.number().int().min(0).optional(),
});
const explainSchema = z.object({ failure_id: z.string().min(1) });
const flakeCheckSchema = z.object({ test_id: z.string().min(1), runs: z.number().int().positive().optional() });
const coverageSchema = z.object({ file: z.string().min(1), symbol: z.string().min(1).optional() });

export const commands = {
  test_changes: {
    name: "test_changes",
    cli: "test",
    description: "Run the tests that cover your changes and report the failures.",
    usage: "usage: testorch test [--seed <n>] [--base <ref>] [--scope auto|unit|e2e|all] [--platforms web,ios,android,android-tv,tvos] [--token-budget <n>]",
    schema: testChangesSchema,
    positional: [],
    fields: { base: "string", scope: "string", platforms: "list", token_budget: "number", seed: "number" },
    async call(orchestrator, input) {
      const { base, scope, platforms, token_budget, seed } = testChangesSchema.parse(input);
      const request: TestChangesRequest = {};
      if (base !== undefined) request.base = base;
      if (scope !== undefined) request.scope = scope;
      if (platforms !== undefined) request.platforms = platforms;
      if (token_budget !== undefined) request.tokenBudget = token_budget;
      if (seed !== undefined) request.controls = { seed };
      const summary = await orchestrator.testChanges(request);
      return answer(summary.text, summary.failed > 0 ? 1 : 0);
    },
  },
  explain: {
    name: "explain",
    cli: "explain",
    description: "Explain one failure from the last run: message, stack and context.",
    usage: "usage: testorch explain <failure_id>",
    schema: explainSchema,
    positional: ["failure_id"],
    fields: {},
    async call(orchestrator, input) {
      const detail = await orchestrator.explain(explainSchema.parse(input).failure_id);
      return answer(detail.text, "status" in detail ? 1 : 0);
    },
  },
  flake_check: {
    name: "flake_check",
    cli: "flake-check",
    description: "Run one test repeatedly, in order and shuffled, and report how often it passed.",
    usage: "usage: testorch flake-check <test_id> [--runs <n>]",
    schema: flakeCheckSchema,
    positional: ["test_id"],
    fields: { runs: "number" },
    async call(orchestrator, input) {
      const { test_id, runs } = flakeCheckSchema.parse(input);
      const report = await orchestrator.flakeCheck(test_id, runs);
      return answer(report.text, report.status === "ok" ? 0 : 1);
    },
  },
  coverage_for: {
    name: "coverage_for",
    cli: "coverage",
    description: "List the functions of a file and the tests that run each.",
    usage: "usage: testorch coverage <file> [symbol]",
    schema: coverageSchema,
    positional: ["file", "symbol"],
    fields: {},
    async call(orchestrator, input) {
      const { file, symbol } = coverageSchema.parse(input);
      const info = await orchestrator.coverageFor(file, symbol);
      return answer(info.text, info.status === "ok" ? 0 : 1);
    },
  },
} satisfies Record<string, Command>;

export const commandList: Command[] = Object.values(commands);

export type ParsedArgs = { ok: true; input: Record<string, unknown> } | { ok: false; message: string };

// A validation message naming each bad field.
export function describeIssues(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; ");
}

// Check an input object against the command's schema (the MCP adapter uses this too).
export function validate(command: Command, input: unknown): ParsedArgs {
  const parsed = command.schema.safeParse(input);
  return parsed.success ? { ok: true, input: parsed.data } : { ok: false, message: describeIssues(parsed.error) };
}

// argv after the subcommand -> the command's input: positionals in order, `--kebab-name value` or `--kebab-name=value` flags.
export function parseArgs(command: Command, argv: string[]): ParsedArgs {
  const raw: Record<string, unknown> = {};
  let next = 0;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      const name = command.positional[next++];
      if (name === undefined) return { ok: false, message: `unexpected argument: ${arg}` };
      raw[name] = arg;
      continue;
    }
    const eq = arg.indexOf("=");
    const flag = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const name = flag.replaceAll("-", "_");
    const kind = command.fields[name];
    if (kind === undefined) return { ok: false, message: `unknown flag: --${flag}` };
    let value: string;
    if (eq !== -1) value = arg.slice(eq + 1);
    else if (i + 1 < argv.length) value = argv[++i];
    else return { ok: false, message: `${name}: --${flag} needs a value` };
    raw[name] = kind === "number" ? (value.trim() === "" ? NaN : Number(value)) : kind === "list" ? value.split(",") : value;
  }
  return validate(command, raw);
}

// Validate and run one command. A config error from the core becomes an error result with exit code 2.
export async function runCommand(command: Command, orchestrator: Orchestrator, input: unknown): Promise<CommandResult> {
  const valid = validate(command, input);
  if (!valid.ok) return { text: valid.message, isError: true, exitCode: 2 };
  try {
    return await command.call(orchestrator, valid.input);
  } catch (error) {
    if (!(error instanceof OrchestratorConfigError)) throw error;
    return { text: error.message, isError: true, exitCode: 2 };
  }
}
