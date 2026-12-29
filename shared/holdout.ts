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
