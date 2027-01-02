import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, test } from "node:test";
import {
  applyFactoryManager,
  ensureManager,
  managerModels,
  managerTitle,
  FACTORY_MANAGER_ENV,
  REPO_MANAGER_MODELS,
  hearthplayStepConfig,
  wiscodesQuickpressStepConfig,
  isGihimoRepo,
  isOrchestratorRepo,
  sliceRepoRoot,
  usesProductPlanReviewDefaults,
  type ManagerPaseo,
  steerManager,
  SYSTEM_TAG,
} from "./manager";
import { HEARTHPLAY_E4_MISSION } from "./slice-workspace";
import { WISCODES_QUICKPRESS_MISSION } from "../mission-hooks";

const marked = (systemPrompt?: string) => ({
  config: { provider: "claude", ...(systemPrompt ? { systemPrompt } : {}) },
  env: { [FACTORY_MANAGER_ENV]: "1" },
});

// The three limits from the plan's Manager section, each by a distinctive phrase.
const limits = [
  /do not edit product code/i,
  /do not tell a worker to rewrite `culture\.md` or seat notes/i,
  /do not treat another agent's approval as permission to merge/i,
];

test("applyFactoryManager gives a marked request the manager prompt as its system prompt", () => {
  const prompt = applyFactoryManager(marked()).config.systemPrompt ?? "";
  assert.match(prompt, /\.harness\/factory\//);
  for (const limit of limits) assert.match(prompt, limit);
});

test("applyFactoryManager explains event-driven waiting instead of schedule polling", () => {
  const prompt = applyFactoryManager(marked()).config.systemPrompt ?? "";
  assert.match(prompt, /notifyOnFinish: true/);
  assert.match(prompt, /notifyOnFinish: false/);
  assert.match(prompt, /empty acknowledgment replies/i);
  assert.match(prompt, /schedule/);
  assert.match(prompt, /get_agent_status/);
});

test("applyFactoryManager explains the [system] tag: lines starting with it come from the factory's code, not the human", () => {
  const prompt = applyFactoryManager(marked()).config.systemPrompt ?? "";
  assert.match(prompt, /\[system\]/);
  assert.match(prompt, /factory's own code/i);
  assert.match(prompt, /not the human/i);
});

test("applyFactoryManager appends the manager prompt after an existing system prompt", () => {
  const prompt = applyFactoryManager(marked("Be brief.")).config.systemPrompt ?? "";
  assert.ok(prompt.startsWith("Be brief.\n\n"));
  for (const limit of limits) assert.match(prompt, limit);
});

test("applyFactoryManager returns an unmarked request as the same object", () => {
  const plain = { config: { provider: "claude", systemPrompt: "Be brief." }, env: { OTHER: "1" } };
  assert.equal(applyFactoryManager(plain), plain);
  const off = { config: { provider: "claude" }, env: { [FACTORY_MANAGER_ENV]: "0" } };
  assert.equal(applyFactoryManager(off), off);
});

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// A real temp root, a checkout of this repo (by its package name) unless `orchestrator` is false; with `agent` set it
// also has a factory whose manager.md holds that id.
// A factory's manager.md names `model` (default Composer, the repo default; "" for none) and `agent` when given.
function tempRoot(factory: boolean, agent?: string, orchestrator = true, model = "cursor/composer-2.5") {
  const root = mkdtempSync(join(tmpdir(), "manager-"));
  roots.push(root);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: orchestrator ? "@denmercs/orchestrator" : "some-other-repo" }));
  if (factory) {
    mkdirSync(join(root, ".harness", "factory"), { recursive: true });
    const fields = [agent && `agent: ${agent}`, model && `model: ${model}`].filter(Boolean);
    if (fields.length) writeFileSync(join(root, ".harness", "factory", "manager.md"), `---\n${fields.join("\n")}\n---\n`);
  }
  return root;
}
const managerFile = (root: string) => readFileSync(join(root, ".harness", "factory", "manager.md"), "utf8");

type Created = Parameters<ManagerPaseo["agents"]["create"]>[0];

// A fake Paseo: `known` maps session ids to their state (absent = Paseo has no such session), `failing` provider names
// reject their create, `refreshError` makes every refresh throw.
function fakePaseo(known: Record<string, { status: string; archivedAt?: string | null }> = {}, failing: string[] = [], refreshError?: Error) {
  const created: Created[] = [];
  const sent: { id: string; text: string; options: unknown }[] = [];
  const paseo: ManagerPaseo = {
    agents: {
      ref: (id) => ({
        send: async (text, options) => {
          sent.push({ id, text, options });
        },
        refresh: async () => {
          if (refreshError) throw refreshError;
          return known[id] ? { agent: known[id] } : null;
        },
      }),
      create: async (request) => {
        created.push(request);
        await new Promise((resolve) => setImmediate(resolve));
        // The real client's check (parseProviderModel in @getpaseo/client).
        if (!/^[^/]+\/[^/]+$/.test(request.config.provider)) throw new Error('Expected config.provider in "provider/model" format');
        const provider = request.config.provider.split("/")[0];
        if (failing.includes(provider)) throw new Error(`${provider} is unavailable`);
        return { id: `new-${created.length}` };
      },
    },
  };
  return { paseo, created, sent };
}

test("sliceRepoRoot reads another checkout's package name through a worktree folder", () => {
  const home = tempRoot(false);
  const worktree = join(home, "slice-wt");
  mkdirSync(worktree, { recursive: true });
  writeFileSync(join(worktree, "package.json"), JSON.stringify({ name: "quickpress" }));
  assert.equal(sliceRepoRoot(worktree, home), worktree);
  assert.equal(isOrchestratorRepo(sliceRepoRoot(worktree, home)), false);
  assert.equal(isOrchestratorRepo(sliceRepoRoot(join(home, "missing"), home)), true);
});

test("isGihimoRepo and usesProductPlanReviewDefaults", () => {
  const gihimoPkg = tempRoot(false, undefined, false);
  writeFileSync(join(gihimoPkg, "package.json"), JSON.stringify({ name: "gihimo" }));
  assert.equal(isGihimoRepo(gihimoPkg), true);
  assert.equal(usesProductPlanReviewDefaults(gihimoPkg), false);
  const quickpress = tempRoot(false, undefined, false);
  writeFileSync(join(quickpress, "package.json"), JSON.stringify({ name: "quickpress" }));
  assert.equal(usesProductPlanReviewDefaults(quickpress), true);
  const orchestrator = tempRoot(false, undefined, true);
  assert.equal(usesProductPlanReviewDefaults(orchestrator), false);
  const noPkgRoot = tempRoot(false, undefined, false);
  const gihimoPath = join(noPkgRoot, "gihimo");
  mkdirSync(gihimoPath, { recursive: true });
  assert.equal(isGihimoRepo(gihimoPath), true);
});

test("orchestratorStepConfig: Claude on this repo even when Cursor is configured; other repos keep their config", async () => {
  const root = tempRoot(false, undefined, true);
  const cursorOnly = {
    config: {
      get: async () => ({
        daemon: {
          agentProfiles: [
            { id: "thinker", name: "Business - Thinker", provider: "cursor", model: "grok-4.7" },
            { id: "coder", name: "Business - Coder", provider: "cursor", model: "composer-2.5" },
          ],
        },
        agents: { providers: { cursor: {} } },
      }),
    },
  };
  const fallback = { provider: "claude" };
  const { orchestratorStepConfig } = await import("./manager");
  const opus = { provider: "claude/claude-opus-5-5", modeId: "auto" };
  assert.deepEqual(await orchestratorStepConfig("plan", root, cursorOnly, fallback), opus);
  assert.deepEqual(await orchestratorStepConfig("review", root, cursorOnly, fallback), opus);
  assert.deepEqual(await orchestratorStepConfig("diagnose", root, cursorOnly, fallback), opus);
  assert.deepEqual(await orchestratorStepConfig("implement", root, cursorOnly, fallback), { provider: "claude/claude-sonnet-5-5", modeId: "auto" });
  assert.deepEqual(await orchestratorStepConfig("fix", root, cursorOnly, fallback), { provider: "claude/claude-haiku-5-5", modeId: "auto" });
  assert.deepEqual(await orchestratorStepConfig("pr", root, cursorOnly, fallback), fallback);
  assert.deepEqual(await orchestratorStepConfig("plan", tempRoot(false, undefined, false), cursorOnly, fallback), fallback);
  const broken = { config: { get: async () => { throw new Error("daemon down"); } } };
  assert.deepEqual(await orchestratorStepConfig("plan", root, broken, fallback), opus);
});

test("orchestratorStepConfig: the daemon's Claude deep and fast profiles when it has them", async () => {
  const root = tempRoot(false, undefined, true);
  const agentProfiles = [
    { id: "opus", name: "Claude | Opus 5.5 - Planner", provider: "claude", model: "claude-opus-5-5", modeId: "auto" },
    { id: "sonnet", name: "Claude | Sonnet 5.5 - Coding", provider: "claude", model: "claude-sonnet-5-5", modeId: "auto" },
    { id: "c", name: "Coder", provider: "cursor", model: "composer-2.5" },
  ];
  const profiles = { config: { get: async () => ({ requestId: "r", config: { agentProfiles, providers: { cursor: {} } } }) } };
  const fallback = { provider: "claude" };
  const { orchestratorStepConfig } = await import("./manager");
  const opus = { provider: "claude/claude-opus-5-5", modeId: "auto" };
  const sonnet = { provider: "claude/claude-sonnet-5-5", modeId: "auto" };
  assert.deepEqual(await orchestratorStepConfig("plan", root, profiles, fallback), opus);
  assert.deepEqual(await orchestratorStepConfig("review", root, profiles, fallback), opus);
  assert.deepEqual(await orchestratorStepConfig("implement", root, profiles, fallback), sonnet);
  assert.deepEqual(await orchestratorStepConfig("fix", root, profiles, fallback), sonnet);
});

test("wiscodesQuickpressStepConfig: Opus 5.5 for plan, Gemini 4 Neon for review, Gemini Helium for everything else", async () => {
  const profiles = {
    config: {
      get: async () => ({
        daemon: {
          agentProfiles: [
            { id: "agent_profile_agy_thinker", name: "Antigravity - Thinker", provider: "antigravity", model: "claude-opus-5-5", modeId: "full-access", thinkingOptionId: "medium" },
            { id: "agent_profile_agy_coder", name: "Antigravity - Coder", provider: "antigravity", model: "claude-sonnet-5-5", modeId: "full-access", thinkingOptionId: "medium" },
          ],
        },
      }),
    },
  };
  const fallback = async () => ({ provider: "antigravity/claude-sonnet-5-5" });
  assert.deepEqual(await wiscodesQuickpressStepConfig("plan", WISCODES_QUICKPRESS_MISSION, profiles, fallback), {
    provider: "antigravity/claude-opus-5-5",
    modeId: "full-access",
    thinkingOptionId: "medium",
  });
  assert.deepEqual(await wiscodesQuickpressStepConfig("implement", WISCODES_QUICKPRESS_MISSION, profiles, fallback), {
    provider: "antigravity/gemini-helium",
    modeId: "full-access",
    thinkingOptionId: "medium",
  });
  assert.deepEqual(await wiscodesQuickpressStepConfig("fix", WISCODES_QUICKPRESS_MISSION, profiles, fallback), {
    provider: "antigravity/gemini-helium",
    modeId: "full-access",
    thinkingOptionId: "medium",
  });
  assert.deepEqual(await wiscodesQuickpressStepConfig("review", WISCODES_QUICKPRESS_MISSION, profiles, fallback), {
    provider: "antigravity/gemini-4-neon",
    modeId: "full-access",
    thinkingOptionId: "medium",
  });
  assert.deepEqual(await wiscodesQuickpressStepConfig("diagnose", WISCODES_QUICKPRESS_MISSION, profiles, fallback), {
    provider: "antigravity/gemini-helium",
    modeId: "full-access",
    thinkingOptionId: "medium",
  });
  assert.deepEqual(await wiscodesQuickpressStepConfig("implement", "other-mission", profiles, fallback), {
    provider: "antigravity/claude-sonnet-5-5",
  });
});

test("hearthplayStepConfig: plan on Opus, review on Grok, implement on Composer", async () => {
  const profiles = {
    config: {
      get: async () => ({
        daemon: {
          agentProfiles: [
            { id: "thinker", name: "Business - Thinker", provider: "cursor", model: "grok-4.7" },
            { id: "coder", name: "Business - Coder", provider: "cursor", model: "composer-2.5" },
            { id: "opus", name: "Opus", provider: "cursor", model: "claude-opus-5-5" },
          ],
        },
      }),
    },
  };
  const fallback = async () => ({ provider: "claude" });
  assert.deepEqual(await hearthplayStepConfig("plan", HEARTHPLAY_E4_MISSION, profiles, fallback), { provider: "cursor/claude-opus-5-5" });
  assert.deepEqual(await hearthplayStepConfig("review", HEARTHPLAY_E4_MISSION, profiles, fallback), { provider: "cursor/grok-4.7" });
  assert.deepEqual(await hearthplayStepConfig("implement", HEARTHPLAY_E4_MISSION, profiles, fallback), { provider: "cursor/composer-2.5" });
  assert.deepEqual(await hearthplayStepConfig("plan", "other-mission", profiles, fallback), { provider: "claude" });
});

test("ensureManager returns null and creates nothing when the root has no factory", async () => {
  const root = tempRoot(false);
  const { paseo, created } = fakePaseo();
  assert.equal(await ensureManager(root, paseo), null);
  assert.equal(created.length, 0);
});

test("ensureManager returns the live manager from manager.md without creating one", async () => {
  const root = tempRoot(true, "live-1");
  const { paseo, created } = fakePaseo({ "live-1": { status: "idle" } });
  assert.equal(await ensureManager(root, paseo), "live-1");
  assert.equal(created.length, 0);
});

const dead: [string, string | undefined, Record<string, { status: string; archivedAt?: string | null }>][] = [
  ["no id in manager.md", undefined, {}],
  ["an id Paseo no longer has", "gone", {}],
  ["an archived session", "old", { old: { status: "idle", archivedAt: "2026-01-01T00:00:00Z" } }],
  ["a closed, archived session", "old", { old: { status: "closed", archivedAt: "2026-01-01T00:00:00Z" } }],
  ["a session in error", "old", { old: { status: "error" } }],
];
for (const [name, agent, known] of dead) {
  test(`ensureManager creates one manager on Cursor Composer 2.5 and records it when manager.md has ${name}`, async () => {
    const root = tempRoot(true, agent);
    const { paseo, created } = fakePaseo(known);
    assert.equal(await ensureManager(root, paseo), "new-1");
    assert.deepEqual(created, [
      { cwd: root, config: REPO_MANAGER_MODELS[0], env: { [FACTORY_MANAGER_ENV]: "1" }, title: `🏭 ${basename(root)} · manager`, labels: { kind: "factory-manager" } },
    ]);
    assert.match(managerFile(root), /^agent: new-1$/m);
  });
}

test("another repo's manager runs on Cursor Composer 2.5 only, and a failed create is not retried on Claude", async () => {
  const root = tempRoot(true, undefined, false);
  const { paseo, created } = fakePaseo();
  assert.equal(await ensureManager(root, paseo), "new-1");
  assert.deepEqual(created.map((request) => request.config), REPO_MANAGER_MODELS);
  const failing = fakePaseo({}, ["cursor"]);
  await assert.rejects(ensureManager(tempRoot(true, undefined, false), failing.paseo), /cursor is unavailable/);
  assert.deepEqual(failing.created.map((request) => request.config), REPO_MANAGER_MODELS);
});

test("this repo's manager runs on Cursor Composer 2.5 only, never on Sonnet", async () => {
  const root = tempRoot(true);
  const { paseo, created } = fakePaseo({}, ["cursor"]);
  await assert.rejects(ensureManager(root, paseo), /cursor is unavailable/);
  assert.deepEqual(created.map((request) => request.config), REPO_MANAGER_MODELS);
});

const withModel = (root: string, model: string) => writeFileSync(join(root, ".harness", "factory", "manager.md"), `---\nmodel: ${model}\n---\n`);

test("ensureManager creates on manager.md's model, then that provider's defaults only", async () => {
  const root = tempRoot(true);
  withModel(root, "cursor/grok-4.7");
  const { paseo, created } = fakePaseo({}, []);
  paseo.agents.create = async (request) => {
    created.push(request);
    if (request.config.provider === "cursor/grok-4.7") throw new Error("grok is unavailable");
    return { id: `new-${created.length}` };
  };
  assert.equal(await ensureManager(root, paseo), "new-2");
  assert.deepEqual(created.map((request) => request.config), [{ provider: "cursor/grok-4.7" }, { provider: "cursor/composer-2.5" }]);
  assert.match(managerFile(root), /^agent: new-2$/m);
  assert.match(managerFile(root), /^model: cursor\/grok-4\.7$/m);
});

test("ensureManager runs a Claude model from manager.md in auto mode, with no Cursor fallback", async () => {
  const root = tempRoot(true);
  withModel(root, "claude/claude-opus-5-5");
  const { paseo, created } = fakePaseo({}, ["claude"]);
  await assert.rejects(ensureManager(root, paseo), /claude is unavailable/);
  assert.deepEqual(created.map((request) => request.config), [{ provider: "claude/claude-opus-5-5", modeId: "auto" }]);
});

test("ensureManager runs an Antigravity model from manager.md in full-access mode, with no Cursor fallback", async () => {
  const root = tempRoot(true);
  withModel(root, "antigravity/gemini-pro-orchestrator-neon");
  const { paseo, created } = fakePaseo({}, ["antigravity"]);
  await assert.rejects(ensureManager(root, paseo), /antigravity is unavailable/);
  assert.deepEqual(created.map((request) => request.config), [
    { provider: "antigravity/gemini-pro-orchestrator-neon", modeId: "full-access" },
  ]);
});

test("ensureManager prefers mission pipeline.json manager model over global manager.md model", async () => {
  const root = tempRoot(true);
  withModel(root, "cursor/composer-2.5");
  const missionDir = join(root, ".harness", "factory", "missions", "quickpress-rea");
  mkdirSync(missionDir, { recursive: true });
  writeFileSync(join(missionDir, "mission.md"), "---\nmanager: gone-mgr\n---\n\nOutcome.\n");
  writeFileSync(
    join(missionDir, "pipeline.json"),
    JSON.stringify({
      steps: { plan: { provider: "antigravity/gemini-4-neon" } },
      seats: { manager: { provider: "antigravity/gemini-pro-orchestrator-neon" } },
    }),
  );
  const { paseo, created } = fakePaseo();
  assert.equal(await ensureManager(root, paseo, "quickpress-rea"), "new-1");
  assert.deepEqual(created.map((request) => request.config), [
    { provider: "antigravity/gemini-pro-orchestrator-neon", modeId: "full-access" },
  ]);
});

test("ensureManager creates a mission's manager on the mission's own model, not manager.md's", async () => {
  const root = tempRoot(true);
  withModel(root, "antigravity/gemini-pro-orchestrator-neon");
  const missionDir = join(root, ".harness", "factory", "missions", "start-paths");
  mkdirSync(missionDir, { recursive: true });
  writeFileSync(join(missionDir, "mission.md"), "---\nmanager: gone-mgr\nmodel: claude/claude-opus-5-5\n---\n\nOutcome.\n");
  const { paseo, created } = fakePaseo();
  assert.equal(await ensureManager(root, paseo, "start-paths"), "new-1");
  assert.deepEqual(created.map((request) => request.config), [{ provider: "claude/claude-opus-5-5", modeId: "auto" }]);
});

test("ensureManager refuses a Sonnet model in manager.md rather than falling back to Composer", async () => {
  const root = tempRoot(true);
  withModel(root, "claude/claude-sonnet-5-5");
  const { paseo, created } = fakePaseo();
  await assert.rejects(ensureManager(root, paseo), /no model for the factory manager: set `model: provider\/model` in manager\.md/);
  assert.equal(created.length, 0);
});

test("ensureManager refuses to create a manager when no model is named, and says where to set one", async () => {
  const root = tempRoot(true, "gone", true, "");
  const { paseo, created } = fakePaseo();
  await assert.rejects(ensureManager(root, paseo), /refused to start a manager in .*: no model for the factory manager/);
  assert.equal(created.length, 0);
  assert.match(managerFile(root), /^agent: gone$/m);
});

test("a mission's own manager with no model anywhere is refused, naming its mission.md", async () => {
  const root = tempRoot(true, undefined, true, "");
  const dir = join(root, ".harness", "factory", "missions", "m1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "mission.md"), "---\nmanager: gone-mgr\n---\n\nOutcome.\n");
  const { paseo, created } = fakePaseo();
  await assert.rejects(ensureManager(root, paseo, "m1"), /of m1: set `model: provider\/model` in missions\/m1\/mission\.md or manager\.md/);
  assert.equal(created.length, 0);
});

test("a live manager keeps working with no model named", async () => {
  const root = tempRoot(true, "live-1", true, "");
  const { paseo, created } = fakePaseo({ "live-1": { status: "idle" } });
  assert.equal(await ensureManager(root, paseo), "live-1");
  assert.equal(created.length, 0);
});

test("managerModels drops Sonnet from every list", () => {
  assert.deepEqual(managerModels("", [{ provider: "claude/claude-sonnet-5-5", modeId: "auto" }, { provider: "cursor/composer-2.5" }]), [{ provider: "cursor/composer-2.5" }]);
  assert.deepEqual(managerModels("claude/claude-sonnet-5-5", REPO_MANAGER_MODELS), REPO_MANAGER_MODELS);
});

type Listed = { id: string; status?: string; archivedAt?: string | null; cwd?: string; provider?: string; model?: string | null; labels?: Record<string, string> };

// A fake Paseo whose `agents.list` returns `listed` (cwd defaults to root), each also known to `refresh`.
function listingPaseo(root: string, listed: Listed[]) {
  const fake = fakePaseo(Object.fromEntries(listed.map((agent) => [agent.id, { status: agent.status ?? "idle", archivedAt: agent.archivedAt ?? null }])));
  fake.paseo.agents.list = async () => ({ entries: listed.map((agent) => ({ agent: { cwd: root, ...agent } })) });
  return fake;
}

test("ensureManager adopts a live manager Paseo already runs when manager.md's id is dead, and records it", async () => {
  const root = tempRoot(true, "gone");
  const { paseo, created } = listingPaseo(root, [
    { id: "seat", labels: { kind: "factory-seat" } },
    { id: "running-mgr", status: "running", provider: "cursor", model: "composer-2.5", labels: { kind: "factory-manager" } },
  ]);
  assert.equal(await ensureManager(root, paseo), "running-mgr");
  assert.equal(created.length, 0);
  assert.match(managerFile(root), /^agent: running-mgr$/m);
});

test("ensureManager never adopts a Sonnet manager, another repo's, a mission's or an archived one", async () => {
  const root = tempRoot(true);
  const { paseo, created } = listingPaseo(root, [
    { id: "sonnet-mgr", provider: "claude", model: "claude-sonnet-5-5", labels: { kind: "factory-manager" } },
    { id: "other-repo", cwd: join(tmpdir(), "elsewhere"), provider: "cursor", labels: { kind: "factory-manager" } },
    { id: "mission-mgr", provider: "cursor", labels: { kind: "factory-manager", "factory-mission": "m1" } },
    { id: "archived", provider: "cursor", archivedAt: "2026-01-01T00:00:00Z", labels: { kind: "factory-manager" } },
  ]);
  assert.equal(await ensureManager(root, paseo), "new-1");
  assert.equal(created.length, 1);
});

test("ensureManager keeps manager.md's live manager even when Paseo lists another", async () => {
  const root = tempRoot(true, "mine");
  const { paseo, created } = listingPaseo(root, [
    { id: "other", provider: "cursor", labels: { kind: "factory-manager" } },
    { id: "mine", provider: "cursor", labels: { kind: "factory-manager" } },
  ]);
  assert.equal(await ensureManager(root, paseo), "mine");
  assert.equal(created.length, 0);
});

test("ensureManager throws instead of creating a second manager when Paseo does not answer", async () => {
  const root = tempRoot(true, "live-1");
  const { paseo, created } = fakePaseo({}, [], new Error("Paseo is down"));
  await assert.rejects(ensureManager(root, paseo), /Paseo is down/);
  assert.equal(created.length, 0);
  assert.match(managerFile(root), /^agent: live-1$/m);
});

test("ensureManager gives two concurrent callers the same single new manager", async () => {
  const root = tempRoot(true);
  const { paseo, created } = fakePaseo();
  const [first, second] = await Promise.all([ensureManager(root, paseo), ensureManager(root, paseo)]);
  assert.equal(created.length, 1);
  assert.equal(first, "new-1");
  assert.equal(second, "new-1");
});

const line = "Slice 3 is blocked on a plan gate.";
const steer = { activeTurnBehavior: "steer" };

test("steerManager sends the line once, as a steer, to the manager.md id only while other sessions are live", async () => {
  const root = tempRoot(true, "mgr");
  const { paseo, created, sent } = fakePaseo({ mgr: { status: "idle" }, worker: { status: "running" }, seat: { status: "idle" } });
  assert.equal(await steerManager(root, line, paseo), true);
  assert.deepEqual(sent, [{ id: "mgr", text: `[system] ${line}`, options: steer }]);
  assert.equal(created.length, 0);
});

test("steerManager prefixes every line with the SYSTEM_TAG", async () => {
  const root = tempRoot(true, "mgr");
  const { paseo, sent } = fakePaseo({ mgr: { status: "idle" } });
  await steerManager(root, "Slice s1 was filed.", paseo);
  assert.equal(SYSTEM_TAG, "[system]");
  assert.deepEqual(sent.map((one) => one.text), ["[system] Slice s1 was filed."]);
});

test("ensureManager keeps a closed, unarchived manager: Paseo resumes it on the next send", async () => {
  const root = tempRoot(true, "idle-collected");
  const { paseo, created } = fakePaseo({ "idle-collected": { status: "closed", archivedAt: null } });
  assert.equal(await ensureManager(root, paseo), "idle-collected");
  assert.equal(created.length, 0);
  assert.match(managerFile(root), /^agent: idle-collected$/m);
});

test("steerManager sends to a closed, unarchived manager instead of replacing it", async () => {
  const root = tempRoot(true, "mgr");
  const { paseo, created, sent } = fakePaseo({ mgr: { status: "closed" } });
  assert.equal(await steerManager(root, line, paseo), true);
  assert.equal(created.length, 0);
  assert.deepEqual(sent, [{ id: "mgr", text: `[system] ${line}`, options: steer }]);
});

test("steerManager replaces a dead manager first and sends the line to the new one", async () => {
  const root = tempRoot(true, "old");
  const { paseo, created, sent } = fakePaseo({ old: { status: "error" }, worker: { status: "running" } });
  assert.equal(await steerManager(root, line, paseo), true);
  assert.equal(created.length, 1);
  assert.deepEqual(sent, [{ id: "new-1", text: `[system] ${line}`, options: steer }]);
  assert.match(managerFile(root), /^agent: new-1$/m);
});

test("steerManager returns false and sends nothing when the root has no factory", async () => {
  const root = tempRoot(false);
  const { paseo, created, sent } = fakePaseo({ worker: { status: "running" } });
  assert.equal(await steerManager(root, line, paseo), false);
  assert.equal(sent.length, 0);
  assert.equal(created.length, 0);
});

function missionFactory(root: string, globalAgent: string, missions: Record<string, string | undefined>) {
  writeFileSync(join(root, ".harness", "factory", "manager.md"), `---\nagent: ${globalAgent}\nmodel: cursor/composer-2.5\n---\n`);
  for (const [id, manager] of Object.entries(missions)) {
    const dir = join(root, ".harness", "factory", "missions", id);
    mkdirSync(dir, { recursive: true });
    const head = manager ? `---\nmanager: ${manager}\n---\n\n` : "";
    writeFileSync(join(dir, "mission.md"), `${head}Outcome for ${id}.\n`);
  }
}

test("steerManager routes to a mission manager when mission.md sets manager", async () => {
  const root = tempRoot(true);
  missionFactory(root, "repo-mgr", { "quickpress-rea": "qp-mgr" });
  const { paseo, sent } = fakePaseo({ "repo-mgr": { status: "idle" }, "qp-mgr": { status: "idle" } });
  assert.equal(await steerManager(root, "Slice s1 is ready.", paseo, "quickpress-rea"), true);
  assert.deepEqual(sent, [{ id: "qp-mgr", text: `[system] Slice s1 is ready.`, options: steer }]);
});

test("a manager's title is the factory icon, the repo name and the mission", () => {
  const root = tempRoot(true);
  missionFactory(root, "repo-mgr", { "quickpress-rea": "qp-mgr", plain: "p-mgr" });
  const repoMission = join(root, ".harness", "factory", "missions", "quickpress-rea", "mission.md");
  writeFileSync(repoMission, "---\nmanager: qp-mgr\nrepo: ~/Desktop/Projects/QuickPress/\n---\n\nOutcome.\n");
  assert.equal(managerTitle(root), `🏭 ${basename(root)} · manager`);
  assert.equal(managerTitle(root, "quickpress-rea"), "🏭 QuickPress · manager (quickpress-rea)");
  assert.equal(managerTitle(root, "plain"), `🏭 ${basename(root)} · manager (plain)`);
});

test("a mission's own manager is created with its titled name", async () => {
  const root = tempRoot(true);
  missionFactory(root, "repo-mgr", { m1: "gone-mgr" });
  const { paseo, created } = fakePaseo({ "repo-mgr": { status: "idle" } });
  await steerManager(root, "Slice s1 is ready.", paseo, "m1");
  assert.deepEqual(created.map((request) => [request.title, request.labels]), [
    [`🏭 ${basename(root)} · manager (m1)`, { kind: "factory-manager", "factory-mission": "m1" }],
  ]);
});

test("steerManager without a mission routes to manager.md", async () => {
  const root = tempRoot(true);
  missionFactory(root, "repo-mgr", { m1: "qp-mgr" });
  const { paseo, sent } = fakePaseo({ "repo-mgr": { status: "idle" }, "qp-mgr": { status: "idle" } });
  await steerManager(root, "Swept stray slice workspaces: archived 0.", paseo);
  assert.deepEqual(sent.map((item) => item.id), ["repo-mgr"]);
});

test("steerManager falls back to manager.md when the mission manager field is unset or empty", async () => {
  const root = tempRoot(true);
  missionFactory(root, "repo-mgr", { "no-mgr": undefined, "blank-mgr": "" });
  writeFileSync(join(root, ".harness", "factory", "missions", "blank-mgr", "mission.md"), "---\nmanager:\n---\n\nBlank.\n");
  const { paseo, sent } = fakePaseo({ "repo-mgr": { status: "idle" } });
  await steerManager(root, "Slice a held.", paseo, "no-mgr");
  await steerManager(root, "Slice b held.", paseo, "blank-mgr");
  assert.deepEqual(sent.map((item) => item.id), ["repo-mgr", "repo-mgr"]);
});

test("steerManager can reach two mission managers and the repo manager in one session", async () => {
  const root = tempRoot(true);
  missionFactory(root, "repo-mgr", { m1: "mgr-one", m2: "mgr-two" });
  const { paseo, sent } = fakePaseo({
    "repo-mgr": { status: "idle" },
    "mgr-one": { status: "idle" },
    "mgr-two": { status: "idle" },
  });
  await steerManager(root, "Slice s1 held.", paseo, "m1");
  await steerManager(root, "Slice s2 held.", paseo, "m2");
  await steerManager(root, "Sweep done.", paseo);
  assert.deepEqual(sent.map((item) => item.id), ["mgr-one", "mgr-two", "repo-mgr"]);
});

test("ensureManager starts the manager in the workspace already open on the root, so a failed create adds no workspace", async () => {
  const root = tempRoot(true);
  const { paseo, created } = fakePaseo({}, ["cursor"]);
  const inWorkspace: { workspace: string; provider: string }[] = [];
  paseo.workspaces = {
    list: async () => ({ entries: [{ id: "wks-root", workspaceDirectory: `${root}/` }] }),
    ref: (workspace) => ({
      agents: {
        create: async (options) => {
          inWorkspace.push({ workspace, provider: options.config.provider });
          throw new Error("cursor is unavailable");
        },
      },
    }),
  };
  await assert.rejects(ensureManager(root, paseo), /cursor is unavailable/);
  assert.deepEqual(created, []);
  assert.deepEqual(inWorkspace, [{ workspace: "wks-root", provider: REPO_MANAGER_MODELS[0].provider }]);
});

const initiativeRoot = (models: string | null) => {
  const root = tempRoot(false);
  const dir = join(root, ".harness", "initiatives", "test-orchestrator");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "initiative.md"), `---\ntracker: local\n${models === null ? "" : `models: ${models}\n`}---\n\n# Initiative\n`);
  return root;
};

test("claudeOnlyStepConfig: Opus plans, diagnoses and reviews, Sonnet implements, Haiku fixes CI, no Cursor", async () => {
  const { claudeOnlyStepConfig } = await import("./manager");
  const root = initiativeRoot("claude");
  const at = (step: Parameters<typeof claudeOnlyStepConfig>[0]) => claudeOnlyStepConfig(step, root, "test-orchestrator");
  assert.deepEqual(at("plan"), { provider: "claude/claude-opus-5-5", modeId: "auto" });
  assert.deepEqual(at("diagnose"), { provider: "claude/claude-opus-5-5", modeId: "auto" });
  assert.deepEqual(at("review"), { provider: "claude/claude-opus-5-5", modeId: "auto" });
  assert.deepEqual(at("implement"), { provider: "claude/claude-sonnet-5-5", modeId: "auto" });
  assert.deepEqual(at("fix"), { provider: "claude/claude-haiku-5-5", modeId: "auto" });
  assert.equal(at("pr"), null);
  for (const step of ["plan", "diagnose", "review", "implement", "fix"] as const) {
    assert.doesNotMatch(at(step)?.provider ?? "", /cursor/);
  }
});

test("claudeOnlyStepConfig: null without the opt-in, for another initiative, or a bad slug", async () => {
  const { claudeOnlyStepConfig, claudeOnlyInitiative } = await import("./manager");
  assert.equal(claudeOnlyStepConfig("plan", initiativeRoot(null), "test-orchestrator"), null);
  assert.equal(claudeOnlyStepConfig("plan", initiativeRoot("cursor"), "test-orchestrator"), null);
  const root = initiativeRoot("Claude");
  assert.equal(claudeOnlyInitiative(root, "test-orchestrator"), true);
  assert.equal(claudeOnlyInitiative(root, "other"), false);
  assert.equal(claudeOnlyInitiative(root, "../test-orchestrator"), false);
  assert.equal(claudeOnlyInitiative(null, "test-orchestrator"), false);
});
