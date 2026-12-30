// The memory-replay RPC. Imported by the client bundle, so it must stay free of node: modules and of server/ code.
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

// Starts the replay over `<root>/.harness/replay/corpus.jsonl`. It returns once the run has started; progress is in
// `<root>/.harness/replay/<run>/run.log` and `results.jsonl`. `costCap` overrides the default cap, `controls` limits the control rounds,
// `lostRounds` reruns only the rounds a usage limit cut off (see `lostRounds` in server/memory-replay.ts).
export const startMemoryReplay = defineRpc({
  name: "orchestration.replay.start",
  input: z.object({
    root: z.string().min(1),
    costCap: z.number().positive().optional(),
    controls: z.number().int().min(0).optional(),
    lostRounds: z.boolean().optional(),
  }),
  output: z.object({ run: z.string(), rounds: z.number(), costCap: z.number(), runDir: z.string() }),
});
