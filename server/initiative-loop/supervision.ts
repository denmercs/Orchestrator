import { readFileSync, writeFileSync } from "node:fs";
import { storyKey } from "../factory-layout";
import { type LoopConfig } from "../../shared/initiative-loop";
import type { LoopHost } from "../../shared/loop-host";
import { codeEditedAfter, midTurnCheck, runEdits, toolRunningSince, type TimelineEntry } from "../../shared/stuck";
import { dirsIn, frontmatter, initiativeLoopState, initiativesDir, readStoryFiles, writeFrontmatter } from "../harness-layout";
import { prStatus } from "../pr-checks";
import { STEP_LABELS, readMarker, writeMarker, type LoopStep } from "../../shared/story-method";
import { ackOf } from "../stuck-carry";
import { testorchView } from "../testorch-view";
import { causeOf } from "../block-cause";
import { BLOCK_CAUSES, type BlockCause } from "../../shared/block-cause";
import { clearStuckTally, recover } from "../recovery";
import { activeBriefRuns, briefRuns, changedFiles, worktreeFingerprint } from "../turn-progress";
import { STUCK_CLEAR, nudgePrompt } from "../story-steps";
import { inHoldWindow } from "../usage-limit";
import type { PushTarget } from "../manager-push";
import { stepOf } from "../story-tree";
import { phaseAlertStory } from "../phase-acceptance";
import { recordDecision } from "../decision-log";
import { SUBAGENT_WAIT_MS, SUPERVISED, SUPERVISED_STEPS, LIMIT_GRACE_MS, type StoryFile, type Initiative, readText, phaseDirs, isCheckout, stateFile, block, hasOpenPr, gaveUp, isDeadSession, confirmGone } from "./common";
export { isDeadSession, confirmGone };
import { initiativeAt, readRegistry, adoptedSet, adopted, locateStory } from "./registry";
import { limitFor, startStep, advance, refreshLimits } from "./steps";
import { watchPr, recheckPrBlock } from "./pr";
import { reconcile } from "./turn-end";
import { checkAdvisor } from "../advisor";
import type { LoopContext } from "./context";
import { pruneStoryRecordsFrom } from "../story-record";

// Keeps an in-flight step moving when its session can't. A session that is gone, closed or errored
// gets a fresh one; a stalled one (a failed turn, or a turn that ended without the step's marker)
// gets a nudge. `recover` tallies each by cause; past maxRetries the story blocks for you.
// What `reopen` does for a located story; false when it was left alone. Runs inside the serial chain.
export async function reopenFound(ctx: LoopContext, found: ReturnType<typeof locateStory>): Promise<boolean> {
  const story = found?.story;
  if (!found || story?.meta.status !== "blocked" || !story.meta.blocked_from) return false;
  if (await adopted(ctx, found.init, story)) return false;
  const kind = story.meta.block_kind;
  if (kind === "step" && story.meta.step && story.meta.worktree) {
    const state = readText(stateFile(story.meta.worktree));
    if (state) writeFileSync(stateFile(story.meta.worktree), writeMarker(state, `${stepOf(story.meta.worktree, story.meta.step)}-running`), "utf8");
  }
  writeFrontmatter(story.path, {
    status: story.meta.blocked_from,
    blocked_reason: null,
    blocked_from: null,
    blocked_at: null,
    limit_recovered: null,
    block_kind: null,
    block_cause: null,
    waiting_on: null,
    stalled: null,
    paused_until: null,
    paused_for: null,
    cause_tally: null,
    backoff_until: null,
    stalled_cause: null,
    ...STUCK_CLEAR,
    ...(kind === "ci" ? { fix_attempts: null, fixed_sha: null } : {}),
  });
  return true;
}

export async function supervise(ctx: LoopContext, loopHost: LoopHost, config: LoopConfig, init: Initiative, phaseDir: string, story: StoryFile, owned?: Set<string>) {
  if (await adopted(ctx, init, story, owned)) return;
  const { meta } = story;
  // Its Implement turn was stopped on purpose while an advisor looks: no nudge, restart or mid-turn watch, only the advisor is checked.
  if (meta.advisor_agent) {
    await checkAdvisor(ctx, loopHost, story);
    return;
  }
  const step = stepOf(meta.worktree, meta.step) as LoopStep;
  if (!meta.worktree || !meta.agent || !SUPERVISED.has(meta.status ?? "") || !SUPERVISED_STEPS.has(step)) return;
  if (!isCheckout(meta.worktree)) {
    await worktreeGone(ctx, loopHost, config, init, phaseDir, story);
    return;
  }
  const state = readText(stateFile(meta.worktree));
  // Any other marker is the step's own answer, and reconcile acts on it.
  if (readMarker(state).marker !== `${step}-running`) return;
  // Stopped by the plan's usage limit: wait out the reset (and any hold), then nudge without counting a retry.
  const pausedUntil = Date.parse(meta.paused_until ?? "");
  const resuming = !Number.isNaN(pausedUntil);
  if (resuming && (Date.now() < pausedUntil || inHoldWindow(config.holdFrom, config.holdUntil, new Date()))) return;
  // A provider-error backoff that hasn't run out: nothing to do yet. Once it has, the restart runs below.
  const backoffUntil = Date.parse(meta.backoff_until ?? "");
  const backoffDue = !Number.isNaN(backoffUntil);
  if (backoffDue && Date.now() < backoffUntil) return;
  const session = await loopHost.refreshSession(meta.agent);
  // The host didn't answer: that says nothing about the session, so try again next tick.
  if (session === undefined) return;
  if (session?.status === "running" && session.activeTurn) {
    await midTurnWatch(ctx, loopHost, story, step, session.activeTurn, { init, phaseDir });
    return;
  }
  if (session?.status === "running" || session?.status === "initializing") return;
  const dead = isDeadSession(session);
  // One read isn't proof: the host can answer "no agent" or a stale record for a live one. Count a
  // death only once it is confirmed; otherwise leave the step alone and look again next tick.
  if (dead && !(await confirmGone(loopHost, meta.agent))) return;
  const waitedSince = Date.parse(meta.waiting_subagent_since ?? "");
  const waitedOut = !Number.isNaN(waitedSince) && Date.now() - waitedSince >= SUBAGENT_WAIT_MS;
  if (!dead && !meta.stalled && !resuming && !waitedOut && !backoffDue) return;
  // Its provider is at its plan limit (or still is, past an earlier pause): wait out the reset rather
  // than nudge or restart into it. Not a retry.
  const limit = await limitFor(ctx, loopHost, config, step, meta.worktree || null, init.root, init.slug);
  if (limit) {
    await recover(ctx, story, "usage-limit", { reason: "Its provider is at its usage limit.", kind: "step", limit });
    return;
  }
  const why = dead
    ? session?.lastError
      ? `Its session failed: ${session.lastError}.`
      : "Its session is gone."
    : meta.stalled ||
      (resuming ? "The usage limit has reset." : `It waited on a subagent for over ${SUBAGENT_WAIT_MS / 60_000} minutes.`);
  if (resuming && !dead) {
    writeFrontmatter(story.path, { paused_until: null, paused_for: null, stalled: null, stalled_cause: null });
    recordDecision(story, { kind: "note", text: `Loop resumed ${story.id}`, by: "policy", why: "the usage pause reset" });
    await loopHost.sendToStep(meta.agent, nudgePrompt(why));
    return;
  }
  // A failed turn names its own cause; a dead session is read from its last error; any other stall is idle.
  const stalledCause = BLOCK_CAUSES.find((item) => item === meta.stalled_cause);
  const cause: BlockCause = dead ? causeOf({ session: { status: session?.status, lastError: session?.lastError } }) : (stalledCause ?? "idle");
  // A provider error backs off before it restarts, so its stall stays until the backoff has run out.
  if (cause !== "provider-error" || backoffDue) {
    writeFrontmatter(story.path, { stalled: null, stalled_cause: null, paused_until: null, paused_for: null, waiting_subagent_since: null });
  }
  await recover(ctx, story, cause, { reason: why, blockReason: `${STEP_LABELS[step]}: ${why}`, kind: "step", loop: { init, phaseDir }, alive: !dead, dueBackoff: backoffDue });
}


// Reads a running turn's progress from disk (the brief logs since it started) and the timeline (a tool
// call still running). The first evidence is one nudge steered into the running turn, so it isn't
// interrupted; `recover` tallies each nudge by cause and blocks past the cap. A send that fails still counts.
export async function midTurnWatch(
  ctx: LoopContext,
  loopHost: LoopHost,
  story: StoryFile,
  step: LoopStep,
  turn: { turnId: string; startedAt: string | null },
  loop?: { init: Initiative; phaseDir: string },
) {
  const { meta } = story;
  if (!meta.worktree || !meta.agent) return;
  // A new turn starts the mid-turn fields over.
  if (meta.mid_turn !== turn.turnId) {
    writeFrontmatter(story.path, { mid_turn: turn.turnId, mid_fingerprint: null, mid_changed: null, mid_nudged: null });
  }
  const carried = meta.mid_turn === turn.turnId;
  let seen = ctx.turnSeen.get(meta.agent);
  if (seen?.turnId !== turn.turnId) ctx.turnSeen.set(meta.agent, (seen = { turnId: turn.turnId, at: Date.now() }));
  const startedMs = Date.parse(turn.startedAt ?? "");
  const turnStart = Number.isNaN(startedMs) ? seen.at : startedMs;
  // After the nudge, only runs made since it count as evidence again.
  const nudgedMs = carried ? Date.parse(meta.mid_nudged ?? "") : Number.NaN;
  const since = Number.isNaN(nudgedMs) ? turnStart : Math.max(turnStart, nudgedMs);
  const logged = briefRuns(meta.worktree, step, since);
  // Each run carries whether code or tests changed on disk since the run before it (or the window start).
  const files = logged.length > 0 ? changedFiles(meta.worktree) : [];
  const runs = runEdits(logged, files, since);
  const subagents = meta.cycles === "subagents";
  const now = Date.now();
  // Only Implement judges idleness, so only it pays for the git work.
  const idleWatch = step === "implement" && !subagents;
  const fingerprint = idleWatch ? worktreeFingerprint(meta.worktree) : null;
  const testRunning = idleWatch && activeBriefRuns(meta.worktree, step, now).length > 0;
  const toolRunningSinceMs = idleWatch ? await runningToolSince(loopHost, meta.agent, turn.turnId) : null;
  const lastRunMs = logged.length > 0 ? logged[logged.length - 1].mtimeMs : null;
  const codeSinceLastRun = lastRunMs !== null && codeEditedAfter(files, lastRunMs);
  const stored = { fingerprint: carried ? meta.mid_fingerprint || null : null, changed: carried ? meta.mid_changed || null : null };
  const { mid, evidence, signal, progressed, interrupt } = midTurnCheck({
    runs, codeSinceLastRun, fingerprint, now, mid: stored, step, subagents, testRunning, lastRunMs, toolRunningSinceMs, ack: ackOf(meta), testorch: testorchView(meta.worktree),
  });
  if (mid.fingerprint !== stored.fingerprint || mid.changed !== stored.changed) {
    writeFrontmatter(story.path, { mid_fingerprint: mid.fingerprint, mid_changed: mid.changed });
  }
  // Progress after a nudge starts the spell over.
  if (progressed) {
    if (meta.mid_nudged) writeFrontmatter(story.path, { mid_nudged: null });
    clearStuckTally(story);
    return;
  }
  if (!evidence) return;
  // Idleness is judged again from the nudge, not from the stale edit time.
  const nudgedAt = new Date().toISOString();
  writeFrontmatter(story.path, { mid_nudged: nudgedAt, mid_changed: nudgedAt });
  // The tally decides: a nudge (steered in, or interrupting a call a steer can't reach) or, past the cap, a block.
  await recover(ctx, story, signal ? causeOf({ signal }) : "idle", {
    reason: `You look stuck: ${evidence}.`,
    blockReason: `stuck: ${evidence}`,
    kind: "stuck",
    signal: signal ?? undefined,
    turn: interrupt ? "long-run" : "mid-turn",
    loop,
  });
  // A blocked story's running turn is stopped too.
  if (frontmatter(readFileSync(story.path, "utf8")).status === "blocked") {
    await loopHost
      .sendToStep(meta.agent, `The loop blocked this story as stuck: ${evidence}; stop and wait.`, { activeTurnBehavior: "interrupt" })
      .catch(() => undefined);
  }
}

// When the oldest tool call running in the agent's turn started, from the timeline's tail. Null when
// none is running, or Paseo didn't answer, so missing data never counts against the step.
export async function runningToolSince(loopHost: LoopHost, agent: string, turnId: string): Promise<number | null> {
  try {
    const page = await loopHost.timelineTail(agent, { limit: 50 });
    if (!page || page.error) return null;
    return toolRunningSince(page.entries as readonly TimelineEntry[], turnId);
  } catch {
    return null;
  }
}

// A story's worktree was removed mid-step, so there is nothing to resume. Its work went somewhere,
// usually a PR opened and merged outside the loop: hand an open or merged PR to the PR watcher so
// the story stops holding a slot. A closed PR blocks it for you. No PR counts as a retry, since gh
// being down looks the same, and blocks it past maxRetries.
export async function worktreeGone(ctx: LoopContext, loopHost: LoopHost, config: LoopConfig, init: Initiative, phaseDir: string, story: StoryFile) {
  const { meta } = story;
  const pr = meta.branch ? await prStatus(init.root, meta.branch) : null;
  if (pr?.state === "closed") {
    block(story, `Its worktree is gone and PR #${pr.number} was closed without merging.`, "paused", "pr");
    return;
  }
  if (!pr) {
    const why = `Its worktree is gone and ${meta.branch || "its branch"} has no PR.`;
    await recover(ctx, story, "session-died", { reason: why, kind: "pr", recheck: true });
    return;
  }
  writeFrontmatter(story.path, { status: "pr-open", step: "pr", round: 1, cycle: null, agent: null, cause_tally: null, pr: pr.number, ci: "pending" });
  const fresh = readStoryFiles(phaseDir).find((item) => item.id === story.id) ?? story;
  await watchPr(ctx, loopHost, config, init, phaseDir, fresh);
}

// A story the loop gave up on while its step's provider was hitting its plan limit: those attempts
// went into the wall, so it goes back to its step as a pause and resumes after the reset. A block
// from well before the limit began (30 minutes' grace) had another cause and stays. `since` is when
// this process first saw the limit, so after a restart only blocks from then on are recovered. Each
// story is recovered once per limit (limit_recovered), so a long weekly limit can't loop it.
export async function recoverLimitBlock(ctx: LoopContext, loopHost: LoopHost, config: LoopConfig, init: Initiative, story: StoryFile) {
  const { meta } = story;
  const step = stepOf(meta.worktree, meta.step) as LoopStep;
  if (meta.status !== "blocked" || !gaveUp(meta) || !SUPERVISED_STEPS.has(step)) return false;
  const blockedAt = Date.parse(meta.blocked_at ?? "");
  const limit = Number.isNaN(blockedAt) ? null : await limitFor(ctx, loopHost, config, step, meta.worktree || null, init.root, init.slug);
  if (!limit || blockedAt < limit.since - LIMIT_GRACE_MS) return false;
  // Once per limit episode: a story that blocks again in the same one is broken, not caught by it.
  const episode = new Date(limit.since).toISOString();
  if (meta.limit_recovered === episode) return false;
  writeFrontmatter(story.path, {
    limit_recovered: episode,
    status: meta.blocked_from ?? null,
    blocked_reason: null,
    blocked_from: null,
    blocked_at: null,
    block_kind: null,
    block_cause: null,
    cause_tally: null,
    stalled: null,
    stalled_cause: null,
    paused_until: limit.until.toISOString(),
    paused_for: limit.provider,
  });
  recordDecision(story, { kind: "note", text: `Loop paused ${story.id} (usage limit)`, by: "policy", why: "the agent hit its usage limit" });
  return true;
}

// Everything the loop does for one initiative on a tick: PRs, in-flight steps, then free slots.
export async function sweep(ctx: LoopContext, loopHost: LoopHost, config: LoopConfig, init: Initiative) {
  // A story a factory slice names belongs to the factory tick: one owner per story.
  const owned = await adoptedSet(ctx, init);
  for (const phaseDir of phaseDirs(init)) {
    for (const story of readStoryFiles(phaseDir)) {
      if (owned.has(storyKey(story.path))) continue;
      try {
        if (story.meta.status === "pr-open") await watchPr(ctx, loopHost, config, init, phaseDir, story);
        else if (story.meta.status === "blocked" && story.meta.block_kind === "pr" && story.meta.pr) {
          await recheckPrBlock(ctx, loopHost, config, init, phaseDir, story);
        } else if (initiativeLoopState(init.dir) === "on") {
          await reconcile(ctx, loopHost, config, init, phaseDir, story, false);
          let fresh = readStoryFiles(phaseDir).find((item) => item.id === story.id);
          if (fresh && (await recoverLimitBlock(ctx, loopHost, config, init, fresh))) {
            fresh = readStoryFiles(phaseDir).find((item) => item.id === story.id);
          }
          if (fresh) await supervise(ctx, loopHost, config, init, phaseDir, fresh, owned);
        }
      } catch (error) {
        console.warn("orchestrator: initiative loop", init.slug, story.id, error);
      }
    }
  }
  return advance(ctx, loopHost, config, init, owned);
}

const warnedMissingInitiatives = new Set<string>();

// One tick: sweep every started initiative, then tell the managers. Resume on a manager pause runs it too.
export function tick(ctx: LoopContext) {
  const loopHost = ctx.host;
  if (!loopHost) return Promise.resolve();
  return ctx.serial(async () => {
    const config = await ctx.readConfig();
    await refreshLimits(ctx, loopHost);
    await pruneStoryRecordsFrom(ctx.storyRecord, new Date());
    const swept: Initiative[] = [];
    for (const root of readRegistry(ctx.registryFile)) {
      for (const slug of dirsIn(initiativesDir(root))) {
        try {
          const init = initiativeAt(root, slug);
          if (initiativeLoopState(init.dir) === "off" && !hasOpenPr(init)) continue;
          swept.push(init);
          await sweep(ctx, loopHost, config, init);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (message.includes("is not an initiative")) {
            const key = `${root}:${slug}`;
            if (!warnedMissingInitiatives.has(key)) {
              warnedMissingInitiatives.add(key);
              console.warn(`orchestrator: skipping stale initiative entry ${root} ${slug}: ${message}`);
            }
            continue;
          }
          console.warn("orchestrator: initiative loop tick", root, slug, error);
        }
      }
    }
    if (ctx.managerPush && config.managerPush !== false) {
      // The stories as the sweep left them, minus the factory's own (the factory tick tells the manager about those).
      // The push runs off the chain: a slow or failing send never holds this tick or the next.
      try {
        const targets: PushTarget[] = [];
        for (const init of swept) {
          // One unreadable initiative doesn't keep the others' events from their managers.
          try {
            const owned = await adoptedSet(ctx, init);
            const stories = phaseDirs(init).flatMap((dir) => readStoryFiles(dir)).filter((story) => !owned.has(storyKey(story.path)));
            targets.push({ root: init.root, slug: init.slug, stories });
          } catch (error) {
            console.warn("orchestrator: manager push skipped an initiative", init.root, init.slug, error);
          }
        }
        void ctx.managerPush.schedule(loopHost, targets);
      } catch (error) {
        console.warn("orchestrator: manager push", error);
      }
    }
    scheduleAlerts(ctx, swept);
  });
}

// The alerts pass over every swept story (the factory's own included: a story that needs the person alerts wherever it lives).
// Like the Manager push it runs off the chain, so a slow or failing send never holds a tick.
function scheduleAlerts(ctx: LoopContext, swept: Initiative[]) {
  if (!ctx.alerts) return;
  try {
    const { alerts, link, targets: repoTargets } = ctx.alerts;
    const targets = swept.map((init) => ({
      slug: init.slug,
      stories: phaseDirs(init).flatMap((dir) => {
        const blocked = phaseAlertStory(dir);
        return blocked ? [...readStoryFiles(dir), blocked] : readStoryFiles(dir);
      }),
      link: (story: { id: string }) => link(init.root, init.slug, story.id),
    }));
    // The swept repos' breach events (each repo once); absent, the pass sends story alerts only.
    const repos = [...new Set(swept.map((init) => init.root))];
    const breaches = repoTargets ? async () => (await Promise.all(repos.map((repo) => repoTargets(repo)))).flat() : undefined;
    void alerts.schedule(targets, breaches);
  } catch (error) {
    console.warn("orchestrator: alerts", error);
  }
}

// The tick: the supervision share of the public object.
export function supervisionMethods(ctx: LoopContext) {
  return {
    tick() {
      return tick(ctx);
    },
  };
}
