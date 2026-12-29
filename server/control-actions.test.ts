import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { boardKey } from "../shared/gates";
import { dispatch, pluginOnlyContext } from "./control-actions";
import { startRerun, type RerunRegistry } from "./coverage-snapshot";
import type { GatePort, GateStory } from "./gate-actions";
import type { LoopControlPort } from "./loop-control-actions";

const BOARD = boardKey({ repo: "/r", initiative: "init" });
const ref = { repo: "/r", initiative: "init", storyId: "V1" };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "control-actions-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// A fake GatePort over one story; every call is recorded so a test can say what ran.
function setup(
  story: GateStory | null,
  connected = true,
  options: { session?: "open" | "ended"; running?: boolean; raiseError?: string | null; autoCap?: boolean; autoRound?: boolean; grantError?: string | null; mergeError?: string | null; mergeHead?: string; rerunError?: string | null; secondError?: string | null; mergeVerify?: string | null } = {},
) {
  const calls: string[] = [];
  const boards: string[] = [];
  const port = {
    story: async (r: { board: string }) => {
      boards.push(r.board);
      return story;
    },
    session: async () => options.session ?? "open",
    send: async (_id: string, text: string) => void calls.push(`send:${text}`),
    startFresh: async () => ({ ok: true, error: null, agentId: "a2" }),
    reopen: async (r: { storyId: string }) => void calls.push(`reopen:${r.storyId}`),
    retryStep: async (_r: unknown, o?: { capUsd?: number }) => {
      calls.push(`retryStep:${o?.capUsd}`);
      return { ok: true, error: null, agentId: "a2" };
    },
    raiseCapTo: async (_r: unknown, usd: number) => {
      calls.push(`raiseCapTo:${usd}`);
      return { error: options.raiseError ?? null };
    },
    capInfo: async () => ({ capUsd: 10, baseUsd: 5 }),
    roundInfo: async () => ({ round: 3, limit: 3, findings: ["Null check missing in parse()"] }),
    grantRound: async () => {
      calls.push("grantRound");
      return { error: options.grantError ?? null };
    },
    closedPr: async () => null,
    mergeInfo: async () => ({ pr: 7, url: "https://example.test/pull/7", headSha: options.mergeHead ?? "abc123", ci: "green", verify: options.mergeVerify ?? null }),
    merge: async (_r: unknown, headSha: string) => {
      calls.push(`merge:${headSha}`);
      return { error: options.mergeError ?? null };
    },
    rerunVerify: async () => {
      calls.push("rerunVerify");
      return { error: options.rerunError ?? null };
    },
    recheckSecondReview: async () => {
      calls.push("recheckSecondReview");
      return { agentId: options.secondError ? null : "rechecker1", error: options.secondError ?? null };
    },
    fixConflicts: async () => {
      calls.push("fixConflicts");
      return { agentId: "fixer1", error: null };
    },
    raiseCap: async () => void calls.push("raiseCap"),
    leaveStopped: async (r: { storyId: string }) => void calls.push(`leave:${r.storyId}`),
    stepRunning: async () => options.running ?? false,
  } as unknown as GatePort;
  const activityFile = join(dir, "activity.jsonl");
  const autoConfirm = { cap: options.autoCap ?? false, round: options.autoRound ?? false, parallel: false };
  const ctx = {
    port,
    loop: {} as LoopControlPort,
    connected: async () => connected,
    activityFile,
    now: () => new Date("2026-01-02T03:04:05.000Z"),
    autoConfirm,
    setAutoConfirm: async (kind: "cap" | "round", on: boolean) => void calls.push(`setAutoConfirm:${kind}:${on}`),
  };
  const lines = () => readFileSync(activityFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  return { ctx, calls, boards, lines };
}

test("retry on a blocked story reopens it, reports ok, and logs one line", async () => {
  // Arrange: a blocked story with no agent, so a retry is a plain reopen.
  const { ctx, calls, boards, lines } = setup({ status: "blocked", agent: null, waitingOn: null, blockKind: "step" });
  const result = await dispatch({ action: "retry", ...ref }, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.error, null);
  assert.deepEqual(calls, ["reopen:V1"]);
  // The repo and initiative reach the port as the board key.
  assert.ok(boards.length > 0 && boards.every((b) => b === BOARD));
  assert.deepEqual(lines(), [
    { at: "2026-01-02T03:04:05.000Z", who: "you", action: "retry", story: "V1", ok: true, error: null },
  ]);
});

test("retry on an implementing story refuses and says what the story is now", async () => {
  const { ctx, calls } = setup({ status: "implementing", agent: "a1", waitingOn: null });
  const result = await dispatch({ action: "retry", ...ref }, ctx);
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /implementing/);
  assert.deepEqual(result.state, { storyId: "V1", status: "implementing", blockKind: "" });
  assert.deepEqual(calls, []);
});

test("not connected refuses nudge with the Not-connected text but still runs leave", async () => {
  const blocked: GateStory = { status: "blocked", agent: "a1", waitingOn: null, blockKind: "cost-cap" };
  const nudge = setup(blocked, false);
  const refused = await dispatch({ action: "nudge", ...ref }, nudge.ctx);
  assert.equal(refused.ok, false);
  assert.equal(refused.error, "Not connected — open the Control Room from Paseo");
  assert.deepEqual(refused.state, { storyId: "V1", status: "blocked", blockKind: "cost-cap" });
  assert.deepEqual(nudge.calls, []);

  const leave = setup(blocked, false);
  const left = await dispatch({ action: "leave", ...ref }, leave.ctx);
  assert.equal(left.ok, true);
  assert.deepEqual(leave.calls, ["leave:V1"]);
});

test("a bad input refuses without calling the port, and is still logged", async () => {
  const { ctx, calls, lines } = setup({ status: "blocked", agent: null, waitingOn: null });
  const result = await dispatch({ action: "explode", ...ref }, ctx);
  assert.equal(result.ok, false);
  assert.ok(result.error);
  assert.equal(result.state, null);
  assert.deepEqual(calls, []);
  assert.equal(lines().length, 1);
  assert.equal(lines()[0].ok, false);
});

test("each call appends one activity line, refusals included", async () => {
  const { ctx, lines } = setup({ status: "implementing", agent: "a1", waitingOn: null });
  await dispatch({ action: "retry", ...ref }, ctx);
  await dispatch({ action: "leave", ...ref }, ctx);
  const written = lines();
  assert.equal(written.length, 2);
  assert.deepEqual(written.map((l) => [l.action, l.story, l.ok]), [["retry", "V1", false], ["leave", "V1", false]]);
  assert.match(written[0].error, /implementing/);
});

const capBlocked: GateStory = { status: "blocked", agent: "a1", waitingOn: null, blockKind: "cost-cap", title: "Demo story" };

test("raise-cap without confirmed asks first: the story, the cap now and the cap it would become, and writes nothing", async () => {
  // Arrange: no capUsd, so the target is the current cap plus the base cap.
  const { ctx, calls } = setup(capBlocked, true, { running: true });
  const result = await dispatch({ action: "raise-cap", ...ref }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error, "confirm");
  assert.deepEqual(result.confirm, { kind: "cap", story: { storyId: "V1", title: "Demo story" }, fromUsd: 10, toUsd: 15 });
  assert.deepEqual(calls, []);
});

test("raise-cap confirmed writes the chosen cap and messages an open session whose step is running", async () => {
  const { ctx, calls } = setup(capBlocked, true, { running: true });
  const result = await dispatch({ action: "raise-cap", ...ref, confirmed: true, capUsd: 22 }, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.agentId, "a1");
  assert.equal(calls[0], "raiseCapTo:22");
  assert.match(calls[1], /^send:/);
});

test("raise-cap confirmed with no capUsd raises by the base cap", async () => {
  const { ctx, calls } = setup(capBlocked);
  await dispatch({ action: "raise-cap", ...ref, confirmed: true }, ctx);
  assert.deepEqual(calls, ["raiseCapTo:15"]);
});

test("raise-cap with auto-confirm on for caps runs without the confirm, but a custom cap still asks", async () => {
  const auto = setup(capBlocked, true, { autoCap: true });
  const ran = await dispatch({ action: "raise-cap", ...ref, capUsd: 12 }, auto.ctx);
  assert.equal(ran.ok, true);
  assert.deepEqual(auto.calls, ["raiseCapTo:12"]);

  const custom = setup(capBlocked, true, { autoCap: true });
  const asked = await dispatch({ action: "raise-cap", ...ref, capUsd: 12, custom: true }, custom.ctx);
  assert.equal(asked.error, "confirm");
  assert.deepEqual(custom.calls, []);
});

test("raise-cap on an ended session starts the step again with the chosen cap", async () => {
  const { ctx, calls } = setup(capBlocked, true, { running: true, session: "ended" });
  const result = await dispatch({ action: "raise-cap", ...ref, confirmed: true, capUsd: 22 }, ctx);
  assert.equal(result.agentId, "a2");
  assert.deepEqual(calls, ["retryStep:22"]);
});

test("raise-cap needs Paseo only when an agent has to be woken", async () => {
  // A step that is already done wakes nobody, so it runs while disconnected.
  const done = setup(capBlocked, false, { running: false });
  assert.equal((await dispatch({ action: "raise-cap", ...ref, confirmed: true }, done.ctx)).ok, true);
  assert.deepEqual(done.calls, ["raiseCapTo:15"]);

  // A running step does, so it refuses with the Not-connected text and writes nothing.
  const running = setup(capBlocked, false, { running: true });
  const refused = await dispatch({ action: "raise-cap", ...ref, confirmed: true }, running.ctx);
  assert.equal(refused.error, "Not connected — open the Control Room from Paseo");
  assert.deepEqual(running.calls, []);
});

test("raise-cap refuses a cap at or below spend (the port's refusal) and wakes nobody", async () => {
  const { ctx, calls } = setup(capBlocked, true, { running: true, raiseError: "V1's cap must be above its spend of 12.00." });
  const result = await dispatch({ action: "raise-cap", ...ref, confirmed: true, capUsd: 12 }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error, "V1's cap must be above its spend of 12.00.");
  assert.deepEqual(calls, ["raiseCapTo:12"]);
});

test("raise-cap on a story that is no longer on a cost cap refuses and writes nothing", async () => {
  const { ctx, calls } = setup({ status: "implementing", agent: "a1", waitingOn: null });
  const result = await dispatch({ action: "raise-cap", ...ref, confirmed: true }, ctx);
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /not blocked on a cost cap/);
  assert.deepEqual(calls, []);
});

const atLimit: GateStory = {
  status: "blocked",
  agent: null,
  waitingOn: null,
  blockKind: "step",
  title: "Demo story",
  blockedReason: "Review still has 1 blocking finding after 3 rounds; see ## Review findings in the worktree.",
};

test("grant-round without confirmed asks first: the findings and the round numbers, no money, and starts nothing", async () => {
  const { ctx, calls } = setup(atLimit);
  const result = await dispatch({ action: "grant-round", ...ref }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error, "confirm");
  assert.deepEqual(result.confirm, {
    kind: "round",
    story: { storyId: "V1", title: "Demo story" },
    findings: ["Null check missing in parse()"],
    round: 3,
    limit: 3,
  });
  assert.deepEqual(calls, []);
});

test("grant-round confirmed grants the round through the port, and auto-confirm for rounds skips the ask", async () => {
  const confirmed = setup(atLimit);
  assert.equal((await dispatch({ action: "grant-round", ...ref, confirmed: true }, confirmed.ctx)).ok, true);
  assert.deepEqual(confirmed.calls, ["grantRound"]);

  const auto = setup(atLimit, true, { autoRound: true });
  assert.equal((await dispatch({ action: "grant-round", ...ref }, auto.ctx)).ok, true);
  assert.deepEqual(auto.calls, ["grantRound"]);

  // Auto-confirm for caps does not cover rounds.
  const capOnly = setup(atLimit, true, { autoCap: true });
  assert.equal((await dispatch({ action: "grant-round", ...ref }, capOnly.ctx)).error, "confirm");
  assert.deepEqual(capOnly.calls, []);
});

test("grant-round refuses a story that is not at the round limit, and needs Paseo", async () => {
  const off = setup({ status: "blocked", agent: null, waitingOn: null, blockKind: "step", blockedReason: "Implement is blocked." });
  const refused = await dispatch({ action: "grant-round", ...ref, confirmed: true }, off.ctx);
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? "", /not at the review round limit/);
  assert.deepEqual(off.calls, []);

  const offline = setup(atLimit, false);
  const result = await dispatch({ action: "grant-round", ...ref, confirmed: true }, offline.ctx);
  assert.equal(result.error, "Not connected — open the Control Room from Paseo");
  assert.deepEqual(offline.calls, []);
});

test("grant-round passes the loop's refusal through", async () => {
  const { ctx } = setup(atLimit, true, { grantError: "V1 belongs to a factory slice." });
  const result = await dispatch({ action: "grant-round", ...ref, confirmed: true }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error, "V1 belongs to a factory slice.");
});

test("set-auto-confirm writes through the context and logs a line with no story", async () => {
  const { ctx, calls, lines } = setup(null);
  const result = await dispatch({ action: "set-auto-confirm", kind: "round", on: true }, ctx);
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ["setAutoConfirm:round:true"]);
  assert.deepEqual(lines(), [
    { at: "2026-01-02T03:04:05.000Z", who: "you", action: "set-auto-confirm", story: null, ok: true, error: null },
  ]);

  const bad = await dispatch({ action: "set-auto-confirm", kind: "parallel", on: true }, ctx);
  assert.equal(bad.ok, false);
  assert.deepEqual(calls, ["setAutoConfirm:round:true"]);
});

const prOpen: GateStory = { status: "pr-open", agent: null, waitingOn: null, title: "Demo story", pr: "7" };

test("merge without confirmed asks first: the PR, its head and CI, and merges nothing, even offline", async () => {
  // Arrange: merge needs no Paseo, so a disconnected context still gets the confirm.
  const { ctx, calls } = setup(prOpen, false);
  const result = await dispatch({ action: "merge", ...ref }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error, "confirm");
  assert.deepEqual(result.confirm, { kind: "merge", story: { storyId: "V1", title: "Demo story" }, pr: 7, headSha: "abc123", ci: "green", verify: null });
  assert.deepEqual(calls, []);
});

test("the merge confirm carries the Verify line, Verified <sha> or why the head can't merge, and null with no verify block", async () => {
  // Arrange: three repos, one per answer the port can give.
  const verified = setup(prOpen, true, { mergeVerify: "Verified abc1234" });
  const unverified = setup(prOpen, true, { mergeVerify: "abc1234 isn't verified yet" });
  const none = setup(prOpen, true);

  // Act
  const lines = [verified, unverified, none].map(async ({ ctx }) => {
    const confirm = (await dispatch({ action: "merge", ...ref }, ctx)).confirm;
    return confirm && "verify" in confirm ? confirm.verify : "not a merge confirm";
  });

  // Assert
  assert.deepEqual(await Promise.all(lines), ["Verified abc1234", "abc1234 isn't verified yet", null]);
});

test("merge confirmed passes the head the person saw to the port, and passes a moved-head refusal through", async () => {
  const ok = setup(prOpen, false);
  assert.equal((await dispatch({ action: "merge", ...ref, confirmed: true, headSha: "abc123" }, ok.ctx)).ok, true);
  assert.deepEqual(ok.calls, ["merge:abc123"]);

  const moved = setup(prOpen, true, { mergeError: "PR #7 has new commits; check CI again" });
  const refused = await dispatch({ action: "merge", ...ref, confirmed: true, headSha: "old999" }, moved.ctx);
  assert.equal(refused.ok, false);
  assert.equal(refused.error, "PR #7 has new commits; check CI again");
  assert.deepEqual(moved.calls, ["merge:old999"]);
});

test("merge confirmed without a head refuses, and auto-confirm never skips the merge confirm", async () => {
  const noHead = setup(prOpen);
  const refused = await dispatch({ action: "merge", ...ref, confirmed: true }, noHead.ctx);
  assert.equal(refused.ok, false);
  assert.deepEqual(noHead.calls, []);

  const auto = setup(prOpen, true, { autoCap: true, autoRound: true });
  assert.equal((await dispatch({ action: "merge", ...ref }, auto.ctx)).error, "confirm");
  assert.deepEqual(auto.calls, []);
});

const conflicting: GateStory = {
  status: "blocked",
  agent: null,
  waitingOn: null,
  blockKind: "pr",
  title: "Demo story",
  blockedReason: "PR #7 conflicts with its base: GitHub can't merge it until the branch is updated.",
  pr: "7",
  branch: "story/v1",
  base: "origin/main",
};

test("fix-conflicts refuses a story that isn't conflicting, before it checks Paseo", async () => {
  const { ctx, calls } = setup({ status: "blocked", agent: null, waitingOn: null, blockKind: "pr", blockedReason: "PR #7 checks failed." }, false);
  const result = await dispatch({ action: "fix-conflicts", ...ref, confirmed: true }, ctx);
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /not blocked on a PR conflict/);
  assert.deepEqual(calls, []);
});

test("fix-conflicts refuses with Not connected when Paseo is away", async () => {
  const { ctx, calls } = setup(conflicting, false);
  const result = await dispatch({ action: "fix-conflicts", ...ref, confirmed: true }, ctx);
  assert.equal(result.error, "Not connected — open the Control Room from Paseo");
  assert.deepEqual(calls, []);
});

test("fix-conflicts asks first: the branch and the base, and starts nothing; confirmed it returns the agent", async () => {
  const asked = setup(conflicting, true, { autoCap: true, autoRound: true });
  const result = await dispatch({ action: "fix-conflicts", ...ref }, asked.ctx);
  assert.equal(result.error, "confirm");
  assert.deepEqual(result.confirm, { kind: "conflict", story: { storyId: "V1", title: "Demo story" }, pr: 7, branch: "story/v1", base: "main" });
  assert.deepEqual(asked.calls, []);

  const ran = setup(conflicting);
  const started = await dispatch({ action: "fix-conflicts", ...ref, confirmed: true }, ran.ctx);
  assert.equal(started.ok, true);
  assert.equal(started.agentId, "fixer1");
  assert.deepEqual(ran.calls, ["fixConflicts"]);
});

test("rerun-verify clears Verify through the port without Paseo and logs one line", async () => {
  const { ctx, calls, lines } = setup({ status: "pr-open", agent: null, waitingOn: null }, false);
  const result = await dispatch({ action: "rerun-verify", ...ref }, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.error, null);
  assert.deepEqual(calls, ["rerunVerify"]);
  assert.deepEqual(lines().map((l) => [l.action, l.story, l.ok]), [["rerun-verify", "V1", true]]);
});

test("rerun-verify passes the loop's refusal through, and refuses a story that isn't on the board", async () => {
  const running = setup({ status: "pr-open", agent: null, waitingOn: null }, true, { rerunError: "Verify is already running on abc1234" });
  const refused = await dispatch({ action: "rerun-verify", ...ref }, running.ctx);
  assert.equal(refused.ok, false);
  assert.equal(refused.error, "Verify is already running on abc1234");
  assert.deepEqual(running.calls, ["rerunVerify"]);

  const missing = setup(null);
  const gone = await dispatch({ action: "rerun-verify", ...ref }, missing.ctx);
  assert.equal(gone.error, "V1 isn't on that board.");
  assert.deepEqual(missing.calls, []);
});

// A fake PluginPort: the update payload it reports, and every pull or fetch it is asked to run.
function pluginSetup(refusal: string | null, fetchResult: { ok: true } | { ok: false; reason: string } = { ok: true }) {
  const calls: string[] = [];
  const plugin = {
    info: async () => ({ loaded: "abc1234", branch: "main", clean: refusal === null, behind: 2, stories: ["V1", "V2"], refusal }),
    pull: async () => {
      calls.push("pull");
      return { ok: true as const, head: "def5678" };
    },
    fetch: async () => {
      calls.push("fetch");
      return fetchResult;
    },
  };
  const base = setup(null, false);
  return { ctx: { ...base.ctx, plugin }, calls };
}

test("update-plugin asks first with the update payload and pulls nothing, even with Paseo away", async () => {
  const { ctx, calls } = pluginSetup(null);
  const result = await dispatch({ action: "update-plugin" }, ctx);
  assert.equal(result.error, "confirm");
  assert.deepEqual(result.confirm, {
    kind: "update",
    update: { loaded: "abc1234", branch: "main", clean: true, behind: 2, stories: ["V1", "V2"], refusal: null },
  });
  assert.deepEqual(calls, []);
});

test("update-plugin with a refusal still refuses when confirmed, with that reason, and pulls nothing", async () => {
  const { ctx, calls } = pluginSetup("the checkout has uncommitted changes on main");
  const result = await dispatch({ action: "update-plugin", confirmed: true }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error, "the checkout has uncommitted changes on main");
  assert.deepEqual(calls, []);
});

test("update-plugin confirmed on a clean checkout pulls and says to reload the plugin", async () => {
  const { ctx, calls } = pluginSetup(null);
  const result = await dispatch({ action: "update-plugin", confirmed: true }, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.error, null);
  assert.match(result.note ?? "", /reload/i);
  assert.deepEqual(calls, ["pull"]);
});

test("fetch-plugin runs, and passes the rate-limit refusal through", async () => {
  const ok = pluginSetup(null);
  assert.equal((await dispatch({ action: "fetch-plugin" }, ok.ctx)).ok, true);
  assert.deepEqual(ok.calls, ["fetch"]);

  const limited = pluginSetup(null, { ok: false, reason: "fetched recently; wait 30 seconds before fetching again" });
  const refused = await dispatch({ action: "fetch-plugin" }, limited.ctx);
  assert.equal(refused.ok, false);
  assert.equal(refused.error, "fetched recently; wait 30 seconds before fetching again");
});

test("a plugin-only context runs update-plugin and refuses a story action as not connected", async () => {
  // Arrange: a port whose info says the checkout may be pulled
  const plugin = { info: async () => ({ loaded: "abc", branch: "main", clean: true, behind: 1, stories: [], refusal: null }), pull: async () => ({ ok: true as const, head: "def" }), fetch: async () => ({ ok: true as const }) };
  const ctx = pluginOnlyContext({ plugin, connected: async () => false });

  // Act
  const update = await dispatch({ action: "update-plugin" }, ctx);
  const approve = await dispatch({ action: "approve", repo: "/r", initiative: "i", storyId: "S1" }, ctx);

  // Assert
  assert.equal(update.error, "confirm");
  assert.equal(approve.ok, false);
  assert.match(approve.error ?? "", /Not connected/);
});

// H7: a story action is logged in the story's own initiative, so the Activity log can find it per initiative.
const readLines = (file: string) => readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("a story action on a listed repo logs one plain-words line in the initiative's activity file", async () => {
  // Arrange: a listed repo whose initiative folder exists.
  const repo = join(dir, "repo");
  const initiativeDir = join(repo, ".harness", "initiatives", "init");
  mkdirSync(initiativeDir, { recursive: true });
  const { ctx } = setup({ status: "blocked", agent: null, waitingOn: null, blockKind: "step" });
  const listed = { ...ctx, listedRepos: async () => [repo] };
  // Act
  await dispatch({ action: "retry", repo, initiative: "init", storyId: "V1" }, listed);
  // Assert: the line is in the initiative file, and the global file got nothing.
  assert.deepEqual(readLines(join(initiativeDir, "activity.jsonl")), [
    { at: "2026-01-02T03:04:05.000Z", who: "you", text: "You retried V1", story: "V1", initiative: "init", kind: "action", by: "you", why: "done from the Control Room" },
  ]);
  assert.equal(existsSync(ctx.activityFile), false);
});

test("an unlisted repo or a non-plain initiative logs to the global file instead", async () => {
  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".harness", "initiatives", "init"), { recursive: true });
  // Unlisted repo.
  const unlisted = setup({ status: "blocked", agent: null, waitingOn: null, blockKind: "step" });
  await dispatch({ action: "retry", repo, initiative: "init", storyId: "V1" }, { ...unlisted.ctx, listedRepos: async () => [join(dir, "other")] });
  assert.equal(unlisted.lines().length, 1);
  assert.equal(existsSync(join(repo, ".harness", "initiatives", "init", "activity.jsonl")), false);
  // Listed repo, but the initiative climbs out of the initiatives folder.
  const climbing = setup({ status: "blocked", agent: null, waitingOn: null, blockKind: "step" });
  await dispatch({ action: "retry", repo, initiative: "../escape", storyId: "V1" }, { ...climbing.ctx, listedRepos: async () => [repo] });
  assert.equal(climbing.lines().length, 2); // same global file: the unlisted line plus this one
  assert.equal(existsSync(join(repo, ".harness", "escape")), false);
});

test("raise-cap under auto-confirm says so in the logged line", async () => {
  const repo = join(dir, "repo");
  const initiativeDir = join(repo, ".harness", "initiatives", "init");
  mkdirSync(initiativeDir, { recursive: true });
  const { ctx } = setup(capBlocked, true, { autoCap: true });
  await dispatch({ action: "raise-cap", repo, initiative: "init", storyId: "V1", capUsd: 12 }, { ...ctx, listedRepos: async () => [repo] });
  const [entry] = readLines(join(initiativeDir, "activity.jsonl"));
  assert.match(entry.text, /V1/);
  assert.match(entry.text, /\(auto-confirmed\)$/);
});

// H9: Rerun tests is a non-story action: it runs without Paseo and starts the run in the story's checkout.
test("rerun-tests runs without Paseo and refuses a snapshot with 'worktree archived'", async () => {
  // Arrange: a listed repo with an archived story's snapshot (no worktree), and a registry that records what it starts
  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".harness", "initiatives", "init", "coverage"), { recursive: true });
  writeFileSync(join(repo, ".harness", "initiatives", "init", "coverage", "V1.json"), JSON.stringify({ version: 1, storyId: "V1", files: [] }));
  const started: string[][] = [];
  const registry: RerunRegistry = {
    start: (checkout, base) => {
      started.push([checkout, base]);
      return { ok: true };
    },
    status: () => ({ state: "idle" }),
    hasScript: () => true,
  };
  const ctx = { ...pluginOnlyContext({ connected: async () => false }), rerun: { start: (r: { repo: string; initiative?: string; storyId?: string }) => startRerun({ repos: [repo], registry, ...r }) } };
  // Act
  const archived = await dispatch({ action: "rerun-tests", repo, initiative: "init", storyId: "V1" }, ctx);
  const main = await dispatch({ action: "rerun-tests", repo }, ctx);
  // Assert: the archived story is refused and starts nothing; the repo's checkout starts one run with the base
  assert.equal(archived.ok, false);
  assert.equal(archived.error, "worktree archived");
  assert.equal(main.ok, true);
  assert.deepEqual(started, [[repo, "origin/main"]]);
});

test("second-review starts the recheck through the port and logs one line", async () => {
  const { ctx, calls, lines } = setup({ status: "pr-open", agent: null, waitingOn: null });
  const result = await dispatch({ action: "second-review", ...ref }, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.error, null);
  assert.deepEqual(calls, ["recheckSecondReview"]);
  assert.deepEqual(lines().map((l) => [l.action, l.story, l.ok]), [["second-review", "V1", true]]);
});

test("second-review passes the loop's refusal through, and refuses a story that isn't on the board", async () => {
  const running = setup({ status: "pr-open", agent: null, waitingOn: null }, true, { secondError: "A second Review is already running" });
  const refused = await dispatch({ action: "second-review", ...ref }, running.ctx);
  assert.equal(refused.ok, false);
  assert.equal(refused.error, "A second Review is already running");

  const missing = setup(null);
  const gone = await dispatch({ action: "second-review", ...ref }, missing.ctx);
  assert.equal(gone.error, "V1 isn't on that board.");
  assert.deepEqual(missing.calls, []);
});

test("a person's story action on a listed repo is a decision line: kind action, by you, with a why", async () => {
  // Arrange
  const repo = join(dir, "repo");
  const initiativeDir = join(repo, ".harness", "initiatives", "init");
  mkdirSync(initiativeDir, { recursive: true });
  const { ctx } = setup({ status: "blocked", agent: null, waitingOn: null, blockKind: "step" });

  // Act
  await dispatch({ action: "leave", repo, initiative: "init", storyId: "V1" }, { ...ctx, listedRepos: async () => [repo] });

  // Assert
  const [entry] = readLines(join(initiativeDir, "activity.jsonl"));
  assert.deepEqual([entry.who, entry.kind, entry.by], ["you", "action", "you"]);
  assert.ok(entry.why.length > 0);
});

// P16: Re-check recomputes a repo's agent-compatibility score; it only runs git, so it needs no Paseo.
test("recheck-compat answers with a note and writes one global decision line with the score", async () => {
  // Arrange: a plugin-only context whose compat port scores the listed repo at 70 on a full sha
  const repo = join(dir, "my-repo");
  const asked: string[] = [];
  const activityFile = join(dir, "global.jsonl");
  const compat = { recheck: async (r: string) => {
    asked.push(r);
    return { ok: true as const, view: { score: 70, commit: "abcdef1234567890", failing: [] } };
  } };
  const ctx = { ...pluginOnlyContext({ connected: async () => false, activityFile }), compat, now: () => new Date("2026-01-02T03:04:05.000Z") };
  // Act
  const result = await dispatch({ action: "recheck-compat", repo }, ctx);
  // Assert: ok with a note, the port got the repo, and the line is a decision with the 7-char commit
  assert.equal(result.ok, true);
  assert.match(result.note ?? "", /70\/100/);
  assert.deepEqual(asked, [repo]);
  const [line] = readLines(activityFile);
  assert.equal(line.kind, "action");
  assert.equal(line.by, "you");
  assert.equal(line.text, "You re-checked my-repo: 70/100");
  assert.equal(line.why, "score 70/100 at abcdef1");
  assert.equal(readLines(activityFile).length, 1);
});

test("recheck-compat refuses when the port refuses an unlisted repo, and when there is no port", async () => {
  // Arrange
  const activityFile = join(dir, "global.jsonl");
  const base = pluginOnlyContext({ connected: async () => false, activityFile });
  const refusing = { ...base, compat: { recheck: async () => ({ ok: false as const, reason: "That repo isn't listed." }) } };
  // Act
  const unlisted = await dispatch({ action: "recheck-compat", repo: "/nope" }, refusing);
  const absent = await dispatch({ action: "recheck-compat", repo: "/nope" }, base);
  // Assert: both refuse, and neither claims a score
  assert.equal(unlisted.ok, false);
  assert.equal(unlisted.error, "That repo isn't listed.");
  assert.equal(absent.ok, false);
  assert.match(absent.error ?? "", /can't be re-checked/);
  assert.ok(readLines(activityFile).every((l) => l.ok === false && l.why === undefined));
});
