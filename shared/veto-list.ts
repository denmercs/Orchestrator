import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

// How many days back a stamp (`activated_at`, `rewritten_at`, `promoted_at`) still counts for the weekly list.
export const VETO_WINDOW_DAYS = 7;

export const vetoItem = z.object({
  repo: z.string(),
  /** Note id: the path under `.harness/memory/` without `.md`. */
  id: z.string(),
  kind: z.enum(["activated", "rewritten", "promoted"]),
  category: z.string(),
  area: z.string().nullable(),
  phrase: z.string(),
  count: z.number(),
  /** The stamp's date, `YYYY-MM-DD`. */
  at: z.string(),
});
export type VetoItem = z.infer<typeof vetoItem>;

export const vetoListRpc = defineRpc({
  name: "orchestration.memory.veto-list",
  input: z.object({ repos: z.array(z.string()) }),
  output: z.object({ items: z.array(vetoItem) }),
});

export const vetoCorrectionRpc = defineRpc({
  name: "orchestration.memory.veto",
  input: z.object({ repo: z.string(), id: z.string() }),
  output: z.object({ ok: z.boolean(), error: z.string().nullable() }),
});
