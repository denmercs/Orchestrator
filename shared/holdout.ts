import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const memoryArmSchema = z.enum(["memory", "holdout"]);
export type MemoryArm = z.infer<typeof memoryArmSchema>;

// One arm's numbers over a repo's merged stories. Every value but `n` is null when the arm has no stories.
export const armStats = z.object({
  n: z.number(),
  /** Share of stories that passed Review first time with CI green and no fixes, 0-1. */
  success: z.number().nullable(),
  /** Median tokens per story (sum of `used` on its turn rows). */
  tokens: z.number().nullable(),
  /** Median exploration tokens per story (each agent's last `explore.chars` divided by 4, summed). */
  exploration: z.number().nullable(),
  /** Mean review rounds per story, counting the first Review. */
  rounds: z.number().nullable(),
  /** Mean CI fixes per story. */
  fixes: z.number().nullable(),
});
export type ArmStats = z.infer<typeof armStats>;

// One outcome criterion: the value per arm (null when it can't be worked out) and the verdict.
export const scVerdict = z.enum(["met", "missed", "not enough data yet"]);
export const scCriterion = z.object({ memory: z.number().nullable(), holdout: z.number().nullable(), verdict: scVerdict });
export type ScCriterion = z.infer<typeof scCriterion>;

// SC-1 to SC-4 over a repo's merged stories. `n` is merged stories per arm. SC-1 is median cost per story in USD,
// SC-2 mean extra review rounds, SC-3 the success share, SC-4 the share with no human involvement; `outside` is
// how many human stories per arm were not a HITL exception.
export const scReport = z.object({
  n: z.object({ memory: z.number(), holdout: z.number() }),
  sc1: scCriterion,
  sc2: scCriterion,
  sc3: scCriterion,
  sc4: scCriterion.extend({ outside: z.object({ memory: z.number(), holdout: z.number() }) }),
});
export type ScReport = z.infer<typeof scReport>;

// The SC report for the stories one provider ran; "unknown" holds stories with no provider on record.
export const providerSc = scReport.extend({ provider: z.string() });
export type ProviderSc = z.infer<typeof providerSc>;

// Merged stories each arm needs before the pass bar and the SC report are judged.
export const MIN_PER_ARM = 12;

export const armPair = z.object({ memory: armStats, holdout: armStats });
export type ArmPair = z.infer<typeof armPair>;

// The sticky record that turns memory off for a repo: when, the numbers that decided it, and each missed criterion.
export const memoryOff = z.object({ at: z.string(), memory: armStats, holdout: armStats, missed: z.array(z.string()) });
export type MemoryOff = z.infer<typeof memoryOff>;

export const repoComparison = armPair.extend({ repo: z.string(), off: memoryOff.nullable() });
export type RepoComparison = z.infer<typeof repoComparison>;

export const holdoutRpc = defineRpc({
  name: "orchestration.memory.holdout",
  input: z.object({ repos: z.array(z.string()) }),
  output: z.object({ repos: z.array(repoComparison) }),
});
