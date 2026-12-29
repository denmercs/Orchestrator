import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { GateAction } from "../shared/gates";
import type { ActResult } from "./context-watch";
import type { BlockKind } from "./initiative-loop";
import type { LoopHost } from "../shared/loop-host";
import type { StuckSignal } from "../shared/stuck";
import { paseoLoopHost } from "./loop-host-paseo";

// Gate actions (see CONTEXT.md, "Gate action"): the rules for acting on a story's gate from outside
// its session. Everything outside this file reaches it through GatePort.

export const APPROVE_MESSAGE = "Approved. Go ahead.";
export const NUDGE_MESSAGE = "You look stuck: say what's blocking you, or take a different approach.";
export const RETRY_MESSAGE =
  "The block on this step is cleared. Carry on from `.harness/state.md` and write the step's marker when you finish.";

export const CONTINUE_MESSAGE =
  "The cost cap was raised. Carry on from `.harness/state.md` and write the step's marker when you finish.";

export type GateResult = { ok: boolean; error: string | null; agentId: string | null };

// What a gate action needs to know about a story. `blockKind` is absent or null for a block that
// predates block kinds, and for a permission wait.
export type GateStory = {
  status: string;
  agent: string | null;
  waitingOn: string | null;
  title?: string | null;
  blockKind?: BlockKind | null;
  // The stuck signal that blocked the story, when it was a stuck block that recorded one.
  stuckSignal?: StuckSignal | null;
  // The usage pause's reset time, while the story carries one.
  pausedUntil?: string | null;
  // Why the story is blocked, as written to its block reason.
  blockedReason?: string | null;
  // The PR number, branch and base as written in the story's frontmatter, for the merge and conflict confirms.
  pr?: string | null;
  branch?: string | null;
  base?: string | null;
};

export type StoryRef = { board: string; storyId: string };

// An agent's session as a gate action sees it: `open` takes messages, `ended` (closed or errored) can
// only be started fresh, null is unknown or archived.
export type AgentSession = "open" | "ended" | null;

export type GatePort = {
  // The story on that board, or null when it isn't there.
  story(ref: StoryRef): Promise<GateStory | null>;
  session(agentId: string): Promise<AgentSession>;
  send(agentId: string, text: string): Promise<void>;
  // Whether the agent's session is in the middle of a turn. Absent, none is.
  running?(agentId: string): Promise<boolean>;
  // Start fresh on the agent; `agentId` in the result is the new session.
  startFresh(agentId: string): Promise<GateResult>;
  // Back to `blocked_from`, with the block fields cleared.
  reopen(ref: StoryRef): Promise<void>;
  // The loop starts the story's step again in a fresh session; `agentId` in the result is that session.
  // `stuckAck` carries an acknowledged stuck signal onto the new step; `paused` lets it start a story whose usage pause has passed.
  // `capUsd` is the cap a cost-cap block takes on, instead of "+ base cap".
  retryStep(
    ref: StoryRef,
    options?: { stuckAck?: StuckSignal | null; stuckOnly?: boolean; paused?: boolean; capUsd?: number },
  ): Promise<GateResult>;
  // Resume agent on a stuck block: reopens it and acknowledges the signal that blocked it.
  resumeStuck(ref: StoryRef): Promise<{ error: string | null; signal: StuckSignal | null }>;
  // Resume now: clears a usage pause whose reset has passed.
  clearPause(ref: StoryRef): Promise<{ error: string | null }>;
  // The story's PR number while that PR is closed; null when it isn't closed, or there is none.
  closedPr(ref: StoryRef): Promise<number | null>;
  // Raise a cost-cap block's cap to `usd` and reopen it; refuses a cap at or below spend and a story off a cost cap.
  raiseCapTo(ref: StoryRef, usd: number): Promise<{ error: string | null }>;
  // The story's cap and the base cap; null when the story or the cost reads are missing.
  capInfo(ref: StoryRef): Promise<{ capUsd: number; baseUsd: number } | null>;
  // A story at the review round limit: its round, the limit now and its open blocking findings; null when the story is missing.
  roundInfo(ref: StoryRef): Promise<{ round: number; limit: number; findings: string[] } | null>;
  // Grant one more review round: the loop starts Implement for the next one. Refuses a story not at the limit.
  grantRound(ref: StoryRef): Promise<{ error: string | null }>;
  // The open PR's number, url, head and CI state for the merge confirm; null when there is no PR to read.
  mergeInfo(ref: StoryRef): Promise<{ pr: number; url: string; headSha: string; ci: string; verify: string | null } | null>;
  // Merge the PR at the head the person confirmed; refuses a moved head, a PR that isn't green and a story with no open PR.
  merge(ref: StoryRef, headSha: string): Promise<{ error: string | null }>;
  // Clear the story's Verify record (and a Verify block) so a fresh run starts at the current head; refuses while one runs.
  rerunVerify(ref: StoryRef): Promise<{ error: string | null }>;
  // Pull the PR head and start a second Review on it; refuses while one runs.
  recheckSecondReview(ref: StoryRef): Promise<{ agentId: string | null; error: string | null }>;
  // Start a conflict fixer agent on a conflict-blocked story.
  fixConflicts(ref: StoryRef): Promise<{ agentId: string | null; error: string | null }>;
  // Leave stopped: the block becomes cost-cap-left, so it leaves Needs you.
  leaveStopped(ref: StoryRef): Promise<void>;
  // Whether the story's step marker in state.md is still `<step>-running`.
  stepRunning(ref: StoryRef): Promise<boolean>;
  // Whether a factory slice names the story: the tick owns it, so no gate action acts on it. Absent, none does.
  adopted?(ref: StoryRef): Promise<boolean>;
};

// The gate each action belongs to: the status the story must still be at, and how a refusal names it.
const GATE_OF: Record<GateAction, { status: string; name: string }> = {
  approve: { status: "awaiting-approval", name: "awaiting approval" },
  changes: { status: "awaiting-approval", name: "awaiting approval" },
  nudge: { status: "blocked", name: "blocked" },
  restart: { status: "blocked", name: "blocked" },
  retry: { status: "blocked", name: "blocked" },
  continue: { status: "blocked", name: "blocked" },
  leave: { status: "blocked", name: "blocked" },
};

// Blocks with no agent to wake: reopening is enough, and the loop picks the story up again.
const REOPEN_ONLY: ReadonlySet<BlockKind> = new Set(["start", "pr", "ci"]);

const isCostCap = (story: GateStory) => story.blockKind === "cost-cap" || story.blockKind === "cost-cap-left";

const refuse = (error: string): GateResult => ({ ok: false, error, agentId: null });

export function createGateActions(port: GatePort) {
  // Retry a blocked story by its block kind: reopen only, or wake its agent (a message to an open
  // session, the loop's fresh step for an ended or unknown one).
  async function retry(ref: StoryRef, story: GateStory): Promise<GateResult> {
    // A PR block whose PR is still closed would only block again on the next tick.
    if (story.blockKind === "pr") {
      const closed = await port.closedPr(ref);
      if (closed !== null) return refuse(`PR #${closed} is still closed; reopen it on GitHub, then retry ${ref.storyId}.`);
    }
    if ((story.blockKind && REOPEN_ONLY.has(story.blockKind)) || !story.agent) {
      await port.reopen(ref);
      return { ok: true, error: null, agentId: null };
    }
    if ((await port.session(story.agent)) !== "open") return port.retryStep(ref);
    if (story.waitingOn === "permission") {
      return refuse(`${ref.storyId} is waiting on a permission; answer it in the session.`);
    }
    // Reopen first: it sets the step's marker back to running before the agent can write its own.
    await port.reopen(ref);
    try {
      await port.send(story.agent, RETRY_MESSAGE);
    } catch (cause) {
      const why = cause instanceof Error ? cause.message : String(cause);
      return { ok: false, error: `${ref.storyId} is unblocked, but its session didn't get the retry message: ${why}`, agentId: story.agent };
    }
    return { ok: true, error: null, agentId: story.agent };
  }

  // Raise the cap, then wake the agent only if its step never finished: a message to an open session,
  // the loop's fresh step for an ended one. A marker that is already done is left for the tick to act on.
  async function continueCapped(ref: StoryRef, story: GateStory, usd: number): Promise<GateResult> {
    const running = await port.stepRunning(ref);
    // An ended session starts a fresh step, and retryStep raises the cap itself: raiseCap would reopen the
    // story and leave retryStep nothing blocked to start.
    if (running && story.agent && (await port.session(story.agent)) !== "open") return port.retryStep(ref, { capUsd: usd });
    const raised = await port.raiseCapTo(ref, usd);
    if (raised.error) return refuse(raised.error);
    if (!running || !story.agent) return { ok: true, error: null, agentId: null };
    try {
      await port.send(story.agent, CONTINUE_MESSAGE);
    } catch (cause) {
      const why = cause instanceof Error ? cause.message : String(cause);
      return { ok: false, error: `${ref.storyId}'s cap is raised, but its session didn't get the continue message: ${why}`, agentId: story.agent };
    }
    return { ok: true, error: null, agentId: story.agent };
  }

  return {
    continueCapped,
    async act({ board, storyId, action }: StoryRef & { action: GateAction }): Promise<GateResult> {
      const story = await port.story({ board, storyId });
      if (!story) return refuse(`${storyId} is not on that board.`);
      const gate = GATE_OF[action];
      if (story.status !== gate.status) return refuse(`${storyId} is now ${story.status}, not ${gate.name}.`);
      if (await port.adopted?.({ board, storyId })) return refuse(`${storyId} belongs to a factory slice; ask the manager.`);
      const ref = { board, storyId };
      if (action === "continue" || action === "leave" || (action === "retry" && isCostCap(story))) {
        if (!isCostCap(story) || (action === "leave" && story.blockKind !== "cost-cap")) {
          return refuse(`${storyId} is not blocked on a cost cap.`);
        }
        if (action === "leave") {
          await port.leaveStopped(ref);
          return { ok: true, error: null, agentId: null };
        }
        const info = await port.capInfo(ref);
        if (!info) return refuse(`${storyId} is not blocked on a cost cap.`);
        return continueCapped(ref, story, info.capUsd + info.baseUsd);
      }
      if (action === "retry") return retry(ref, story);
      if (story.waitingOn === "permission") {
        return refuse(`${storyId} is waiting on a permission; answer it in the session.`);
      }
      const agentId = story.agent;
      const session = agentId ? await port.session(agentId) : null;
      // Start fresh can carry on from an ended session; a message can't reach one.
      const live = session === "open" || (session === "ended" && action === "restart");
      if (!agentId || !live) return refuse(`${storyId} has no live agent.`);
      // biome-ignore lint/nursery/useExhaustiveSwitchCases: retry, continue and leave return above; TypeScript narrows `action` to these four and rejects the extra cases
      switch (action) {
        case "approve":
          await port.send(agentId, APPROVE_MESSAGE);
          return { ok: true, error: null, agentId };
        case "changes":
          return { ok: true, error: null, agentId };
        case "nudge":
          await port.send(agentId, NUDGE_MESSAGE);
          await port.reopen({ board, storyId });
          return { ok: true, error: null, agentId };
        case "restart": {
          // The fresh adapter's own refusals (e.g. a turn still running) pass through unchanged.
          const fresh = await port.startFresh(agentId);
          if (!fresh.ok) return fresh;
          await port.reopen({ board, storyId });
          return fresh;
        }
      }
    },
  };
}

type PaseoApi = PluginHandlerContext["paseo"];

// The pieces of the initiative loop and the context watch the real port uses.
type LoopFiles = {
  gateStory(ref: { repo: string; initiative: string; storyId: string }): Promise<GateStory | null>;
  reopen(ref: { repo: string; initiative: string; storyId: string }): Promise<void>;
  retryStep(
    host: LoopHost,
    ref: { repo: string; initiative: string; storyId: string },
    options?: { stuckAck?: StuckSignal | null; stuckOnly?: boolean; paused?: boolean; capUsd?: number },
  ): Promise<GateResult>;
  resumeStuck(ref: { repo: string; initiative: string; storyId: string }): Promise<{ error: string | null; signal: StuckSignal | null }>;
  clearPause(ref: { repo: string; initiative: string; storyId: string }): Promise<{ error: string | null }>;
  closedPr(ref: { repo: string; initiative: string; storyId: string }): Promise<number | null>;
  raiseCapTo(ref: { repo: string; initiative: string; storyId: string }, usd: number): Promise<{ error: string | null }>;
  capInfo(ref: { repo: string; initiative: string; storyId: string }): Promise<{ capUsd: number; baseUsd: number } | null>;
  roundInfo(ref: { repo: string; initiative: string; storyId: string }): Promise<{ round: number; limit: number; findings: string[] } | null>;
  grantRound(host: LoopHost, ref: { repo: string; initiative: string; storyId: string }): Promise<{ error: string | null }>;
  mergeInfo(ref: { repo: string; initiative: string; storyId: string }): Promise<{ pr: number; url: string; headSha: string; ci: string; verify: string | null } | null>;
  mergeStory(ref: { repo: string; initiative: string; storyId: string }, headSha: string): Promise<{ ok: boolean; error: string | null }>;
  rerunVerify(ref: { repo: string; initiative: string; storyId: string }): Promise<{ error: string | null }>;
  recheckSecondReview(ref: { repo: string; initiative: string; storyId: string }): Promise<{ agentId: string | null; error: string | null }>;
  fixConflicts(host: LoopHost, ref: { repo: string; initiative: string; storyId: string }): Promise<{ agentId: string | null; error: string | null }>;
  leaveStopped(ref: { repo: string; initiative: string; storyId: string }): Promise<void>;
  stepRunning(ref: { repo: string; initiative: string; storyId: string }): Promise<boolean>;
  adopted(ref: { repo: string; initiative: string; storyId: string }): Promise<boolean>;
};
type FreshAct = { act(input: { agentId: string; action: "fresh" }): Promise<ActResult> };

// The board key is `repo + "\n" + initiative` (boardKey); null when it doesn't split.
function splitBoard(board: string): { repo: string; initiative: string } | null {
  const at = board.indexOf("\n");
  if (at <= 0 || at === board.length - 1) return null;
  return { repo: board.slice(0, at), initiative: board.slice(at + 1) };
}

// The real port. Restart calls the context watch directly, never through the loop's serial chain:
// the fresh adapter's handOver queues on that chain.
export function loopGatePort(loop: LoopFiles, paseo: PaseoApi, contextWatch: FreshAct): GatePort {
  return {
    async story({ board, storyId }) {
      const split = splitBoard(board);
      return split ? loop.gateStory({ ...split, storyId }) : null;
    },
    async session(agentId) {
      try {
        const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
        if (!agent || agent.archivedAt) return null;
        return agent.status === "closed" || agent.status === "error" ? "ended" : "open";
      } catch {
        return null;
      }
    },
    async send(agentId, text) {
      await paseo.agents.ref(agentId).send(text);
    },
    async running(agentId) {
      try {
        return (await paseo.agents.ref(agentId).refresh())?.agent?.status === "running";
      } catch {
        return false;
      }
    },
    async startFresh(agentId) {
      const { ok, error, agentId: next } = await contextWatch.act({ agentId, action: "fresh" });
      return { ok, error, agentId: next };
    },
    async reopen({ board, storyId }) {
      const split = splitBoard(board);
      if (split) await loop.reopen({ ...split, storyId });
    },
    async retryStep({ board, storyId }, options) {
      const split = splitBoard(board);
      return split ? loop.retryStep(paseoLoopHost(paseo), { ...split, storyId }, options) : refuse(`${storyId} is not on that board.`);
    },
    async resumeStuck({ board, storyId }) {
      const split = splitBoard(board);
      return split ? loop.resumeStuck({ ...split, storyId }) : { error: `${storyId} is not on that board.`, signal: null };
    },
    async clearPause({ board, storyId }) {
      const split = splitBoard(board);
      return split ? loop.clearPause({ ...split, storyId }) : { error: `${storyId} is not on that board.` };
    },
    async closedPr({ board, storyId }) {
      const split = splitBoard(board);
      return split ? loop.closedPr({ ...split, storyId }) : null;
    },
    async raiseCapTo({ board, storyId }, usd) {
      const split = splitBoard(board);
      return split ? loop.raiseCapTo({ ...split, storyId }, usd) : { error: `${storyId} is not on that board.` };
    },
    async capInfo({ board, storyId }) {
      const split = splitBoard(board);
      return split ? loop.capInfo({ ...split, storyId }) : null;
    },
    async roundInfo({ board, storyId }) {
      const split = splitBoard(board);
      return split ? loop.roundInfo({ ...split, storyId }) : null;
    },
    async grantRound({ board, storyId }) {
      const split = splitBoard(board);
      return split ? loop.grantRound(paseoLoopHost(paseo), { ...split, storyId }) : { error: `${storyId} is not on that board.` };
    },
    async mergeInfo({ board, storyId }) {
      const split = splitBoard(board);
      return split ? loop.mergeInfo({ ...split, storyId }) : null;
    },
    async merge({ board, storyId }, headSha) {
      const split = splitBoard(board);
      if (!split) return { error: `${storyId} is not on that board.` };
      const result = await loop.mergeStory({ ...split, storyId }, headSha);
      return { error: result.ok ? null : (result.error ?? "refused") };
    },
    async recheckSecondReview({ board, storyId }) {
      const split = splitBoard(board);
      return split ? loop.recheckSecondReview({ ...split, storyId }) : { agentId: null, error: `${storyId} is not on that board.` };
    },
    async rerunVerify({ board, storyId }) {
      const split = splitBoard(board);
      return split ? loop.rerunVerify({ ...split, storyId }) : { error: `${storyId} is not on that board.` };
    },
    async fixConflicts({ board, storyId }) {
      const split = splitBoard(board);
      return split ? loop.fixConflicts(paseoLoopHost(paseo), { ...split, storyId }) : { agentId: null, error: `${storyId} is not on that board.` };
    },
    async leaveStopped({ board, storyId }) {
      const split = splitBoard(board);
      if (split) await loop.leaveStopped({ ...split, storyId });
    },
    async stepRunning({ board, storyId }) {
      const split = splitBoard(board);
      return split ? loop.stepRunning({ ...split, storyId }) : false;
    },
    async adopted({ board, storyId }) {
      const split = splitBoard(board);
      return split ? loop.adopted({ ...split, storyId }) : false;
    },
  };
}
