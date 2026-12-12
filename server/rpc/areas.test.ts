import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerContext } from "./context";
import { registerControlRoom } from "./control-room";
import { createHandles, createVoiceOut, type RpcDeps } from "./deps";
import { registerJira } from "./jira";
import { registerLoop } from "./loop";
import { registerSkills } from "./skills";
import { getRepoPipelineErrors } from "../../shared/pipeline";
import { registerSlackAndMemory } from "./slack-memory";
import { registerToday } from "../today/rpc";
import { registerVoice } from "../voice/rpc";

// Every folder a test makes is removed when the file ends.
const madeDirs: string[] = [];
const scratch = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  madeDirs.push(dir);
  return dir;
};
after(() => madeDirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

// Each registrar must register exactly its area's RPC names, so a handler can't slip into the wrong area.
function namesDeps(): RpcDeps {
  return {
    readPipelineValues: async () => null,
    readPipeline: async () => null,
    readAgentConfig: async () => ({}) as never,
    boardSettings: { read: async () => ({ status: "ready", values: {} }) as never, subscribe: () => () => undefined } as never,
    handles: createHandles(),
    voiceOut: createVoiceOut(),
    voiceSetting: { read: async () => ({ status: "loading" }) as never, subscribe: () => () => undefined } as never,
    voice: {},
    connection: { rememberPaseo: () => undefined } as never,
    contextWatch: {} as never,
    readPolicy: async () => ({}) as never,
    readLoopSetting: async () => ({}) as never,
    readRunnerProfileId: async () => "",
    loop: { rememberPaseo: () => undefined } as never,
    pulseSettings: { read: async () => ({ status: "ready", values: { autoSchedule: false } }) as never, subscribe: () => () => undefined } as never,
    readInitials: async () => "",
    readHarness: async () => ({ repo: "", epic: "" }),
    readLoopConfig: async () => ({}) as never,
    readCost: { cap: () => 0, rows: () => [] },
    controlRoom: {},
    readLoopStepAgentConfig: async () => ({}) as never,
    initiativeLoop: {} as never,
    loopTrees: {} as never,
    testHooks: {},
  };
}

function namesRegisteredBy(register: (server: PluginServerContext, deps: RpcDeps) => void): string[] {
  const names: string[] = [];
  const server = { handle: (rpc: { name: string }) => void names.push(rpc.name) } as unknown as PluginServerContext;
  register(server, namesDeps());
  return names.sort();
}

test("registerSkills registers the 8 skill and pipeline-start RPCs", () => {
  assert.deepEqual(namesRegisteredBy(registerSkills), [
    "orchestration.pipeline.catalog",
    "orchestration.pipeline.registry.search",
    "orchestration.pipeline.repo-errors",
    "orchestration.pipeline.source.add",
    "orchestration.pipeline.source.check",
    "orchestration.pipeline.source.remove",
    "orchestration.pipeline.start",
    "orchestration.skills.attach",
  ]);
});

test("registerJira registers the schedules, parents and 4 Jira RPCs", () => {
  assert.deepEqual(namesRegisteredBy(registerJira), [
    "orchestration.jira-board",
    "orchestration.jira-boards",
    "orchestration.jira-move",
    "orchestration.jira-prs",
    "orchestration.parents",
    "orchestration.schedules",
  ]);
});

test("registerContext registers the context sessions, summary, plan usage and story context RPCs", () => {
  assert.deepEqual(namesRegisteredBy(registerContext), [
    "orchestration.context.sessions",
    "orchestration.context.summary",
    "orchestration.story.context",
    "orchestration.usage.plan",
  ]);
});

test("registerControlRoom registers the context, gate, control action and badge RPCs and returns stop", () => {
  let returned: unknown;
  const names = namesRegisteredBy((server, deps) => {
    returned = registerControlRoom(server, deps);
  });
  assert.deepEqual(names, [
    "orchestration.context.act",
    "orchestration.control.act",
    "orchestration.control.badge",
    "orchestration.gates.act",
  ]);
  assert.deepEqual(Object.keys(returned as object), ["stop"]);
  // Nothing started the console server, so stopping is a safe no-op.
  assert.equal((returned as { stop: () => void }).stop(), undefined);
});

test("registerSlackAndMemory registers the 3 Slack drawer RPCs and the memory replay", () => {
  assert.deepEqual(namesRegisteredBy(registerSlackAndMemory), [
    "orchestration.replay.start",
    "orchestration.slack-drawer.dismiss",
    "orchestration.slack-drawer.get",
    "orchestration.slack-drawer.refresh",
  ]);
});

test("registerToday registers the verse, prod pulse, standup, Obsidian, templates and merged PR RPCs and returns the pulse cleanup", () => {
  let unsubscribed = 0;
  let cleanup: unknown;
  const names = namesRegisteredBy((server, deps) => {
    const pulseSettings = {
      read: async () => ({ status: "ready", values: { autoSchedule: false } }),
      subscribe: () => () => void (unsubscribed += 1),
    } as never;
    cleanup = registerToday(server, { ...deps, pulseSettings });
  });
  assert.deepEqual(names, [
    "orchestration.daily-verse",
    "orchestration.folders",
    "orchestration.obsidian.detect",
    "orchestration.obsidian.templates",
    "orchestration.prod-pulse",
    "orchestration.prod-pulse.automation",
    "orchestration.standup.merged",
    "orchestration.standup.todos.list",
    "orchestration.standup.todos.save",
    "orchestration.standup.upsert",
    "orchestration.standup.work",
  ]);
  assert.equal(typeof cleanup, "function");
  (cleanup as () => void)();
  assert.equal(unsubscribed, 1);
});

test("registerLoop registers the 21 initiative, phase, loop-tree, start/stop, filing and phase plan RPCs and returns what the timers use", () => {
  let returned: unknown;
  const names = namesRegisteredBy((server, deps) => {
    returned = registerLoop(server, deps);
  });
  assert.deepEqual(names, [
    "orchestration.epic-boards",
    "orchestration.epic-delete-initiative",
    "orchestration.factory.file-initiative",
    "orchestration.factory.file-slice",
    "orchestration.harness-create-epic",
    "orchestration.harness-initiatives",
    "orchestration.harness-open-plan",
    "orchestration.harness-plan-phase",
    "orchestration.harness-refresh-plan",
    "orchestration.initiative-loop.start",
    "orchestration.initiative-loop.stop",
    "orchestration.loop-tree.copy",
    "orchestration.loop-tree.export",
    "orchestration.loop-tree.get",
    "orchestration.loop-tree.import",
    "orchestration.loop-tree.reset",
    "orchestration.loop-tree.save",
    "orchestration.mcp-scope-register",
    "orchestration.naming.branch-initials",
    "orchestration.promote.session-to-story",
    "orchestration.start-ticket",
  ]);
  assert.deepEqual(Object.keys(returned as object).sort(), ["createPhase", "fileForManager", "startLoop"]);
});

test("handles start empty and voiceOut forwards to whatever is bound later", () => {
  const handles = createHandles();
  assert.deepEqual(handles, { pipeline: null, voice: null, helper: null, replay: null });
  const out = createVoiceOut();
  assert.equal(out.nudgeLive("s", "line"), false);
  const seen: unknown[] = [];
  out.bind({ publish: (events) => void seen.push(...events), nudgeLive: () => true });
  out.publish([{ type: "notice", kind: "costCap", sessionId: "s" }]);
  assert.equal(seen.length, 1);
  assert.equal(out.nudgeLive("s", "line"), true);
});

// Stand-ins so no Python worker or timer starts: the Speaker and local playback do nothing, the hub never times out.
const quietSpeaker = (readClip: () => string | undefined) => {
  const worker = { ready: () => false, render: async () => "" };
  return { chatterbox: worker, kokoro: worker, readClip, now: Date.now, sleep: async () => undefined, start: () => undefined, stop: () => undefined };
};
const voiceStubs = (helperCwd: string): RpcDeps["voice"] => ({
  helperCwd,
  speakerPorts: quietSpeaker,
  sultiHome: scratch("sulti-home-"),
  hubPorts: { setTimer: () => () => undefined },
});

test("registerVoice registers the 16 voice and Sulti RPCs and returns what the turn hooks use", () => {
  let returned: unknown;
  const names = namesRegisteredBy((server, deps) => {
    returned = registerVoice(server, { ...deps, voice: voiceStubs(scratch("voice-helper-names-")) });
  });
  assert.deepEqual(names, [
    "orchestration.sulti-panel.read",
    "orchestration.sulti-panel.rephrase",
    "orchestration.sulti-strip.read",
    "orchestration.sulti-strip.send",
    "orchestration.speak-replies.set",
    "orchestration.speak-replies.state",
    "orchestration.voice.brief",
    "orchestration.voice.events",
    "orchestration.voice.helper.start",
    "orchestration.voice.helper.stop",
    "orchestration.voice.helper.switch",
    "orchestration.voice.interpret",
    "orchestration.voice.speak",
    "orchestration.voice.status",
    "orchestration.voice.transcribe",
    "orchestration.voice.wake-model",
  ].sort());
  assert.deepEqual(Object.keys(returned as object).sort(), ["isHelper", "onTurnEnded", "onTurnStarted", "publishInOrder", "routeTurnEnded", "stop"]);
  (returned as { stop: () => void }).stop();
});

test("registerVoice fills voiceOut so a published event reaches the Mac's events poll, and knows its helper by folder", async () => {
  const handlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
  const server = {
    handle: (rpc: { name: string }, fn: (input: unknown, ctx: unknown) => unknown) => void handlers.set(rpc.name, fn),
  } as unknown as PluginServerContext;
  const helperCwd = scratch("voice-helper-bridge-");
  const deps = { ...namesDeps(), voice: voiceStubs(helperCwd) };
  const voice = registerVoice(server, deps);
  // Arrange: registerVoice has bound the bridge, but no one is listening for a live nudge, so it counts as not delivered; act: the loop publishes a cost-cap notice through the bridge.
  assert.equal(deps.voiceOut.nudgeLive("s1", "line"), false);
  deps.voiceOut.publish([{ type: "notice", kind: "costCap", sessionId: "s1" }]);
  // Assert: the Mac's long poll reads it from the hub.
  const polled = (await handlers.get("orchestration.voice.events")!({ after: 0 }, { paseo: {} })) as { events: { type: string; kind?: string }[] };
  assert.deepEqual(polled.events.map((e) => [e.type, e.kind]), [["notice", "costCap"]]);
  assert.equal(voice.isHelper({ id: "x", cwd: helperCwd }), true);
  assert.equal(voice.isHelper({ id: "x", cwd: join(tmpdir(), "somewhere-else") }), false);
  voice.stop();
});

test("the repo-errors handler lists broken pipeline files across the Paseo projects, and answers none when the list fails", async () => {
  // Arrange: capture the handler; one project root holds a bad pipeline file.
  const handlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
  const server = {
    handle: (rpc: { name: string }, fn: (input: unknown, ctx: unknown) => unknown) => void handlers.set(rpc.name, fn),
  } as unknown as PluginServerContext;
  registerSkills(server, namesDeps());
  const root = scratch("repo-errors-");
  mkdirSync(join(root, ".orchestrator"));
  writeFileSync(join(root, ".orchestrator", "pipeline.json"), JSON.stringify({ verify: { commands: [] } }));
  const handler = handlers.get(getRepoPipelineErrors.name)!;
  // Act
  const found = (await handler({}, { paseo: { projects: { list: async () => ({ projects: [{ projectRootPath: root }] }) } } })) as { repos: { error: string }[] };
  const failed = await handler({}, { paseo: { projects: { list: async () => { throw new Error("down"); } } } });
  // Assert
  assert.equal(found.repos.length, 1);
  assert.match(found.repos[0].error, /^verify\.commands:/);
  assert.deepEqual(failed, { repos: [] });
});
