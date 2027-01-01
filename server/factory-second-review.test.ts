import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { MARKERS, type StoryContext } from "../shared/story-method";
import { factorySecondReview, secondReviewShipHold } from "./factory-second-review";
import { leaveReview, leaveShip } from "./factory-phases";
import { readFactory, sliceDir } from "./factory-layout";
import type { launcher } from "./factory-seat-launch";
import type { TickPaseo, TickResult } from "./factory-tick";
import { frontmatter } from "./harness-layout";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const put = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};

const PROFILES = [
  { id: "c-sonnet", name: "Sonnet", provider: "claude", model: "claude-sonnet-5-5" },
  { id: "c-opus", name: "Opus", provider: "claude", model: "claude-opus-5-5" },
];

// A one-slice ship factory in review, on a git worktree whose branch committed `file` on top of origin/main. `pipeline` is the
// worktree's `.orchestrator/pipeline.json` (none when absent); `story` and `mission` add frontmatter lines.
function factory({ file = "server/a.ts", pipeline, story = "", mission = "", state = "" }: { file?: string; pipeline?: object; story?: string; mission?: string; state?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "factory-second-review-"));
  roots.push(root);
  const worktree = join(root, "wt");
  mkdirSync(worktree, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@test", ...args], { cwd: worktree, encoding: "utf8" }).trim();
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const commit = (path: string, text: string) => {
    put(join(worktree, path), text);
    git("add", path);
    git("commit", "-q", "-m", `edit ${path}`);
    return git("rev-parse", "HEAD");
  };
  commit(file, "export const a = 1;\n");
  if (pipeline) put(join(worktree, ".orchestrator", "pipeline.json"), JSON.stringify(pipeline));
  const home = join(root, ".harness", "factory");
  put(join(home, "project.md"), "Ship the thing.\n");
  put(join(home, "missions", "m1", "mission.md"), `---\n${mission}\n---\nOutcome: one slice lands.\n`);
  const dir = sliceDir(root, "m1", "s1");
  const storyFile = join(worktree, ".harness", "story.md");
  put(storyFile, `---\nid: S1\ntitle: Widget\nstatus: planning\nstep: review\nround: 1\n${story}\n---\n\nShip it.\n`);
  put(join(dir, "spec.md"), "Add the widget.\n");
  put(join(dir, "state.md"), `---\nphase: review\nrun: on\nkind: ship\nworktree: ${worktree}\nstory: ${storyFile}\n${state}\n---\n`);
  const slice = () => readFactory(root).missions[0]!.slices[0]!;
  const fields = () => frontmatter(readFileSync(join(dir, "state.md"), "utf8"));
  const storyFields = () => frontmatter(readFileSync(storyFile, "utf8"));
  return { root, dir, worktree, git, commit, slice, fields, storyFields, head: () => git("rev-parse", "HEAD") };
}

const RISKY = { secondReview: { paths: ["server/**"], profile: "c-opus" } };
const ports = { profiles: async () => ({ list: PROFILES, runnerProfileId: "" }) } as unknown as TickPaseo;

// A launcher that records what it was asked to start.
function fakeLaunch() {
  const calls: { step: string; round: number; extra: unknown }[] = [];
  const launch = (async (step: string, round: number, extra: unknown) => {
    calls.push({ step, round, extra });
    return { kind: "restarted", slice: "s1", agent: "a-1" } as TickResult;
  }) as unknown as ReturnType<typeof launcher>;
  return { calls, launch };
}

describe("factorySecondReview", () => {
  test("a branch on the risky paths starts a Review with `second` and records `ran`", async () => {
    const { root, slice, fields, head } = factory({ pipeline: RISKY });
    const { calls, launch } = fakeLaunch();
    const out = await factorySecondReview(root, slice(), ports, launch);
    assert.equal(out?.kind, "restarted");
    assert.deepEqual(calls, [{ step: "review", round: 1, extra: { second: { profile: "c-opus", paths: ["server/a.ts"] } } }]);
    assert.equal(fields().second_review_result, "ran");
    assert.equal(fields().second_review_result_sha, head());
  });

  test("a branch off the risky paths goes on and records `not needed`", async () => {
    const { root, slice, fields } = factory({ file: "docs/a.md", pipeline: RISKY });
    const { calls, launch } = fakeLaunch();
    assert.equal(await factorySecondReview(root, slice(), ports, launch), null);
    assert.equal(calls.length, 0);
    assert.equal(fields().second_review_result, "not needed");
  });

  test("a repo with no secondReview block goes on and records `not needed`", async () => {
    const { root, slice, fields } = factory();
    const { calls, launch } = fakeLaunch();
    assert.equal(await factorySecondReview(root, slice(), ports, launch), null);
    assert.equal(calls.length, 0);
    assert.equal(fields().second_review_result, "not needed");
  });

  test("`second_review: off` goes on and records `off`", async () => {
    const { root, slice, fields } = factory({ pipeline: RISKY, mission: "second_review: off" });
    const { calls, launch } = fakeLaunch();
    assert.equal(await factorySecondReview(root, slice(), ports, launch), null);
    assert.equal(calls.length, 0);
    assert.equal(fields().second_review_result, "off");
  });

  test("a second Review that just passed signs off the head and records `passed`", async () => {
    const { root, slice, fields, storyFields, head } = factory({ pipeline: RISKY, story: "second_review: Opus" });
    const { calls, launch } = fakeLaunch();
    assert.equal(await factorySecondReview(root, slice(), ports, launch), null);
    assert.equal(calls.length, 0);
    assert.equal(storyFields().second_review_sha, head());
    assert.equal(storyFields().second_review_profile, "Opus");
    assert.equal(storyFields().second_review, undefined);
    assert.equal(fields().second_review_result, "passed");
    assert.equal(fields().second_review_result_sha, head());
  });
});

// A review slice whose reviewer has just finished with `marker` and `findings` under `## Review findings`, and the ports to run the
// step: a fake daemon that records the agents `create` starts.
function reviewed(fx: ReturnType<typeof factory>, { marker = MARKERS.reviewDone as string, findings = "" } = {}) {
  mkdirSync(join(fx.worktree, ".harness"), { recursive: true });
  writeFileSync(join(fx.worktree, ".harness", "state.md"), `# S1\n\n## Status\n${marker}\n\n## Review findings\n${findings}\n`);
  const created: { prompt: string; provider?: string; labels: Record<string, string> }[] = [];
  const steered: string[] = [];
  const alerts: { key: string; body: string }[] = [];
  const ports = {
    agents: {
      ref: () => ({ refresh: async () => null }),
      create: async (spec: { prompt: string; labels: Record<string, string>; config?: { provider?: string } }) => {
        created.push({ prompt: spec.prompt, provider: spec.config?.provider, labels: spec.labels });
        return { id: `a-${created.length}` };
      },
      list: async () => ({ entries: [] }),
    },
    steps: {
      api: { config: { get: async () => ({ config: { daemon: { agentProfiles: PROFILES } } }) } },
      readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
      readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
    },
    profiles: async () => ({ list: PROFILES, runnerProfileId: "" }),
    steer: async (line: string) => {
      steered.push(line);
    },
    guardrails: { home: fx.root, alert: async (event: { key: string; body: string }) => void alerts.push(event) },
  } as unknown as TickPaseo;
  const ctx: StoryContext = {
    id: "S1",
    title: "Widget",
    body: "Ship it.",
    ticketKey: null,
    ticketUrl: null,
    storyFile: join(fx.worktree, ".harness", "story.md"),
    storiesDir: null,
    phaseLabel: null,
    phaseTitle: null,
    architectureFile: null,
    initiativeTitle: null,
    initiativeFile: null,
    branch: "s1",
    base: "origin/main",
  };
  return { ports, ctx, created, steered, alerts, leave: () => leaveReview(fx.root, fx.slice(), ports, ctx) };
}

describe("leaveReview with a second Review", () => {
  test("a clean first Review on a risky ship slice stays in review and starts the second Review", async () => {
    const fx = factory({ pipeline: RISKY });
    const run = reviewed(fx);
    const out = await run.leave();
    assert.equal(out?.kind, "restarted");
    assert.equal(fx.slice().state.phase, "review");
    assert.equal(run.created.length, 1);
    assert.equal(fx.fields().second_review_result, "ran");
  });

  test("a clean first Review off the risky paths moves to ship as before", async () => {
    const fx = factory({ file: "docs/a.md", pipeline: RISKY });
    const run = reviewed(fx);
    assert.deepEqual(await run.leave(), { kind: "advanced", slice: "s1", phase: "ship" });
    assert.equal(run.created.length, 0);
    assert.equal(fx.fields().second_review_result, "not needed");
  });
});

describe("a second Review with findings", () => {
  const FINDING = "- [ ] blocking: server/a.ts:1 — wrong — fix it";

  test("goes back to build as the next Implement round and counts the block", async () => {
    const fx = factory({ pipeline: RISKY, story: "second_review: Opus\nreview_round: 1" });
    const run = reviewed(fx, { marker: MARKERS.reviewFailed, findings: FINDING });
    const out = await run.leave();
    assert.equal(out?.kind, "restarted");
    assert.equal(fx.slice().state.phase, "build");
    assert.equal(run.created[0]?.labels["loop-step"], "implement");
    assert.equal(run.created[0]?.labels["loop-round"], "2");
    assert.equal(fx.storyFields().second_review, undefined);
    assert.equal(fx.storyFields().second_review_blocks, "1");
    assert.equal(fx.fields().second_review_result, "blocked");
    assert.equal(run.alerts.length, 0);
  });

  test("a second block on the same slice raises the second-review alert", async () => {
    const fx = factory({ pipeline: RISKY, story: "second_review: Opus\nsecond_review_blocks: 1\nreview_round: 1" });
    const run = reviewed(fx, { marker: MARKERS.reviewFailed, findings: FINDING });
    const out = await run.leave();
    assert.equal(out?.kind, "waiting");
    assert.equal(fx.fields().ready, "blocked");
    assert.equal(fx.storyFields().second_review_blocks, "2");
    assert.equal(run.created.length, 0);
    assert.equal(run.alerts.length, 1);
    assert.match(run.alerts[0]?.body ?? "", /second-review|second Review/i);
    assert.equal(run.steered.length, 1);
  });
});

// The branch's origin, with the base on it, so the hold can fetch and compare heads.
function withOrigin(fx: ReturnType<typeof factory>) {
  const remote = join(fx.root, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", remote]);
  fx.git("remote", "add", "origin", remote);
  fx.git("push", "-q", "origin", `${fx.git("rev-parse", "origin/main")}:refs/heads/main`);
}

describe("secondReviewShipHold", () => {
  test("a new commit on a risky path after the pass holds ship and starts the second Review on the new head", async () => {
    const fx = factory({ pipeline: RISKY });
    withOrigin(fx);
    const passed = fx.head();
    writeFileSync(join(fx.worktree, ".harness", "story.md"), readFileSync(join(fx.worktree, ".harness", "story.md"), "utf8").replace("round: 1", `round: 1\nsecond_review_sha: ${passed}`));
    const later = fx.commit("server/a.ts", "export const a = 2;\n");
    const { calls, launch } = fakeLaunch();
    const out = await secondReviewShipHold(fx.root, fx.slice(), () => launch);
    assert.equal(out?.kind, "restarted");
    assert.equal(fx.slice().state.phase, "review");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.step, "review");
    assert.deepEqual(((calls[0]?.extra ?? {}) as { second?: { paths: string[] } }).second?.paths, ["server/a.ts"]);
    assert.equal(fx.storyFields().second_review_sha, undefined);
    assert.equal(fx.head(), later);
  });

  test("a new commit off the risky paths does not hold", async () => {
    const fx = factory({ pipeline: RISKY, state: "phase: ship" });
    withOrigin(fx);
    const passed = fx.head();
    writeFileSync(join(fx.worktree, ".harness", "story.md"), readFileSync(join(fx.worktree, ".harness", "story.md"), "utf8").replace("round: 1", `round: 1\nsecond_review_sha: ${passed}`));
    fx.commit("docs/a.md", "notes\n");
    const { calls, launch } = fakeLaunch();
    assert.equal(await secondReviewShipHold(fx.root, fx.slice(), () => launch), null);
    assert.equal(calls.length, 0);
    assert.equal(fx.slice().state.phase, "ship");
  });

  test("a stale risky head with no PR and the branch only local holds and goes back to review", async () => {
    // The branch isn't on origin until the PR opens, so the compare must not need a fetch of it.
    const fx = factory({ pipeline: RISKY, story: "branch: feature/widget" });
    const passed = fx.head();
    writeFileSync(join(fx.worktree, ".harness", "story.md"), readFileSync(join(fx.worktree, ".harness", "story.md"), "utf8").replace("round: 1", `round: 1\nsecond_review_sha: ${passed}`));
    fx.commit("server/a.ts", "export const a = 2;\n");
    const { calls, launch } = fakeLaunch();
    const out = await secondReviewShipHold(fx.root, fx.slice(), () => launch);
    assert.equal(out?.kind, "restarted");
    assert.equal(calls.length, 1);
    assert.equal(fx.slice().state.phase, "review");
  });

  test("`second_review: off` skips the hold on a stale risky head", async () => {
    const fx = factory({ pipeline: RISKY, state: "second_review: off" });
    const passed = fx.head();
    writeFileSync(join(fx.worktree, ".harness", "story.md"), readFileSync(join(fx.worktree, ".harness", "story.md"), "utf8").replace("round: 1", `round: 1\nsecond_review_sha: ${passed}`));
    fx.commit("server/a.ts", "export const a = 2;\n");
    const { calls, launch } = fakeLaunch();
    assert.equal(await secondReviewShipHold(fx.root, fx.slice(), () => launch), null);
    assert.equal(calls.length, 0);
  });

  test("a head that can't be compared holds and waits", async () => {
    const fx = factory({ pipeline: RISKY, story: "base: missing" });
    const passed = fx.head();
    writeFileSync(join(fx.worktree, ".harness", "story.md"), readFileSync(join(fx.worktree, ".harness", "story.md"), "utf8").replace("round: 1", `round: 1\nsecond_review_sha: ${passed}`));
    fx.commit("server/a.ts", "export const a = 2;\n");
    const { calls, launch } = fakeLaunch();
    const out = await secondReviewShipHold(fx.root, fx.slice(), () => launch);
    assert.equal(out?.kind, "waiting");
    assert.equal(calls.length, 0);
  });
});

describe("findings on a recheck with a PR open", () => {
  test("block the slice with the second-review alert", async () => {
    const fx = factory({ pipeline: RISKY, story: "second_review: Opus\nreview_round: 1", state: "pr: 7" });
    const run = reviewed(fx, { marker: MARKERS.reviewFailed, findings: "- [ ] blocking: server/a.ts:1 — wrong — fix it" });
    const out = await run.leave();
    assert.equal(out?.kind, "waiting");
    assert.equal(fx.fields().ready, "blocked");
    assert.equal(run.created.length, 0);
    assert.equal(run.alerts.length, 1);
  });
});

describe("leaveShip with a stale second Review", () => {
  test("opens no PR and starts the second Review on the new head", async () => {
    const fx = factory({ pipeline: RISKY });
    withOrigin(fx);
    const passed = fx.head();
    writeFileSync(join(fx.worktree, ".harness", "story.md"), readFileSync(join(fx.worktree, ".harness", "story.md"), "utf8").replace("round: 1", `round: 1\nsecond_review_sha: ${passed}`));
    fx.commit("server/a.ts", "export const a = 2;\n");
    const run = reviewed(fx);
    let opened = 0;
    (run.ports as unknown as { openPr: () => Promise<null> }).openPr = async () => {
      opened += 1;
      return null;
    };
    const out = await leaveShip(fx.root, fx.slice(), run.ports, run.ctx);
    assert.equal(out?.kind, "restarted");
    assert.equal(opened, 0);
    assert.equal(run.created.length, 1);
    assert.equal(fx.slice().state.phase, "review");
  });
});
