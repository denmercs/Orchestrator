import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { MANAGER_ACT_TOKENS, STEP_ACT_TOKENS, type MeterPolicy } from "./context-meter";
import { LOOP_STEPS, type LoopStep } from "./initiative-loop";
import { KIND_STEPS, PHASE_KINDS, type PhaseKind } from "./loop-tree";
import { STEP_PHASES } from "./pipeline";

// The context watch's settings and RPCs (see CONTEXT.md, "Context meter"). The pure meter is
// shared/context-meter.ts; the server side registers these in S2.

// A step's policy: warn and act as a percent of the session's window, and what act does.
const stepPolicy = (mode: "compact" | "fresh") =>
  z.object({
    warn: z.number().int().min(1).max(100).default(70),
    act: z.number().int().min(1).max(100).default(85),
    mode: z.enum(["compact", "fresh"]).default(mode),
  });

const contextValues = z.object({
  // `default` covers every step without its own policy, and sessions that are not loop steps.
  default: stepPolicy("fresh").default({ warn: 70, act: 85, mode: "fresh" }),
  plan: stepPolicy("fresh").default({ warn: 70, act: 85, mode: "fresh" }),
  implement: stepPolicy("compact").default({ warn: 70, act: 85, mode: "compact" }),
  review: stepPolicy("fresh").default({ warn: 70, act: 85, mode: "fresh" }),
  // Compact a session on its own when it crosses act.
  autoCompact: z.boolean().default(true),
});

export type ContextConfig = z.infer<typeof contextValues>;

export const DEFAULT_CONTEXT_CONFIG: ContextConfig = contextValues.parse({});

// v1 stored two token counts for a 200k window; they become `default`'s percents.
const V1_WINDOW = 200_000;

function toPercent(tokens: unknown, fallback: number): number {
  if (typeof tokens !== "number" || !Number.isFinite(tokens)) return fallback;
  return Math.min(100, Math.max(1, Math.round((tokens / V1_WINDOW) * 100)));
}

export const contextSettings = defineSettings({
  id: "context",
  scope: "host",
  version: 2,
  schema: contextValues,
  migrate(values) {
    const row = values !== null && typeof values === "object" ? (values as Record<string, unknown>) : {};
    // Only `autoCompact` carries over as is; a bad one falls back alone, keeping the migrated percents.
    const parsed = contextValues.safeParse({
      autoCompact: typeof row.autoCompact === "boolean" ? row.autoCompact : undefined,
      default: {
        warn: toPercent(row.amber, 70),
        act: toPercent(row.red, 85),
        mode: "fresh",
      },
    });
    return parsed.success ? parsed.data : DEFAULT_CONTEXT_CONFIG;
  },
});

const POLICY_KEYS = ["plan", "implement", "review"] as const;

// The policy a session's meter reads: its loop step's (through the drawer phase), else `default`,
// which is also what a missing window falls back to.
export function isSupervisorTitle(title: string | null | undefined): boolean {
  return Boolean(title && /^(?:\[?supervisor\]?(?:\b|:|\s)|you are (?:the |a )?supervisor\b|.*\bsupervisor for\b)/i.test(title.trim()));
}

// The policy key a loop agent's labels pick: a built-in step id is its own behaviour; any other id (a custom
// phase) behaves as its `loop-kind`'s step. null: not a loop step, so `default`.
export function policyKey(labels: Record<string, string>): (typeof POLICY_KEYS)[number] | null {
  const label = labels["loop-step"];
  const kind = labels["loop-kind"];
  const asKind = (PHASE_KINDS as readonly string[]).includes(kind ?? "") ? KIND_STEPS[kind as PhaseKind] : null;
  const step = label !== undefined && (LOOP_STEPS as readonly string[]).includes(label) ? (label as LoopStep) : asKind;
  const phase = step ? STEP_PHASES[step] : null;
  return POLICY_KEYS.find((candidate) => candidate === phase) ?? null;
}

// A factory manager or supervisor (`manager`, or a `kind: factory-manager` / `kind: factory-supervisor` / `role: supervisor`
// label) always compacts in place, never fresh (a fresh start archives the session), by MANAGER_ACT_TOKENS at the latest.
export function meterPolicy(config: ContextConfig, labels: Record<string, string>, manager = false): MeterPolicy {
  if (manager || labels.kind === "factory-manager" || labels.kind === "factory-supervisor" || labels.role === "supervisor") {
    const inPlace = { ...config.default, mode: "compact" as const };
    return { step: inPlace, fallback: inPlace, actTokens: MANAGER_ACT_TOKENS };
  }
  const key = policyKey(labels);
  return key
    ? { step: config[key], fallback: config.default, actTokens: STEP_ACT_TOKENS }
    : { step: config.default, fallback: config.default };
}

export const CONTEXT_ACTIONS = ["compact", "fresh", "remind", "ignore", "skip-auto"] as const;
export type ContextAction = (typeof CONTEXT_ACTIONS)[number];

// A pill action on one session. `agentId` in the output is the new session after `fresh`.
export const contextAct = defineRpc({
  name: "orchestration.context.act",
  input: z.object({ agentId: z.string(), action: z.enum(CONTEXT_ACTIONS) }),
  output: z.object({
    ok: z.boolean(),
    error: z.string().nullable(),
    agentId: z.string().nullable(),
  }),
});

// SC-6: the loop's own failures should stay under this share of spend and of wall time.
export const SC6_LINE = 0.15;

// Weeks with data the overhead trend needs before it gives a direction.
export const MIN_TREND_WEEKS = 4;

// The loop-caused share of spend and of wall time; null, never 0, when there is nothing to divide by.
const overheadShares = z.object({ spend: z.number().nullable(), wall: z.number().nullable() });

export const contextSummary = z.object({
  turns: z.number(),
  sessions: z.number(),
  sessionsOverThreshold: z.number(),
  warnings: z.number(),
  // `auto` counts the compact.* rows the watch started itself (trigger "auto"); they also count in native/fresh.
  compactions: z.object({ native: z.number(), fresh: z.number(), inferred: z.number(), auto: z.number() }),
  ignored: z.number(),
  reminded: z.number(),
  // Σ(preTokens − used) over compact rows.
  tokensAvoided: z.number(),
  // Per loop step, over turn rows with a step: turns, Σ used (context tokens, not billed), and the
  // sorted distinct models ("unknown" when a row has none).
  // `explore` (S1) sums each agent's last exploration count for the step: `agents` with a count,
  // `edited` the agents that reached a code edit, `unknown` the agents whose count was lost. Absent
  // when no row of the step carries one.
  byStep: z.record(
    z.string(),
    z.object({
      turns: z.number(),
      tokens: z.number(),
      models: z.array(z.string()),
      explore: z
        .object({
          agents: z.number(),
          reads: z.number(),
          searches: z.number(),
          files: z.number(),
          chars: z.number(),
          edited: z.number(),
          unknown: z.number(),
        })
        .optional(),
    }),
  ),
  // The same totals per "<initiative>/<story>", over turn rows with a story ("unknown" initiative on
  // rows written before S18). Not shown on the card.
  byStory: z.record(z.string(), z.object({ turns: z.number(), tokens: z.number(), models: z.array(z.string()) })),
  // Dollars spent since the start of today and over the last 7 calendar days, from each session's
  // cumulative `costUsd`; ignores `since`. Raw, unrounded.
  spendToday: z.number(),
  spendWeek: z.number(),
  // Loop overhead (SC-6) over the same 7 days as `spendWeek`; ignores `since`.
  overhead: overheadShares,
});

export type ContextSummary = z.infer<typeof contextSummary>;
export type OverheadShares = z.infer<typeof overheadShares>;

// Over the SC-6 line when either share is above it; exactly at the line is not over, and a null share never is.
export function overLine(shares: OverheadShares): boolean {
  return (shares.spend ?? 0) > SC6_LINE || (shares.wall ?? 0) > SC6_LINE;
}

// Telemetry totals for the dashboard card; `since` is an ISO time, or null for every row. `today`
// is the ISO start of the caller's day for the spend windows; the server's local midnight without it.
export const contextSummaryRpc = defineRpc({
  name: "orchestration.context.summary",
  input: z.object({ since: z.string().nullable(), today: z.iso.datetime({ offset: true }).optional() }),
  output: contextSummary,
});

// One session's context as its pill shows it: the watch's reading and warning memory, plus the
// red threshold for "Remind me at …". The pill's status RPC returns null for a gone agent.
export const contextStatus = z.object({
  agentId: z.string(),
  reading: z.object({
    used: z.number().nullable(),
    max: z.number().nullable(),
    level: z.enum(["ok", "amber", "red", "unknown"]),
    capability: z.enum(["full", "partial", "basic"]),
    strategy: z.enum(["native", "fresh"]),
  }),
  warned: z.array(z.enum(["amber", "red"])),
  mode: z.enum(["normal", "remind", "ignore"]),
  red: z.number(),
  // Whether the session will compact on its own at red: false when skipped, on Ignore, for a replay
  // agent or with the setting off. A loop agent counts: it acts only while it owns its step.
  auto: z.boolean(),
  // False only when Paseo reports no user message yet (a new session shows 0, not unknown); absent when unknown.
  started: z.boolean().optional(),
});

export type ContextStatus = z.infer<typeof contextStatus>;

// Each listed session's pill status, in order; null for an agent that is gone.
export const contextSessionsRpc = defineRpc({
  name: "orchestration.context.sessions",
  input: z.object({ agentIds: z.array(z.string()) }),
  output: z.array(contextStatus.nullable()),
});

// The story context panel (see CONTEXT.md, "Story context"): the story's current session's
// context, burn and markers. Tokens only, no dollars.
export const storyContext = z.object({
  agentId: z.string(),
  step: z.string().nullable(),
  used: z.number().nullable(),
  max: z.number().nullable(),
  percent: z.number().nullable(),
  level: z.enum(["ok", "amber", "red", "unknown"]),
  // 1 + fresh hand-offs on this step since the story last ran another step.
  session: z.number(),
  // The agent's native + inferred compactions.
  compactions: z.number(),
  burn: z.number().nullable(),
  turnsToAct: z.union([z.number(), z.literal("now")]).nullable(),
  markers: z.object({
    warn: z.object({ tokens: z.number(), percent: z.number().nullable() }),
    act: z.object({ tokens: z.number(), percent: z.number().nullable(), word: z.enum(["compact", "hand off"]) }),
  }),
  split: z.object({ system: z.number(), conversation: z.number(), tool: z.number() }).nullable(),
  // Cost so far: Σ over the story's agents of each one's last cumulative `costUsd`; null with none.
  costUsd: z.number().nullable(),
});

export type StoryContext = z.infer<typeof storyContext>;

// null when the story has no `agent:` or Paseo says that agent is gone.
export const storyContextRpc = defineRpc({
  name: "orchestration.story.context",
  input: z.object({ repo: z.string(), initiative: z.string(), storyId: z.string() }),
  output: storyContext.nullable(),
});
