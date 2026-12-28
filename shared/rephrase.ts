// The Tighten RPC. Imported by the client bundle, so it must stay free of node: modules and of server/ code.
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

// Rewrites a draft with a one-shot Haiku call that has no tools. `context` is read-only background, such as the Slack message being answered.
export const rephraseText = defineRpc({
  name: "orchestration.rephrase",
  input: z.object({ text: z.string(), context: z.string().optional() }),
  output: z.object({ text: z.string() }),
});
