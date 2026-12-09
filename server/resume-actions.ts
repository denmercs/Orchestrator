import type { StuckSignal } from "../shared/stuck";
import type { GatePort, GateResult, StoryRef } from "./gate-actions";

// Resume actions (see CONTEXT.md, "Resume agent"): carry on a story the stuck check blocked, from
// outside its session. Everything outside this file reaches it through GatePort.

// What the person would call each signal, for the message to the agent.
export const PLAIN_SIGNAL: Record<StuckSignal, string> = {
  idle: "no edits for a while",
  "fail-tests": "repeated failing test runs",
  ceremony: "a run of ceremony commands",
  "mid-idle": "no edits mid-turn",
  "mid-fail": "repeated failing test runs mid-turn",
  "long-run": "a command that ran over an hour",
};

export const RESUME_STUCK_MESSAGE = (signal: StuckSignal | null) =>
  `The stuck check fired on normal test iteration${signal ? ` (${PLAIN_SIGNAL[signal]})` : ""}, not a real block. ` +
  "Carry on from `.harness/state.md` and write the step's marker when you finish.";

export const RESUME_PAUSED_MESSAGE =
  "The usage limit has reset. Carry on from `.harness/state.md` and write the step's marker when you finish.";

const refuse = (error: string): GateResult => ({ ok: false, error, agentId: null });

// What resume-paused needs from outside the port: whether Paseo is connected, whether now is inside the
// hold window, whether the person already confirmed overriding it, and how to say "Not connected".
export type PausedOptions = { connected: () => Promise<boolean>; holdWindow: boolean; confirmed: boolean; notConnected: string };

export function createResumeActions(port: GatePort) {
  return {
    // Resume now: clears a usage pause whose reset has passed, then wakes the agent. A story that never
    // started is only cleared (the loop starts it); inside the hold window the person confirms first.
    // `confirm` is true when the hold window needs a yes before anything runs.
    async resumePaused(ref: StoryRef, options: PausedOptions): Promise<GateResult & { confirm: boolean }> {
      const refused = (error: string) => ({ ...refuse(error), confirm: false });
      const story = await port.story(ref);
      if (!story) return refused(`${ref.storyId} is not on that board.`);
      if (await port.adopted?.(ref)) return refused(`${ref.storyId} belongs to a factory slice; ask the manager.`);
      const until = Date.parse(story.pausedUntil ?? "");
      if (Number.isNaN(until)) return refused(`${ref.storyId} isn't paused.`);
      if (Date.now() < until) return refused(`${ref.storyId}'s usage pause hasn't reset yet.`);
      if (options.holdWindow && !options.confirmed) return { ...refuse("confirm"), confirm: true };
      if (story.status === "todo") {
        const cleared = await port.clearPause(ref);
        return cleared.error ? refused(cleared.error) : { ok: true, error: null, agentId: null, confirm: false };
      }
      if (!(await options.connected())) return refused(options.notConnected);
      const agent = story.agent;
      if (!agent || (await port.session(agent)) !== "open") {
        return { ...(await port.retryStep(ref, { paused: true })), confirm: false };
      }
      if (await port.running?.(agent)) return refused(`${ref.storyId} is running`);
      const cleared = await port.clearPause(ref);
      if (cleared.error) return refused(cleared.error);
      try {
        await port.send(agent, RESUME_PAUSED_MESSAGE);
      } catch (cause) {
        const why = cause instanceof Error ? cause.message : String(cause);
        return { ok: false, error: `${ref.storyId} is resumed, but its session didn't get the message: ${why}`, agentId: agent, confirm: false };
      }
      return { ok: true, error: null, agentId: agent, confirm: false };
    },

    // An open session is reopened, acknowledged and messaged; an ended one gets a fresh step carrying the ack.
    async resumeStuck(ref: StoryRef): Promise<GateResult> {
      const story = await port.story(ref);
      if (!story) return refuse(`${ref.storyId} is not on that board.`);
      if (story.status !== "blocked") return refuse(`${ref.storyId} is now ${story.status}, not blocked`);
      if (story.blockKind !== "stuck") return refuse(`${ref.storyId} is blocked on ${story.blockKind || "something else"}, not stuck`);
      if (await port.adopted?.(ref)) return refuse(`${ref.storyId} belongs to a factory slice; ask the manager.`);
      const agent = story.agent;
      if (!agent || (await port.session(agent)) !== "open") {
        return port.retryStep(ref, { stuckAck: story.stuckSignal ?? null });
      }
      const resumed = await port.resumeStuck(ref);
      if (resumed.error) return refuse(resumed.error);
      try {
        await port.send(agent, RESUME_STUCK_MESSAGE(resumed.signal));
      } catch (cause) {
        const why = cause instanceof Error ? cause.message : String(cause);
        return { ok: false, error: `${ref.storyId} is resumed, but its session didn't get the message: ${why}`, agentId: agent };
      }
      return { ok: true, error: null, agentId: agent };
    },
  };
}
