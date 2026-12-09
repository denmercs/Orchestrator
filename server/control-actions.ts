import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { controlActInput, type ActResult, type ActionName, type StoryState } from "../shared/control-room";
import { boardKey } from "../shared/gates";
import { createGateActions, type GatePort } from "./gate-actions";

// The Control Room's action registry (see CONTEXT.md, "Control action"): one handler per action, one
// dispatcher for both the Paseo RPC and the page's POST route.

export const NOT_CONNECTED = "Not connected — open the Control Room from Paseo";

export const ACTIVITY_FILE = join(homedir(), ".orchestrator", "control-room-activity.jsonl");

export type ControlContext = {
  port: GatePort;
  connected: () => Promise<boolean>;
  // Where the activity line goes; tests point it at a temp folder.
  activityFile?: string;
  now?: () => Date;
};

type StoryInput = { repo: string; initiative: string; storyId: string };
type Handler = (input: StoryInput, ctx: ControlContext) => Promise<ActResult>;

const done = (error: string | null, state: StoryState | null, agentId: string | null = null): ActResult => ({
  ok: error === null,
  error,
  state,
  agentId,
  undo: null,
});

// The story as it is on disk now, so a refused card can redraw.
async function stateOf(input: StoryInput, ctx: ControlContext): Promise<StoryState | null> {
  const story = await ctx.port.story({ board: boardKey(input), storyId: input.storyId });
  return story ? { storyId: input.storyId, status: story.status, blockKind: story.blockKind ?? "" } : null;
}

// Gate actions go through the same rules as the bell. `needsPaseo` actions message or start an agent.
const gateHandler =
  (action: "approve" | "nudge" | "restart" | "retry" | "leave", needsPaseo: boolean): Handler =>
  async (input, ctx) => {
    if (needsPaseo && !(await ctx.connected())) return done(NOT_CONNECTED, await stateOf(input, ctx));
    const result = await createGateActions(ctx.port).act({ board: boardKey(input), storyId: input.storyId, action });
    return done(result.error ?? (result.ok ? null : "refused"), await stateOf(input, ctx), result.agentId);
  };

export const HANDLERS: Record<ActionName, Handler> = {
  approve: gateHandler("approve", true),
  nudge: gateHandler("nudge", true),
  restart: gateHandler("restart", true),
  retry: gateHandler("retry", true),
  leave: gateHandler("leave", false),
};

function logActivity(ctx: ControlContext, action: unknown, story: unknown, result: ActResult) {
  const file = ctx.activityFile ?? ACTIVITY_FILE;
  const line = {
    at: (ctx.now?.() ?? new Date()).toISOString(),
    who: "you",
    action: typeof action === "string" ? action : null,
    story: typeof story === "string" ? story : null,
    ok: result.ok,
    error: result.error,
  };
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(line)}\n`);
  } catch {
    // The log is a record, not a gate: a full disk must not undo an action.
  }
}

// Validate, run the handler, log one line. Never throws: a failure is a refusal.
export async function dispatch(input: unknown, ctx: ControlContext): Promise<ActResult> {
  const parsed = controlActInput.safeParse(input);
  let result: ActResult;
  if (!parsed.success) {
    result = done(`Bad input: ${parsed.error.issues.map((i) => i.message).join("; ")}`, null);
  } else {
    try {
      result = await HANDLERS[parsed.data.action](parsed.data, ctx);
    } catch (cause) {
      result = done(cause instanceof Error ? cause.message : String(cause), null);
    }
  }
  const raw = (input ?? {}) as Record<string, unknown>;
  logActivity(ctx, raw.action, raw.storyId, result);
  return result;
}
