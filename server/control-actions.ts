import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { controlActInput, type ActResult, type ActionName, type ActivityEntry, type CompatView, type StoryState, type UpdateInfo } from "../shared/control-room";
import { boardKey } from "../shared/gates";
import type { LoopHost } from "../shared/loop-host";
import { baseBranch, conflictBlock, roundLimitBlock } from "../shared/story-method";
import { appendActivity } from "./activity-log";
import { createGateActions, type GatePort } from "./gate-actions";
import { createLoopControlHandlers, type LoopControlPort, type LoopStoryInput } from "./loop-control-actions";
import { createResumeActions } from "./resume-actions";

// The Control Room's action registry (see CONTEXT.md, "Control action"): one handler per action, one
// dispatcher for both the Paseo RPC and the page's POST route.

export const NOT_CONNECTED = "Not connected — open the Control Room from Paseo";

export const ACTIVITY_FILE = join(homedir(), ".orchestrator", "control-room-activity.jsonl");

// The plugin's own checkout, as the plugin actions see it. Git only: none of it needs Paseo.
export type PluginPort = {
  // The checkout now, with the reason a pull must not run (null when it may).
  info: () => Promise<UpdateInfo>;
  pull: () => Promise<{ ok: true; head: string } | { ok: false; reason: string }>;
  fetch: () => Promise<{ ok: true } | { ok: false; reason: string }>;
};

// Starts the rerun in a story's worktree or the repo's checkout; the reason says why it did not.
export type RerunPort = { start: (ref: { repo: string; initiative?: string; storyId?: string }) => Promise<{ ok: true } | { ok: false; reason: string }> };

// Re-scores a listed repo's agent compatibility; the reason says why it did not (an unlisted repo, a failed run).
export type CompatPort = { recheck: (repo: string) => Promise<{ ok: true; view: CompatView } | { ok: false; reason: string }> };

export type ControlContext = {
  port: GatePort;
  loop: LoopControlPort;
  plugin?: PluginPort;
  rerun?: RerunPort;
  compat?: CompatPort;
  connected: () => Promise<boolean>;
  // Where the activity line goes; tests point it at a temp folder.
  activityFile?: string;
  // The repos the Control Room lists; a story action on one of them is logged in its initiative's activity file.
  listedRepos?: () => Promise<string[]>;
  now?: () => Date;
  // Whether the loop's hold window is on right now; Resume now confirms before overriding it.
  holdWindow?: boolean;
  // The Control Room state file (holds the parallel override) and the Paseo parallel setting, for set-parallel.
  stateFile?: string;
  parallelSetting?: () => Promise<number>;
  // The Paseo host Resume loop starts the loop with.
  loopHost?: LoopHost;
  // Which kinds of confirm the person turned off; absent, none is.
  autoConfirm?: { cap: boolean; round: boolean; parallel: boolean };
  setAutoConfirm?: (kind: "cap" | "round", on: boolean) => Promise<void>;
};

type StoryInput = LoopStoryInput & { confirmed?: boolean; capUsd?: number; custom?: boolean; headSha?: string };
type Handler = (input: StoryInput, ctx: ControlContext) => Promise<ActResult>;

const done = (error: string | null, state: StoryState | null, agentId: string | null = null): ActResult => ({
  ok: error === null,
  error,
  state,
  agentId,
  undo: null,
  confirm: null,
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

// Resume agent: needs Paseo, since it messages the agent or starts a fresh step.
const resumeStuck: Handler = async (input, ctx) => {
  if (!(await ctx.connected())) return done(NOT_CONNECTED, await stateOf(input, ctx));
  const result = await createResumeActions(ctx.port).resumeStuck({ board: boardKey(input), storyId: input.storyId });
  return done(result.error ?? (result.ok ? null : "refused"), await stateOf(input, ctx), result.agentId);
};

const HOLD_CONFIRM = { kind: "hold", message: "This overrides the hold window for this story only.", stories: [] as string[] } as const;

// Resume now: needs Paseo only when an agent must be woken. Inside the hold window it asks first.
const resumePaused: Handler = async (input, ctx) => {
  const result = await createResumeActions(ctx.port).resumePaused(
    { board: boardKey(input), storyId: input.storyId },
    { connected: ctx.connected, holdWindow: ctx.holdWindow ?? false, confirmed: input.confirmed === true, notConnected: NOT_CONNECTED },
  );
  const state = await stateOf(input, ctx);
  if (result.confirm) return { ...done("confirm", state), confirm: HOLD_CONFIRM };
  return done(result.error ?? (result.ok ? null : "refused"), state, result.agentId);
};

const loopControl = createLoopControlHandlers(NOT_CONNECTED);

// Raise cap: the cap goes to `capUsd` (default: the current cap plus the base cap) after a confirm, then wakes per the
// continue rules. Needs Paseo only when an agent has to be woken.
const raiseCap: Handler = async (input, ctx) => {
  const ref = { board: boardKey(input), storyId: input.storyId };
  const story = await ctx.port.story(ref);
  const costCap = story?.status === "blocked" && (story.blockKind === "cost-cap" || story.blockKind === "cost-cap-left");
  const info = costCap ? await ctx.port.capInfo(ref) : null;
  if (!story || !info) return done(`${input.storyId} is not blocked on a cost cap.`, await stateOf(input, ctx));
  if (await ctx.port.adopted?.(ref)) return done(`${input.storyId} belongs to a factory slice; ask the manager.`, await stateOf(input, ctx));
  const toUsd = input.capUsd ?? info.capUsd + info.baseUsd;
  const wakes = story.agent !== null && (await ctx.port.stepRunning(ref));
  if (wakes && !(await ctx.connected())) return done(NOT_CONNECTED, await stateOf(input, ctx));
  // A custom cap is typed in the confirm, so auto-confirm never skips it.
  if (input.confirmed !== true && (input.custom === true || !ctx.autoConfirm?.cap)) {
    const confirm = { kind: "cap", story: { storyId: input.storyId, title: story.title || input.storyId }, fromUsd: info.capUsd, toUsd } as const;
    return { ...done("confirm", await stateOf(input, ctx)), confirm };
  }
  const result = await createGateActions(ctx.port).continueCapped(ref, story, toUsd);
  return done(result.error ?? (result.ok ? null : "refused"), await stateOf(input, ctx), result.agentId);
};

// Grant one more round: only a story blocked at the review round limit, and it starts an agent, so it needs Paseo.
// The confirm shows the findings and the round numbers, never money.
const grantRound: Handler = async (input, ctx) => {
  const ref = { board: boardKey(input), storyId: input.storyId };
  const story = await ctx.port.story(ref);
  const atLimit = story?.status === "blocked" && story.blockKind === "step" && roundLimitBlock(story.blockedReason ?? "") !== null;
  const info = atLimit ? await ctx.port.roundInfo(ref) : null;
  if (!story || !info) return done(`${input.storyId} is not at the review round limit.`, await stateOf(input, ctx));
  if (await ctx.port.adopted?.(ref)) return done(`${input.storyId} belongs to a factory slice; ask the manager.`, await stateOf(input, ctx));
  if (!(await ctx.connected())) return done(NOT_CONNECTED, await stateOf(input, ctx));
  if (input.confirmed !== true && !ctx.autoConfirm?.round) {
    const confirm = { kind: "round", story: { storyId: input.storyId, title: story.title || input.storyId }, ...info } as const;
    return { ...done("confirm", await stateOf(input, ctx)), confirm };
  }
  const result = await ctx.port.grantRound(ref);
  return done(result.error, await stateOf(input, ctx));
};

// Merge: no Paseo needed. The confirm shows the PR, its head and CI; the confirmed post carries that head, which the
// loop checks against the PR's head now. Auto-confirm never covers it.
const merge: Handler = async (input, ctx) => {
  const ref = { board: boardKey(input), storyId: input.storyId };
  const story = await ctx.port.story(ref);
  if (!story) return done(`${input.storyId} isn't on that board.`, await stateOf(input, ctx));
  if (input.confirmed !== true) {
    const info = await ctx.port.mergeInfo(ref);
    if (!info) return done(`${input.storyId} has no open PR to merge.`, await stateOf(input, ctx));
    const confirm = { kind: "merge", story: { storyId: input.storyId, title: story.title || input.storyId }, pr: info.pr, headSha: info.headSha, ci: info.ci, verify: info.verify } as const;
    return { ...done("confirm", await stateOf(input, ctx)), confirm };
  }
  if (!input.headSha) return done("Merge needs the head you confirmed; open the confirm again.", await stateOf(input, ctx));
  const result = await ctx.port.merge(ref, input.headSha);
  return done(result.error, await stateOf(input, ctx));
};

// Fix conflicts: only a story blocked on a PR conflict; a refusal for that comes before Not connected. It starts an
// agent, so it needs Paseo. Auto-confirm never covers it.
const fixConflicts: Handler = async (input, ctx) => {
  const ref = { board: boardKey(input), storyId: input.storyId };
  const story = await ctx.port.story(ref);
  const conflicting = story?.status === "blocked" && story.blockKind === "pr" && conflictBlock(story.blockedReason ?? "");
  if (!story || !conflicting) return done(`${input.storyId} is not blocked on a PR conflict.`, await stateOf(input, ctx));
  if (!(await ctx.connected())) return done(NOT_CONNECTED, await stateOf(input, ctx));
  if (input.confirmed !== true) {
    const pr = Number(story.pr) || Number(/^PR #([0-9]+)/.exec(story.blockedReason ?? "")?.[1]) || 0;
    const base = baseBranch(story.base);
    const confirm = { kind: "conflict", story: { storyId: input.storyId, title: story.title || input.storyId }, pr, branch: story.branch ?? "", base } as const;
    return { ...done("confirm", await stateOf(input, ctx)), confirm };
  }
  const result = await ctx.port.fixConflicts(ref);
  return done(result.error, await stateOf(input, ctx), result.agentId);
};

// Set auto-confirm: a setting for the whole board, so it names no story.
async function setAutoConfirm(input: { kind: "cap" | "round"; on: boolean }, ctx: ControlContext): Promise<ActResult> {
  if (!ctx.setAutoConfirm) return done("Auto-confirm can't be saved here.", null);
  await ctx.setAutoConfirm(input.kind, input.on);
  return done(null, null);
}

// Run Verify again: no Paseo needed. The loop clears the record and says why it refused (already running, no verify block).
const rerunVerifyAction: Handler = async (input, ctx) => {
  const ref = { board: boardKey(input), storyId: input.storyId };
  if (!(await ctx.port.story(ref))) return done(`${input.storyId} isn't on that board.`, await stateOf(input, ctx));
  const result = await ctx.port.rerunVerify(ref);
  return done(result.error, await stateOf(input, ctx));
};

// Run second Review: the loop pulls the PR head and starts the agent; it says why it refused (one already running, no block).
const secondReviewAction: Handler = async (input, ctx) => {
  const ref = { board: boardKey(input), storyId: input.storyId };
  if (!(await ctx.port.story(ref))) return done(`${input.storyId} isn't on that board.`, await stateOf(input, ctx));
  const result = await ctx.port.recheckSecondReview(ref);
  return done(result.error, await stateOf(input, ctx));
};

const NO_PLUGIN = "The plugin checkout can't be reached here.";

// Update plugin: asks first with the checkout's state and changes nothing; confirmed, it re-checks the guards, then pulls.
async function updatePlugin(input: { confirmed?: boolean }, ctx: ControlContext): Promise<ActResult> {
  if (!ctx.plugin) return done(NO_PLUGIN, null);
  const update = await ctx.plugin.info();
  if (input.confirmed !== true) return { ...done("confirm", null), confirm: { kind: "update", update } };
  if (update.refusal) return done(update.refusal, null);
  const pulled = await ctx.plugin.pull();
  if (!pulled.ok) return done(pulled.reason, null);
  return { ...done(null, null), note: "Pulled. Reload the plugin in Paseo (Plugins settings, or restart Paseo) to run the new code." };
}

// Fetch plugin: refreshes how far behind the checkout is; the rate limit's reason passes through.
async function fetchPlugin(_input: unknown, ctx: ControlContext): Promise<ActResult> {
  if (!ctx.plugin) return done(NO_PLUGIN, null);
  const fetched = await ctx.plugin.fetch();
  return done(fetched.ok ? null : fetched.reason, null);
}

// Rerun tests: starts `testorch test` in the background, so the answer is only whether it started.
async function rerunTests(input: { repo: string; initiative?: string; storyId?: string }, ctx: ControlContext): Promise<ActResult> {
  if (!ctx.rerun) return done("Tests can't be rerun here.", null);
  const started = await ctx.rerun.start(input);
  return done(started.ok ? null : started.reason, null);
}

// Re-check: scores the repo again from its HEAD commit. The note carries the score and the 7-char commit.
async function recheckCompat(input: { repo: string }, ctx: ControlContext): Promise<ActResult> {
  if (!ctx.compat) return done("Agent compatibility can't be re-checked here.", null);
  const scored = await ctx.compat.recheck(input.repo);
  if (!scored.ok) return done(scored.reason, null);
  const { score, commit } = scored.view;
  return { ...done(null, null), score, note: `score ${score}/100${commit ? ` at ${commit.slice(0, 7)}` : ""}` };
}

// A context with no Paseo: the plugin actions run on it, and any other action that reaches for Paseo is refused.
export function pluginOnlyContext(rest: Pick<ControlContext, "plugin" | "rerun" | "compat" | "connected" | "activityFile">): ControlContext {
  const absent = new Proxy({}, { get: () => { throw new Error(NOT_CONNECTED); } });
  return { ...rest, port: absent as GatePort, loop: absent as LoopControlPort };
}

export const HANDLERS: Record<ActionName, Handler> = {
  "grant-round": grantRound,
  "resume-stuck": resumeStuck,
  "resume-paused": resumePaused,
  "raise-cap": raiseCap,
  merge,
  "fix-conflicts": fixConflicts,
  "rerun-verify": rerunVerifyAction,
  "second-review": secondReviewAction,
  approve: gateHandler("approve", true),
  nudge: gateHandler("nudge", true),
  restart: gateHandler("restart", true),
  retry: gateHandler("retry", true),
  leave: gateHandler("leave", false),
  ...loopControl,
};

const PAST: Record<string, string> = {
  approve: "approved",
  nudge: "nudged",
  restart: "restarted",
  retry: "retried",
  leave: "left",
  merge: "merged",
  "raise-cap": "raised the cap on",
  "grant-round": "granted another round to",
  "resume-stuck": "resumed",
  "resume-paused": "resumed",
  "fix-conflicts": "fixed conflicts on",
  "rerun-verify": "ran Verify again on",
  "second-review": "ran a second Review on",
};

const plainName = (name: unknown): name is string => typeof name === "string" && name !== "" && name === basename(name) && !name.startsWith(".");

// The line in plain words: "You retried V1". A refused action says so; a skipped cap confirm says "(auto-confirmed)".
function activityText(ctx: ControlContext, raw: Record<string, unknown>, result: ActResult) {
  const action = typeof raw.action === "string" ? raw.action : "acted";
  const story = typeof raw.storyId === "string" ? raw.storyId : null;
  const verb = PAST[action] ?? action.replace(/-/g, " ");
  const text = story ? `You ${verb} ${story}` : `You ${verb}`;
  if (!result.ok) return `${text} (refused)`;
  return action === "raise-cap" && ctx.autoConfirm?.cap && raw.confirmed !== true ? `${text} (auto-confirmed)` : text;
}

// A story action goes to its initiative's file when the repo is listed and the initiative is a plain folder name;
// everything else goes to the global file.
async function logActivity(ctx: ControlContext, raw: Record<string, unknown>, result: ActResult) {
  const at = (ctx.now?.() ?? new Date()).toISOString();
  const story = typeof raw.storyId === "string" ? raw.storyId : null;
  const repo = raw.repo;
  const initiative = raw.initiative;
  let listed = false;
  try {
    listed = typeof repo === "string" && plainName(initiative) && ((await ctx.listedRepos?.()) ?? []).includes(repo);
  } catch {
    listed = false;
  }
  if (listed) {
    const entry: ActivityEntry = { at, who: "you", text: activityText(ctx, raw, result), story, initiative: initiative as string };
    // A person's action is a decision they made; approving a plan is the plan decision.
    const approved = raw.action === "approve" && result.ok;
    Object.assign(entry, { kind: approved ? "plan" : "action", by: "you", why: approved ? "you approved the plan at the gate" : result.ok ? "done from the Control Room" : result.error ?? "refused" });
    appendActivity(join(repo as string, ".harness", "initiatives", initiative as string), entry);
    return;
  }
  const file = ctx.activityFile ?? ACTIVITY_FILE;
  // A re-check is a decision the person made: the global line carries the score it found.
  const rechecked = raw.action === "recheck-compat" && result.ok && typeof repo === "string" && result.note && result.score !== undefined ? { name: basename(repo), score: result.score, why: result.note } : null;
  const line = {
    at,
    who: "you",
    ...(rechecked && { kind: "action", by: "you", text: `You re-checked ${rechecked.name}: ${rechecked.score}/100`, why: rechecked.why }),
    action: typeof raw.action === "string" ? raw.action : null,
    story,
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
      const data = parsed.data;
      result =
        data.action === "set-auto-confirm"
          ? await setAutoConfirm(data, ctx)
          : data.action === "update-plugin"
            ? await updatePlugin(data, ctx)
            : data.action === "fetch-plugin"
              ? await fetchPlugin(data, ctx)
              : data.action === "rerun-tests"
                ? await rerunTests(data, ctx)
                : data.action === "recheck-compat"
                  ? await recheckCompat(data, ctx)
                  : await HANDLERS[data.action](data, ctx);
    } catch (cause) {
      result = done(cause instanceof Error ? cause.message : String(cause), null);
    }
  }
  const raw = (input ?? {}) as Record<string, unknown>;
  await logActivity(ctx, raw, result);
  return result;
}
