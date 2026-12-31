import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

// The initiative loop: Start on an initiative runs its stories phase by phase, each in its own
// Paseo worktree workspace, through Plan → Implement (one agent running each cycle in a subagent, or
// one agent per cycle with `subagentCycles` off) → Review, then the plugin
// opens the PR and watches CI until you merge. The engine is server/initiative-loop.ts; the step
// prompts are shared/story-method.ts.

export const LOOP_STEPS = ["plan", "diagnose", "implement", "review", "verify", "pr", "fix"] as const;
export type LoopStep = (typeof LOOP_STEPS)[number];

export const STEP_LABELS: Record<LoopStep, string> = {
  plan: "Plan",
  diagnose: "Diagnose",
  implement: "Implement",
  review: "Review",
  verify: "Verify",
  pr: "Open PR",
  fix: "Fix CI",
};

// The steps that run an agent (Open PR runs none); the keys of the legacy `profiles` setting.
export const PROFILE_STEPS = ["plan", "implement", "review", "fix"] as const;
export type ProfileStep = (typeof PROFILE_STEPS)[number];

// The `kind` label on every loop session; the story drawer lists a story's sessions by it.
export const LOOP_AGENT_KIND = "initiative-loop";

const loopValues = z.object({
  // Stories in flight at once (each in its own worktree).
  parallel: z.number().int().min(1).max(4).default(1),
  // Review → Implement rounds before the story blocks for you.
  reviewRounds: z.number().int().min(1).max(10).default(3),
  // Fix CI attempts per story before it blocks for you. 0 starts none (the story waits for your merge).
  // A repo's `.orchestrator/pipeline.json` maxFixes overrides this for that repo.
  maxFixes: z.number().int().min(0).max(10).default(3),
  // Times the loop restarts or nudges a step whose session failed, died or stopped without its
  // marker, before the story blocks for you.
  maxRetries: z.number().int().min(0).max(10).default(2),
  stuckTurns: z.number().int().min(3).max(30).default(8),
  // Local hours [holdFrom, holdUntil) in which the loop starts no new story and doesn't resume a step
  // paused by the plan limit, so a limit that resets mid-morning doesn't spend the window you work in
  // (6 and 22 hold all day and leave the night to the loop). Steps already running carry on. Null is off.
  holdFrom: z.number().int().min(0).max(23).nullable().default(null),
  holdUntil: z.number().int().min(0).max(23).nullable().default(null),
  // Legacy per-step agent profile id, no longer set from the dashboard (models are now chosen per phase in
  // the repo's Story pipeline, which wins). Empty means the default tier (an Opus or Sonnet profile, else
  // the runner's). Kept so a saved file that has it still parses.
  profiles: z
    .object({
      plan: z.string().default(""),
      implement: z.string().default(""),
      review: z.string().default(""),
      fix: z.string().default(""),
    })
    .prefault({}),
  // Profile ids or names, cheapest first, for per-step model trials; unset means the built-in default ladder, empty turns model routing off.
  routeLadder: z.array(z.string()).optional(),
  // Round-1 Implement with a cycle checklist: one agent that runs each cycle in a subagent, not one
  // agent per cycle.
  subagentCycles: z.boolean().default(true),
  // Manager push: each "needs you" event on a loop story (blocked, waiting on permission, PR opened, merged, step agent
  // errored) goes to the repo's factory manager as one [system] line, plus a heartbeat after 45 quiet minutes.
  // False turns it off. See CONTEXT.md, "Manager push".
  managerPush: z.boolean().default(true),
  // Alerts: a story that needs you (a retry cap, the cost ceiling, a second Review that keeps finding things, a guardrail)
  // is sent once to your phone through an ntfy topic ("" = off) and/or as a host notification. See server/alerts.ts.
  alerts: z
    .object({
      ntfyTopicUrl: z.string().default(""),
      host: z.boolean().default(true),
    })
    .prefault({}),
});

export type LoopConfig = z.infer<typeof loopValues>;

export const initiativeLoopSettings = defineSettings({
  id: "initiative-loop",
  scope: "host",
  version: 1,
  schema: loopValues,
});

export const DEFAULT_LOOP_CONFIG: LoopConfig = loopValues.parse({});

const loopRef = z.object({ repo: z.string(), initiative: z.string() });

export const startInitiativeLoop = defineRpc({
  name: "orchestration.initiative-loop.start",
  input: loopRef,
  output: z.object({
    ok: z.boolean(),
    error: z.string().nullable(),
    // Stories that started a Plan agent just now, and what the loop is waiting on otherwise.
    started: z.array(z.object({ story: z.string(), agentId: z.string() })),
    reason: z.string(),
  }),
});

// Stops starting new work. Agents already running keep going; Start again picks up where it left off.
export const stopInitiativeLoop = defineRpc({
  name: "orchestration.initiative-loop.stop",
  input: loopRef,
  output: z.object({ ok: z.boolean(), error: z.string().nullable() }),
});
