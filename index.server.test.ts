import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "./index.server";
import { startMemoryReplay } from "./shared/replay-rpc";
import { defaultTree } from "./shared/loop-tree";
import { pipelineSettings } from "./shared/pipeline";
import { rephraseText } from "./shared/rephrase";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readFactory } from "./server/factory/layout";

// Every plugin here gets its own initiative loop registry, so no tick sweeps (or start writes) ~/.orchestrator's.
const tempHome = () => mkdtempSync(join(tmpdir(), "debrief-home-"));
const tempLoops = () => join(mkdtempSync(join(tmpdir(), "loops-registry-")), "initiative-loops.json");

function registeredSettingIds(): string[] {
  const ids: string[] = [];
  const noop = () => undefined;
  const server = new Proxy({} as PluginServerContext, {
    get: (_target, key) =>
      key === "registerSettings"
        ? (definition: { id: string }) => {
            ids.push(definition.id);
            return new Proxy({}, { get: (_t, k) => (k === "read" ? async () => ({ status: "loading" }) : noop) });
          }
        : noop,
  });
  contribute(server, { initiativeLoopsFile: tempLoops(), debriefHome: tempHome() });
  return ids;
}

test("registers each setting once, since the host refuses a duplicate id", () => {
  const ids = registeredSettingIds();
  const duplicates = ids.filter((id, i) => ids.indexOf(id) !== i);
  assert.deepEqual(duplicates, [], `registered twice: ${duplicates.join(", ")}`);
});

test("registers the dashboard tab setting on the host", () => {
  const ids = registeredSettingIds();
  assert.ok(ids.includes("dashboard"), `registered: ${ids.join(", ")}`);
});

test("registers the budget setting on the host", () => {
  const ids = registeredSettingIds();
  assert.ok(ids.includes("budget"), `registered: ${ids.join(", ")}`);
});

test("registers the plan usage RPC, which reads the daemon's provider usage", async () => {
  const handlers = new Map<string, (input: unknown, context: unknown) => unknown>();
  const noop = () => undefined;
  const server = new Proxy({} as PluginServerContext, {
    get: (_target, key) => {
      if (key === "handle") {
        return (rpc: { name: string }, handler: (input: unknown, context: unknown) => unknown) => {
          handlers.set(rpc.name, handler);
        };
      }
      if (key === "registerSettings") {
        return () => new Proxy({}, { get: (_t, k) => (k === "read" ? async () => ({ status: "loading" }) : noop) });
      }
      return noop;
    },
  });
  contribute(server, { initiativeLoopsFile: tempLoops(), debriefHome: tempHome() });
  const handler = handlers.get("orchestration.usage.plan");
  assert.ok(handler, "orchestration.usage.plan is handled");
  const paseo = { providers: { listUsage: async () => ({ fetchedAt: "", providers: [] }) } };
  assert.deepEqual(await handler({}, { paseo }), { providers: [], error: null });
});

function usageSourceIds(host: Record<string, unknown>): string[] {
  const ids: string[] = [];
  const noop = () => undefined;
  const server = new Proxy({} as PluginServerContext, {
    get: (_target, key) => {
      if (key === "registerUsageSource") {
        return "registerUsageSource" in host ? (source: { id: string }) => ids.push(source.id) : undefined;
      }
      if (key === "registerSettings") {
        return () => new Proxy({}, { get: (_t, k) => (k === "read" ? async () => ({ status: "loading" }) : noop) });
      }
      return noop;
    },
  });
  contribute(server, { initiativeLoopsFile: tempLoops(), debriefHome: tempHome() });
  return ids;
}

test("registers the Kiro usage source when the host has registerUsageSource", () => {
  assert.deepEqual(usageSourceIds({ registerUsageSource: true }), ["kiro"]);
});

test("still loads on a host without registerUsageSource", () => {
  assert.deepEqual(usageSourceIds({}), []);
});

type Fake = {
  pending: string[];
  calls: string[];
  replayed: unknown[];
};

function wired(
  pending: string[] = [],
  signedIn = true,
  replayStart?: { file: string; everyMs: number },
  loopStart?: { file: string; everyMs: number },
  extra: Partial<Parameters<typeof contribute>[1]> = {},
) {
  const handlers = new Map<string, (input: unknown, context: unknown) => unknown>();
  const listeners = new Map<string, (event: unknown, context: unknown) => unknown>();
  const providers: { connect(): Promise<unknown> }[] = [];
  const noop = () => undefined;
  const fake: Fake = { pending, calls: [], replayed: [] };
  const runner = {
    pendingAgents: () => fake.pending,
    onTurnEnded: async (e: { agentId: string }) => void fake.calls.push(`turn:${e.agentId}`),
    onAgentFailed: async (e: { agentId: string; error?: string }) => void fake.calls.push(`failed:${e.agentId}:${e.error}`),
    runRound: async () => [],
    replay: async (corpus: unknown, opts: unknown) => {
      fake.replayed.push({ corpus, opts });
      return { rounds: 0, started: 0, stoppedByCap: false };
    },
  };
  const server = new Proxy({} as PluginServerContext, {
    get: (_target, key) => {
      if (key === "handle") return (rpc: { name: string }, h: never) => void handlers.set(rpc.name, h);
      if (key === "on") return (name: string, h: never) => {
        listeners.set(name, h);
        return noop;
      };
      if (key === "registerProvider") return (provider: { connect(): Promise<unknown> }) => void providers.push(provider);
      if (key === "registerSettings") {
        return () => new Proxy({}, { get: (_t, k) => (k === "read" ? async () => ({ status: "loading" }) : () => noop) });
      }
      // Anything else hands back an unsubscribe, so the cleanup contribute returns can run.
      return () => noop;
    },
  });
  const stop = contribute(server, { initiativeLoopsFile: tempLoops(), debriefHome: tempHome(), replay: runner, askUnavailable: async () => (signedIn ? null : "Claude Code is not signed in."), replayStart, loopStart, orbit: { file: join(mkdtempSync(join(tmpdir(), "orbit-")), "orbit.json"), everyMs: 60_000 }, ...extra });
  return { handlers, listeners, providers, fake, stop };
}

function repoWithCorpus(rows: object[] | null): string {
  const root = mkdtempSync(join(tmpdir(), "replay-root-"));
  if (rows) {
    mkdirSync(join(root, ".harness", "replay"), { recursive: true });
    writeFileSync(join(root, ".harness", "replay", "corpus.jsonl"), `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
  }
  return root;
}

const row = (story: string, kind: "failed" | "control") => ({
  initiative: "i", story, title: story, body: "", round: 1, kind, commit: "c", base: "b", asOf: "2026-01-01T00:00:00Z", findings: [], plan: "", cycles: "",
});

test("handles startMemoryReplay: reads the corpus, passes the cap and starts the replay", async () => {
  const { handlers, fake } = wired();
  const handler = handlers.get(startMemoryReplay.name);
  assert.ok(handler, "startMemoryReplay is handled");
  const root = repoWithCorpus([row("S1", "failed"), row("S2", "control"), row("S3", "control")]);
  const result = (await handler({ root, costCap: 5, controls: 1 }, { paseo: {} })) as { rounds: number };
  assert.equal(result.rounds, 2);
  const call = fake.replayed[0] as { corpus: { story: string }[]; opts: { costCap: number; root: string } };
  assert.deepEqual(call.corpus.map((r) => r.story), ["S1", "S2"]);
  assert.equal(call.opts.costCap, 5);
  assert.equal(call.opts.root, root);
});

test("startMemoryReplay passes lostRounds to the runner, and leaves it off otherwise", async () => {
  const { handlers, fake } = wired();
  const handler = handlers.get(startMemoryReplay.name);
  assert.ok(handler);
  const root = repoWithCorpus([row("S1", "failed")]);
  await handler({ root, lostRounds: true }, { paseo: {} });
  assert.equal((fake.replayed[0] as { opts: { lostRounds?: boolean } }).opts.lostRounds, true);
  await new Promise((r) => setTimeout(r, 10));
  await handler({ root }, { paseo: {} });
  assert.equal((fake.replayed[1] as { opts: { lostRounds?: boolean } }).opts.lostRounds, undefined);
});

test("startMemoryReplay takes the cap from the corpus's cost-cap file, and an explicit costCap wins", async () => {
  const { handlers, fake } = wired();
  const handler = handlers.get(startMemoryReplay.name);
  assert.ok(handler);
  const root = repoWithCorpus([row("S1", "failed")]);
  writeFileSync(join(root, ".harness", "replay", "cost-cap"), "50\n");
  const fromFile = (await handler({ root }, { paseo: {} })) as { costCap: number };
  assert.equal(fromFile.costCap, 50);
  assert.equal((fake.replayed[0] as { opts: { costCap: number } }).opts.costCap, 50);
  await new Promise((r) => setTimeout(r, 10));
  const explicit = (await handler({ root, costCap: 7 }, { paseo: {} })) as { costCap: number };
  assert.equal(explicit.costCap, 7);
});

test("startMemoryReplay writes to the run named in the run-name file", async () => {
  const { handlers, fake } = wired();
  const handler = handlers.get(startMemoryReplay.name);
  assert.ok(handler);
  const root = repoWithCorpus([row("S1", "failed")]);
  writeFileSync(join(root, ".harness", "replay", "run-name"), "findings-only\n");
  const result = (await handler({ root }, { paseo: {} })) as { run: string; runDir: string };
  assert.equal(result.run, "findings-only");
  assert.equal(result.runDir, join(root, ".harness", "replay", "findings-only"));
  const opts = (fake.replayed[0] as { opts: { run: string; runDir: string } }).opts;
  assert.deepEqual([opts.run, opts.runDir], ["findings-only", join(root, ".harness", "replay", "findings-only")]);
});

test("startMemoryReplay runs an experiment's arms in its own run folder, over the arms and run-name files", async () => {
  const { handlers, fake } = wired();
  const handler = handlers.get(startMemoryReplay.name);
  assert.ok(handler);
  const root = repoWithCorpus([row("S1", "failed")]);
  const experiment = {
    name: "model-swap",
    hypothesis: "opus catches more",
    passBar: { metric: "caught", better: "higher", minDelta: 1 },
    arms: [{ name: "A" }, { name: "B", model: "opus" }],
  };
  writeFileSync(join(root, ".harness", "replay", "experiment.json"), JSON.stringify(experiment));
  writeFileSync(join(root, ".harness", "replay", "run-name"), "findings-only\n");
  writeFileSync(join(root, ".harness", "replay", "arms"), "facts\n");
  const result = (await handler({ root }, { paseo: {} })) as { run: string; runDir: string };
  assert.equal(result.run, "model-swap");
  const opts = (fake.replayed[0] as { opts: { run: string; runDir: string; arms: unknown; experiment: unknown } }).opts;
  assert.equal(opts.runDir, join(root, ".harness", "replay", "model-swap"));
  assert.deepEqual(opts.arms, experiment.arms);
  assert.deepEqual(opts.experiment, experiment);
});

test("startMemoryReplay says clearly when the corpus is missing", async () => {
  const { handlers } = wired();
  const handler = handlers.get(startMemoryReplay.name);
  assert.ok(handler);
  await assert.rejects(async () => handler({ root: repoWithCorpus(null) }, { paseo: {} }), /corpus\.jsonl.*corpus\.mjs/s);
});

test("startMemoryReplay refuses to start when Claude Code is signed out", async () => {
  const { handlers, fake } = wired([], false);
  const handler = handlers.get(startMemoryReplay.name);
  assert.ok(handler);
  await assert.rejects(async () => handler({ root: repoWithCorpus([row("S1", "failed")]) }, { paseo: {} }), /not signed in/);
  assert.equal(fake.replayed.length, 0);
});

// Any Paseo stub that sees a turn end needs a `list`: the loop's merged-PR check (server/loop-advance.ts) lists agents when
// the real `gh` reports a fresh merge, and under load that lands after the test is over.
const noSessions = async () => ({ entries: [] });

test("a memory-replay turn end reaches the runner and not the initiative loop", async () => {
  const { listeners, fake } = wired(["replay-1"]);
  const onTurn = listeners.get("agent.turn_ended");
  assert.ok(onTurn);
  let looked = 0;
  const paseo = { agents: { ref: () => {
    looked++;
    return { refresh: async () => null };
  }, list: noSessions } };
  const agent = (id: string) => ({ id, workspaceId: null, parentAgentId: null, provider: "claude", cwd: "/x", title: null });
  const end = (id: string, outcome: object) => onTurn({ agent: agent(id), turnId: null, outcome, timeline: [] }, { paseo });
  await end("replay-1", { kind: "completed" });
  await end("replay-1", { kind: "failed", error: { message: "boom" } });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(fake.calls, ["turn:replay-1", "failed:replay-1:boom"]);
  // Only the context watch (telemetry) looks at a replay agent; a loop agent is also looked at by the initiative loop.
  const replayLooks = looked;
  looked = 0;
  await end("other", { kind: "completed" });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(fake.calls, ["turn:replay-1", "failed:replay-1:boom"], "a stranger never reaches the runner");
  assert.ok(looked > replayLooks / 2, `the initiative loop looks at other agents (${looked} vs ${replayLooks / 2})`);
});

const until = async (done: () => boolean) => {
  for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 5));
};

test("a start file starts the replay with the same opts the RPC gives, once Paseo is known", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "replay-start-")), "replay-start.json");
  const { listeners, fake, stop } = wired([], true, { file, everyMs: 5 });
  try {
    const root = repoWithCorpus([row("S1", "failed"), row("S2", "control")]);
    writeFileSync(join(root, ".harness", "replay", "cost-cap"), "50\n");
    writeFileSync(join(root, ".harness", "replay", "run-name"), "findings-only\n");
    writeFileSync(join(root, ".harness", "replay", "arms"), "facts\n");
    writeFileSync(file, JSON.stringify({ root, controls: 0 }));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(existsSync(file), true, "the file waits while there is no Paseo API");
    assert.equal(fake.replayed.length, 0);
    const created = listeners.get("agent.created");
    assert.ok(created);
    created({ agent: { id: "a" } }, { paseo: {} });
    await until(() => existsSync(file.replace(/\.json$/, ".result.json")));
    assert.equal(existsSync(file), false);
    const call = fake.replayed[0] as { corpus: { story: string }[]; opts: object };
    assert.deepEqual(call.corpus.map((r) => r.story), ["S1"]);
    const runDir = join(root, ".harness", "replay", "findings-only");
    assert.deepEqual(call.opts, { run: "findings-only", root, runDir, costCap: 50, arms: [{ name: "facts", brief: "facts" }] });
    const result = JSON.parse(readFileSync(file.replace(/\.json$/, ".result.json"), "utf8"));
    assert.deepEqual({ ...result, at: undefined }, { at: undefined, ok: true, run: "findings-only", rounds: 1, costCap: 50, runDir });
  } finally {
    stop();
  }
});

test("the poll timer runs the factory tick on the harness repo once Paseo is known", async () => {
  const repoRoot = mkdtempSync(join(tmpdir(), "factory-poll-"));
  const worktree = join(repoRoot, "wt");
  mkdirSync(worktree);
  const slice = join(repoRoot, ".harness", "factory", "missions", "m1", "slices", "s1");
  mkdirSync(slice, { recursive: true });
  writeFileSync(join(repoRoot, ".harness", "factory", "project.md"), "Ship.\n");
  writeFileSync(join(repoRoot, ".harness", "factory", "missions", "m1", "mission.md"), "Land one slice.\n");
  writeFileSync(join(slice, "spec.md"), "Build it.\n");
  writeFileSync(join(slice, "state.md"), `---\nphase: build\nrun: on\nworktree: ${worktree}\nagent: dead\nattempt: 1\n---\n`, "utf8");

  const factoryCreated: string[] = [];
  // The agent the factory starts reports as running, so the 5 ms ticks that follow see a live seat and start nothing more.
  // A missing agent (null) makes every tick start a new one, which raced the assertion below.
  const paseo = {
    agents: {
      ref: (id: string) => ({
        refresh: async () => (id === "b1" && factoryCreated.length > 0 ? { agent: { id, status: "running" } } : null),
      }),
      list: noSessions, // the merged-PR poll lists agents when `gh` reports a fresh merge; without it that tick throws after the test ends
      create: async () => {
        factoryCreated.push("create");
        return { id: "b1" };
      },
    },
  };
  const { listeners, stop } = wired([], true, undefined, undefined, {
    harness: { repo: repoRoot, epic: "" },
    prPollMs: 5,
  });
  try {
    const created = listeners.get("agent.created");
    assert.ok(created);
    created({ agent: { id: "a" } }, { paseo });
    await until(() => factoryCreated.length > 0);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(factoryCreated.length, 1);
  } finally {
    stop();
  }
});

test("a loop start file files slices for that input, once Paseo is known", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "loop-start-")), "initiative-loop-start.json");
  const repo = mkdtempSync(join(tmpdir(), "loop-repo-"));
  const { listeners, stop } = wired([], true, undefined, { file, everyMs: 5 }, { harness: { repo, epic: "" } });
  try {
    // An initiative that isn't there, so the filing's own check answers without touching the repo registry.
    writeFileSync(file, JSON.stringify({ repo, initiative: "nope" }));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(existsSync(file), true, "the file waits while there is no Paseo API");
    const created = listeners.get("agent.created");
    assert.ok(created);
    created({ agent: { id: "a" } }, { paseo: {} });
    const result = file.replace(/\.json$/, ".result.json");
    await until(() => existsSync(result));
    assert.equal(existsSync(file), false);
    assert.deepEqual(
      { ...JSON.parse(readFileSync(result, "utf8")), at: undefined },
      { at: undefined, ok: false, error: `nope is not an initiative in ${repo}.` },
    );
  } finally {
    stop();
  }
});

test("an orbit file stops the story loop on that initiative, once Paseo is known", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "orbit-")), "orbit.json");
  const repo = mkdtempSync(join(tmpdir(), "orbit-repo-"));
  const initiative = join(repo, ".harness", "initiatives", "debrief", "initiative.md");
  mkdirSync(dirname(initiative), { recursive: true });
  writeFileSync(initiative, "---\ntracker: local\nloop: on\n---\n\n# Initiative: Debrief\n");
  const { listeners, stop } = wired([], true, undefined, undefined, { orbit: { file, everyMs: 5 } });
  try {
    writeFileSync(file, JSON.stringify({ action: "stop", repo, initiative: "debrief" }));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(existsSync(file), true, "the file waits while there is no Paseo API");
    const created = listeners.get("agent.created");
    assert.ok(created);
    created({ agent: { id: "a" } }, { paseo: {} });
    const result = file.replace(/\.json$/, ".result.json");
    await until(() => existsSync(result));
    assert.deepEqual({ ...JSON.parse(readFileSync(result, "utf8")), at: undefined }, { at: undefined, ok: true, error: null, action: "stop" });
    assert.match(readFileSync(initiative, "utf8"), /^loop: off$/m);
  } finally {
    stop();
  }
});

const turnAgent = (id: string, cwd = "/x") => ({ id, workspaceId: null, parentAgentId: null, provider: "claude", cwd, title: null });

// Wires contribute with a `before` capture.
function createHook() {
  let hook: ((input: unknown, context: unknown) => Promise<unknown>) | undefined;
  const noop = () => undefined;
  const server = new Proxy({} as PluginServerContext, {
    get: (_target, key) => {
      if (key === "before") {
        return (name: string, h: never) => {
          if (name === "agent.create") hook = h;
          return noop;
        };
      }
      if (key === "registerSettings") {
        return () => new Proxy({}, { get: (_t, k) => (k === "read" ? async () => ({ status: "loading" }) : () => noop) });
      }
      return () => noop;
    },
  });
  contribute(server, { initiativeLoopsFile: tempLoops(), debriefHome: tempHome() });
  assert.ok(hook, "agent.create has a before hook");
  return hook;
}

test("an unmarked agent.create is left as it was, apart from host MCP servers", async () => {
  const hook = createHook();
  const request = { config: { provider: "claude", cwd: "/nowhere", systemPrompt: "mine" } };
  const out = (await hook({ request }, { paseo: {} })) as typeof request | undefined;
  const config = { ...(out ?? request).config, mcpServers: undefined };
  assert.deepEqual(config, { ...request.config, mcpServers: undefined });
});

test("Tighten returns the model's rewrite", async () => {
  const asked: [string, string][] = [];
  const rephraseAsk = async (system: string, prompt: string) => {
    asked.push([system, prompt]);
    return { text: " What is the status? ", costUsd: 0 };
  };
  const { handlers, stop } = wired([], true, undefined, undefined, { rephraseAsk });
  try {
    const out = await handlers.get(rephraseText.name)!({ text: "status??", context: "Alex: ship Friday?" }, { paseo: {} });
    assert.deepEqual(out, { text: "What is the status?" });
    assert.equal(asked.length, 1);
    assert.ok(asked[0][1].includes("status??") && asked[0][1].includes("Alex: ship Friday?"));
  } finally {
    stop();
  }
});

function loopTreeHandlers() {
  const handlers = new Map<string, (input: unknown, context: unknown) => unknown>();
  const noop = () => undefined;
  const server = new Proxy({} as PluginServerContext, {
    get: (_target, key) => {
      if (key === "handle") {
        return (rpc: { name: string }, handler: (input: unknown, context: unknown) => unknown) => {
          handlers.set(rpc.name, handler);
        };
      }
      if (key === "registerSettings") {
        return () => new Proxy({}, { get: (_t, k) => (k === "read" ? async () => ({ status: "loading" }) : noop) });
      }
      return noop;
    },
  });
  // Never the real ~/.orchestrator: the store's file is a temp one.
  const file = join(mkdtempSync(join(tmpdir(), "loop-trees-")), "loop-trees.json");
  contribute(server, { initiativeLoopsFile: tempLoops(), debriefHome: tempHome(), loopTreesFile: file });
  const call = async (name: string, input: unknown) => {
    const handler = handlers.get(name);
    assert.ok(handler, `${name} is handled`);
    return handler(input, {});
  };
  return { call, file };
}

test("the loop tree RPCs: get returns the default, save refuses an invalid tree", async () => {
  const { call, file } = loopTreeHandlers();
  const repo = mkdtempSync(join(tmpdir(), "loop-tree-repo-"));
  assert.deepEqual(await call("orchestration.loop-tree.get", { repo }), {
    tree: defaultTree(pipelineSettings.schema.parse({})),
    saved: false,
    error: null,
  });
  const refused = (await call("orchestration.loop-tree.save", { repo, tree: { ...defaultTree(pipelineSettings.schema.parse({})), phases: [] } })) as { ok: boolean; error: string };
  assert.equal(refused.ok, false);
  assert.match(refused.error, /no phases/);
  assert.equal(existsSync(file), false);
  const tree = defaultTree(pipelineSettings.schema.parse({}));
  assert.deepEqual(await call("orchestration.loop-tree.save", { repo, tree }), { ok: true, error: null });
  assert.equal(((await call("orchestration.loop-tree.get", { repo })) as { saved: boolean }).saved, true);
  assert.deepEqual(await call("orchestration.loop-tree.copy", { from: repo, to: "/other/repo" }), { ok: true, error: null });
  assert.deepEqual(await call("orchestration.loop-tree.reset", { repo }), { ok: true, error: null });
  assert.equal(((await call("orchestration.loop-tree.export", { repo })) as { text: string }).text.includes('"phases"'), true);
  const broken = (await call("orchestration.loop-tree.import", { repo, text: "{x" })) as { ok: boolean; error: string };
  assert.equal(broken.ok, false);
  assert.match(broken.error, /not valid JSON/);
});

test("the turn-end hook hands a factory slice's seat to the stuck check, and any other agent to the initiative loop", async () => {
  // Arrange: a slice whose builder is one turn short of the default stuck limit, its story edits only .harness files.
  const root = mkdtempSync(join(tmpdir(), "slice-hook-"));
  const worktree = join(root, "wt");
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1\n\n## Status\nimplement-running\n", "utf8");
  const story = join(root, "story.md");
  writeFileSync(story, `---\nid: S1\ntitle: Demo\nstatus: implementing\nstep: implement\nround: 1\nworktree: ${worktree}\nagent: a1\nceremony_turns: 7\n---\n`, "utf8");
  const home = join(root, ".harness", "factory");
  const dir = join(home, "missions", "m1", "slices", "s1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, "project.md"), "Ship.\n");
  writeFileSync(join(home, "missions", "m1", "mission.md"), "Land one slice.\n");
  writeFileSync(join(dir, "spec.md"), "Build it.\n");
  writeFileSync(join(dir, "state.md"), `---\nphase: build\nrun: on\nseat: builder\nagent: a1\nworktree: ${worktree}\nstory: ${story}\n---\n`, "utf8");
  const labels = { kind: "factory-seat", seat: "builder", "factory-slice": "s1", "factory-mission": "m1", "loop-step": "implement", "loop-round": "1" };
  // And a loop story in the same repo, whose step agent a2 is not a factory seat.
  const phase = join(root, ".harness", "initiatives", "demo", "phases", "1-meter");
  mkdirSync(join(phase, "stories"), { recursive: true });
  writeFileSync(join(root, ".harness", "initiatives", "demo", "initiative.md"), "---\nloop: on\n---\n# Initiative: Demo\n", "utf8");
  const loopStory = join(phase, "stories", "01-story.md");
  writeFileSync(loopStory, `---\nid: S2\ntitle: Loop story\nstatus: implementing\nstep: implement\nround: 1\nworktree: ${worktree}\nagent: a2\n---\n`, "utf8");
  const loopLabels = { kind: "initiative-loop", "loop-repo": root, "loop-initiative": "demo", "loop-phase": "1-meter", "loop-story": "S2", "loop-step": "implement", "loop-round": "1" };
  const sent: { id: string; text: string }[] = [];
  const paseo = {
    agents: {
      list: noSessions,
      ref: (id: string) => ({
        refresh: async () => ({ agent: { id, labels: id === "a1" ? labels : loopLabels } }),
        send: async (text: string) => void sent.push({ id, text }),
      }),
    },
  };
  const { listeners, stop } = wired([], true, undefined, undefined, { harness: { repo: root, epic: "" } });
  try {
    // Act: the builder finishes a turn that only edited the story's own state file.
    const harnessEdit = { type: "tool_call", status: "completed", detail: { type: "edit", filePath: "/w/.harness/state.md", newString: "x" } };
    await listeners.get("agent.turn_ended")!(
      { agent: turnAgent("a1", worktree), turnId: null, outcome: { kind: "completed" }, timeline: [{ type: "user_message" }, harnessEdit] },
      { paseo },
    );

    // Assert: the hook ran the slice check, so the seat got the nudge.
    await until(() => sent.length > 0);
    assert.equal(sent[0].id, "a1");
    assert.match(sent[0].text, /You look stuck: 8 turns in a row edited only \.harness files/);

    // Act: the loop's step agent fails a turn.
    await listeners.get("agent.turn_ended")!(
      { agent: turnAgent("a2", worktree), turnId: null, outcome: { kind: "failed", error: { message: "rate limited" } }, timeline: [] },
      { paseo },
    );

    // Assert: the loop got the turn, with the failure's error as its message, and marked the step stalled.
    const stalled = () => readFileSync(loopStory, "utf8").includes("stalled: Its last turn failed: rate limited");
    await until(stalled);
    assert.ok(stalled(), "the loop marks its story's step stalled");
  } finally {
    stop();
  }
});

test("a turn end the loop can't map is a warning, and the context watch still gets the turn", async () => {
  // Arrange: a failed outcome with no error, which the loop's event mapping can't read.
  const warnings: string[] = [];
  const warn = mock.method(console, "warn", (message: string) => void warnings.push(String(message)));
  const { listeners, stop } = wired();
  try {
    // Act
    await listeners.get("agent.turn_ended")!(
      { agent: turnAgent("a1"), turnId: null, outcome: { kind: "failed" }, timeline: [] },
      { paseo: { agents: { list: noSessions, ref: () => ({ refresh: async () => null }) } } },
    );
    await until(() => warnings.some((line) => line.includes("initiative loop failed")));

    // Assert: the loop's failure is a warning, and the hook went on to the context watch after it.
    assert.ok(warnings.some((line) => line.includes("initiative loop failed")));
    await until(() => warnings.some((line) => line.includes("context watch failed")));
  } finally {
    warn.mock.restore();
    stop();
  }
});

test("the file-initiative and file-slice RPCs write inbox slices in the harness repo and start no loop agent", async () => {
  const repoRoot = mkdtempSync(join(tmpdir(), "file-rpc-"));
  const phase = join(repoRoot, ".harness", "initiatives", "demo", "phases", "1-core");
  mkdirSync(join(phase, "stories"), { recursive: true });
  writeFileSync(join(repoRoot, ".harness", "initiatives", "demo", "initiative.md"), "---\n---\n# Initiative: Demo\n", "utf8");
  mkdirSync(join(repoRoot, ".harness", "factory"), { recursive: true });
  writeFileSync(join(repoRoot, ".harness", "factory", "manager.md"), "---\nmodel: cursor/composer-2.5\n---\n", "utf8");
  writeFileSync(join(phase, "stories", "01-first.md"), "---\nstatus: todo\n---\n# First story\n", "utf8");
  const created: string[] = [];
  const sent: string[] = [];
  const paseo = {
    agents: {
      ref: () => ({ refresh: async () => ({ agent: { status: "idle" } }), send: async (text: string) => void sent.push(text) }),
      create: async () => {
        created.push("create");
        return { id: "manager-1" };
      },
    },
  };
  const { handlers, stop } = wired([], true, undefined, undefined, { harness: { repo: repoRoot, epic: "" } });
  try {
    const fileInitiativeHandler = handlers.get("orchestration.factory.file-initiative");
    const fileSliceHandler = handlers.get("orchestration.factory.file-slice");
    assert.ok(fileInitiativeHandler && fileSliceHandler, "both RPCs are handled");

    const first = (await fileInitiativeHandler({ repo: repoRoot, initiative: "demo" }, { paseo })) as { ok: boolean; slices: string[] };
    assert.equal(first.ok, true);
    assert.equal(first.slices.length, 1);
    const second = (await fileSliceHandler({ title: "Add dark mode" }, { paseo })) as { ok: boolean; slices: string[] };
    assert.deepEqual([second.ok, second.slices], [true, ["add-dark-mode"]]);

    const inbox = readFactory(repoRoot).missions.find((mission) => mission.id === "inbox");
    assert.equal(inbox?.slices.length, 2);
    assert.ok(inbox?.slices.every((slice) => slice.state.run === false));
    // Only the manager was created; no loop agent.
    assert.deepEqual(created, ["create"]);
  } finally {
    stop();
  }
});

// Each handler the Control Room's page or the Paseo UI calls hands the plugin a live Paseo handle. Every one must be
// remembered (the loop's host and the context watch's handle), so a timer waiting on a handle starts without a session event.
for (const [name, rpc, input] of [
  ["orchestration.epic-boards", "getEpicBoards", { repos: [] }],
  ["orchestration.gates.act", "gateAct", { board: "b", storyId: "S1", action: "approve" }],
  ["orchestration.context.act", "contextAct", { agentId: "a1", action: "compact" }],
  ["orchestration.control.act", "controlAct", { action: "retry", repo: "/nowhere", initiative: "i", storyId: "S1" }],
  ["orchestration.control.badge", "controlBadge", {}],
] as const) {
  test(`${rpc} remembers the Paseo handle, so a start file waiting for one runs`, async () => {
    // Arrange: a replay start file that waits while no handler or event has given the plugin a Paseo handle.
    const file = join(mkdtempSync(join(tmpdir(), "remember-paseo-")), "replay-start.json");
    // The badge starts the Control Room; keep its files in a temp folder and on a free port (never ~/.orchestrator).
    const stateDir = mkdtempSync(join(tmpdir(), "remember-control-"));
    const { handlers, fake, stop } = wired([], true, { file, everyMs: 5 }, undefined, {
      controlRoomFile: join(stateDir, "control-room.json"),
      controlActivityFile: join(stateDir, "activity.jsonl"),
      controlPort: 0,
      controlRepos: async () => [],
    });
    try {
      const root = repoWithCorpus([row("S1", "failed")]);
      writeFileSync(file, JSON.stringify({ root, controls: 0 }));
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(existsSync(file), true, "the file waits while there is no Paseo API");
      const handler = handlers.get(name);
      assert.ok(handler, `${rpc} is handled`);

      // Act: the handler runs with a handle (the session it looks for is gone, so it refuses; only the handle matters).
      const paseo = { agents: { ref: () => ({ refresh: async () => null }), list: noSessions } };
      await Promise.resolve(handler(input, { paseo })).catch(() => undefined);
      await until(() => existsSync(file.replace(/\.json$/, ".result.json")));

      // Assert: the waiting file was taken up, using the handle the handler was given.
      assert.equal(existsSync(file), false);
      assert.equal(fake.replayed.length, 1);
    } finally {
      stop();
    }
  });
}

test("orchestration.control.act refuses retry on a running story with its state, and gates.act still answers", async () => {
  // Arrange: an implementing story on disk, and an activity file in a temp folder (never ~/.orchestrator).
  const root = mkdtempSync(join(tmpdir(), "control-act-"));
  const phase = join(root, ".harness", "initiatives", "demo", "phases", "1-meter");
  mkdirSync(join(phase, "stories"), { recursive: true });
  writeFileSync(join(root, ".harness", "initiatives", "demo", "initiative.md"), "---\nloop: on\n---\n# Initiative: Demo\n", "utf8");
  writeFileSync(join(phase, "phase.md"), "---\nphase: 1\ntitle: Meter\n---\n", "utf8");
  writeFileSync(join(phase, "stories", "01-story.md"), "---\nid: S1\ntitle: Demo\nstatus: implementing\nagent: a1\n---\n", "utf8");
  const controlActivityFile = join(mkdtempSync(join(tmpdir(), "control-activity-")), "activity.jsonl");
  const { handlers, stop } = wired([], true, undefined, undefined, { controlActivityFile });
  try {
    const paseo = { projects: { list: async () => [] }, agents: { ref: () => ({ refresh: async () => null }), list: noSessions } };
    const control = handlers.get("orchestration.control.act");
    const gates = handlers.get("orchestration.gates.act");
    assert.ok(control, "controlAct is handled");
    assert.ok(gates, "gateAct is still handled");

    // Act
    const result = (await control({ action: "retry", repo: root, initiative: "demo", storyId: "S1" }, { paseo })) as {
      ok: boolean;
      error: string | null;
      state: unknown;
    };
    const gate = (await gates({ board: "b", storyId: "S1", action: "approve" }, { paseo })) as { ok: boolean };

    // Assert: the refusal names the current state, the line went to the injected file, and the bell RPC answers.
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /implementing/);
    assert.deepEqual(result.state, { storyId: "S1", status: "implementing", blockKind: "" });
    assert.equal(JSON.parse(readFileSync(controlActivityFile, "utf8").trim()).action, "retry");
    assert.equal(gate.ok, false);
  } finally {
    stop();
  }
});

test("orchestration.control.badge arms the loop, starts the Control Room once on the temp state file, counts the board, and cleanup stops it", async () => {
  // Arrange: a repo with one plan waiting and one story implementing; state and activity files in temp folders (never ~/.orchestrator).
  const root = mkdtempSync(join(tmpdir(), "control-badge-"));
  const phase = join(root, ".harness", "initiatives", "demo", "phases", "1-meter");
  mkdirSync(join(phase, "stories"), { recursive: true });
  writeFileSync(join(root, ".harness", "initiatives", "demo", "initiative.md"), "---\nloop: on\n---\n# Initiative: Demo\n", "utf8");
  writeFileSync(join(phase, "phase.md"), "---\nphase: 1\ntitle: Meter\n---\n", "utf8");
  writeFileSync(join(phase, "stories", "01-plan.md"), "---\nid: S1\ntitle: Plan me\nstatus: awaiting-approval\n---\n", "utf8");
  writeFileSync(join(phase, "stories", "02-run.md"), "---\nid: S2\ntitle: Run me\nstatus: implementing\nagent: a2\nstep: implement\nround: 1\n---\n", "utf8");
  const stateDir = mkdtempSync(join(tmpdir(), "control-room-"));
  const controlRoomFile = join(stateDir, "control-room.json");
  const { handlers, stop } = wired([], true, undefined, undefined, {
    controlRoomFile,
    controlActivityFile: join(stateDir, "activity.jsonl"),
    controlPort: 0,
    controlRepos: async () => [root],
  });
  let stopped = false;
  try {
    const badge = handlers.get("orchestration.control.badge");
    assert.ok(badge, "controlBadge is handled");
    const paseo = { projects: { list: async () => [] }, agents: { ref: () => ({ refresh: async () => null }), list: noSessions } };
    assert.equal(existsSync(controlRoomFile), false, "nothing starts before the badge is asked");

    // Act: ask twice.
    const first = (await badge({}, { paseo })) as { url: string; needsYou: number; running: number; connected: boolean };
    const second = (await badge({}, { paseo })) as { url: string };

    // Assert: counts come from the board, the Paseo handle made it connected, the same server answered both calls.
    assert.deepEqual({ needsYou: first.needsYou, running: first.running, connected: first.connected }, { needsYou: 1, running: 1, connected: true });
    assert.equal(second.url, first.url);
    const token = JSON.parse(readFileSync(controlRoomFile, "utf8")).token as string;
    assert.ok(first.url.includes(token), "the url carries the token from the temp state file");
    const board = await fetch(`${first.url.replace(/\/?$/, "/")}api/board`, { headers: { Host: new URL(first.url).host } });
    assert.equal(board.status, 200);

    // Act: cleanup.
    stop();
    stopped = true;

    // Assert: the server no longer answers.
    await assert.rejects(fetch(`${first.url.replace(/\/?$/, "/")}api/board`));
  } finally {
    if (!stopped) stop();
  }
});

// A repo with one implementing story (so a retry is refused) and the Control Room's files in temp folders.
function controlFixture() {
  const root = mkdtempSync(join(tmpdir(), "control-both-"));
  const phase = join(root, ".harness", "initiatives", "demo", "phases", "1-meter");
  mkdirSync(join(phase, "stories"), { recursive: true });
  writeFileSync(join(root, ".harness", "initiatives", "demo", "initiative.md"), "---\nloop: on\n---\n# Initiative: Demo\n", "utf8");
  writeFileSync(join(phase, "phase.md"), "---\nphase: 1\ntitle: Meter\n---\n", "utf8");
  writeFileSync(join(phase, "stories", "01-run.md"), "---\nid: S1\ntitle: Run me\nstatus: implementing\nagent: a1\napi_token: SECRET-FIELD-91ac\n---\n", "utf8");
  const stateDir = mkdtempSync(join(tmpdir(), "control-both-state-"));
  return { root, stateDir, controlRoomFile: join(stateDir, "control-room.json"), controlActivityFile: join(stateDir, "activity.jsonl") };
}

test("retry through the registered controlAct handler and through POST api/act/retry gives the same result on a fixture story", async () => {
  // Arrange: the badge starts the real Control Room server over the fixture repo.
  const { root, stateDir, ...files } = controlFixture();
  const { handlers, stop } = wired([], true, undefined, undefined, { ...files, controlPort: 0, controlRepos: async () => [root] });
  try {
    const paseo = { projects: { list: async () => [] }, agents: { ref: () => ({ refresh: async () => null }), list: noSessions } };
    const badge = (await handlers.get("orchestration.control.badge")!({}, { paseo })) as { url: string };
    const base = badge.url.replace(/\/?$/, "/");
    const host = new URL(badge.url).host;
    const input = { repo: root, initiative: "demo", storyId: "S1" };

    // Act
    const viaRpc = await handlers.get("orchestration.control.act")!({ action: "retry", ...input }, { paseo });
    const response = await fetch(`${base}api/act/retry`, {
      method: "POST",
      headers: { Host: host, Origin: `http://${host}`, "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    const viaHttp = await response.json();

    // Assert: the same refusal, carrying the story's current state, by both routes.
    assert.equal(response.status, 200);
    assert.deepEqual(viaHttp, viaRpc);
    assert.equal((viaHttp as { ok: boolean }).ok, false);
    assert.deepEqual((viaHttp as { state: unknown }).state, { storyId: "S1", status: "implementing", blockKind: "" });

    // And no field the board does not allow-list reaches the page (the real wiring, not a stand-in).
    const board = await (await fetch(`${base}api/board`, { headers: { Host: host } })).text();
    assert.match(board, /Run me/);
    assert.doesNotMatch(board, /SECRET-FIELD-91ac/);
  } finally {
    stop();
  }
});

test("hold-phase through the registered controlAct handler and through POST api/act/hold-phase both write hold: true into phase.md", async () => {
  // Arrange: two phases (a held phase refuses a second hold, so each route gets its own); the real Control Room server over the fixture.
  const { root, stateDir, ...files } = controlFixture();
  const second = join(root, ".harness", "initiatives", "demo", "phases", "2-gauge");
  mkdirSync(join(second, "stories"), { recursive: true });
  writeFileSync(join(second, "phase.md"), "---\nphase: 2\ntitle: Gauge\n---\n", "utf8");
  const phaseFile = (dir: string) => join(root, ".harness", "initiatives", "demo", "phases", dir, "phase.md");
  const { handlers, stop } = wired([], true, undefined, undefined, { ...files, controlPort: 0, controlRepos: async () => [root] });
  try {
    const paseo = { projects: { list: async () => [] }, agents: { ref: () => ({ refresh: async () => null }), list: noSessions } };
    const badge = (await handlers.get("orchestration.control.badge")!({}, { paseo })) as { url: string };
    const base = badge.url.replace(/\/?$/, "/");
    const host = new URL(badge.url).host;
    assert.doesNotMatch(readFileSync(phaseFile("1-meter"), "utf8"), /hold/);
    assert.doesNotMatch(readFileSync(phaseFile("2-gauge"), "utf8"), /hold/);

    // Act
    const viaRpc = (await handlers.get("orchestration.control.act")!({ action: "hold-phase", repo: root, initiative: "demo", phase: "1-meter" }, { paseo })) as { ok: boolean; undo: unknown };
    const response = await fetch(`${base}api/act/hold-phase`, {
      method: "POST",
      headers: { Host: host, Origin: `http://${host}`, "content-type": "application/json" },
      body: JSON.stringify({ repo: root, initiative: "demo", phase: "2-gauge" }),
    });
    const viaHttp = (await response.json()) as { ok: boolean; undo: unknown };

    // Assert: both routes succeed, hand back an undo, and wrote hold: true into their own phase.md.
    assert.equal(response.status, 200);
    assert.deepEqual([viaRpc.ok, viaHttp.ok], [true, true]);
    assert.ok(viaRpc.undo && viaHttp.undo, "each route gives an undo token");
    assert.match(readFileSync(phaseFile("1-meter"), "utf8"), /^hold: true$/m);
    assert.match(readFileSync(phaseFile("2-gauge"), "utf8"), /^hold: true$/m);
  } finally {
    stop();
  }
});

test("the Control Room board asks Paseo for project roots once per 30 s, however often the page polls", async () => {
  // Arrange: no controlRepos override, so the real root lookup runs; count Paseo's project listings.
  const { root, stateDir, ...files } = controlFixture();
  let listed = 0;
  const loops = join(stateDir, "loops.json");
  const { handlers, stop } = wired([], true, undefined, undefined, { ...files, controlPort: 0, initiativeLoopsFile: loops });
  try {
    const paseo = {
      projects: { list: async () => {
        listed += 1;
        return { projects: [{ projectRootPath: root }] };
      } },
      agents: { ref: () => ({ refresh: async () => null }), list: noSessions },
    };
    const badge = handlers.get("orchestration.control.badge")!;
    const first = (await badge({}, { paseo })) as { running: number };
    const afterFirst = listed;

    // Act
    await badge({}, { paseo });
    await badge({}, { paseo });

    // Assert: the roots were found (the story shows), and later polls did not list again.
    assert.equal(first.running, 1);
    assert.equal(listed, afterFirst);
  } finally {
    stop();
  }
});

test("rerun-tests through the registered controlAct handler reaches the rerun port, not the Paseo or no-port refusals", async () => {
  // Arrange: a fixture repo with no testorch script, so a started run is refused by the registry and spawns nothing.
  const { root, stateDir, ...files } = controlFixture();
  const { handlers, stop } = wired([], true, undefined, undefined, { ...files, controlPort: 0, controlRepos: async () => [root] });
  try {
    const paseo = { projects: { list: async () => [] }, agents: { ref: () => ({ refresh: async () => null }), list: noSessions } };
    await handlers.get("orchestration.control.badge")!({}, { paseo });

    // Act
    const result = (await handlers.get("orchestration.control.act")!({ action: "rerun-tests", repo: root }, { paseo })) as { ok: boolean; error: string | null };

    // Assert: the refusal is the registry's own, so the action reached startRerun.
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /no testorch script/);
  } finally {
    stop();
  }
});

test("starting the plugin sweeps a Debrief folder nobody has touched for over 14 days and keeps a fresh one", async () => {
  // Arrange: a temp home with one stale and one fresh Debrief folder.
  const home = tempHome();
  const stale = join(home, ".orchestrator", "debriefs", "orch", "old-story");
  const fresh = join(home, ".orchestrator", "debriefs", "orch", "new-story");
  for (const dir of [stale, fresh]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "debrief.html"), "<html></html>");
  }
  const old = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000);
  utimesSync(join(stale, "debrief.html"), old, old);
  utimesSync(stale, old, old);
  const noop = () => undefined;
  const server = new Proxy({} as PluginServerContext, {
    get: (_target, key) =>
      key === "registerSettings" ? () => new Proxy({}, { get: (_t, k) => (k === "read" ? async () => ({ status: "loading" }) : () => noop) }) : () => noop,
  });

  // Act
  const stop = contribute(server, { initiativeLoopsFile: tempLoops(), debriefHome: home });
  for (let wait = 0; wait < 50 && existsSync(stale); wait++) await new Promise((resolve) => setTimeout(resolve, 20));
  if (typeof stop === "function") stop();

  // Assert
  assert.equal(existsSync(stale), false);
  assert.equal(existsSync(fresh), true);
});
