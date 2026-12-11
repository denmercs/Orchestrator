import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "./index.server";

// Safety net for splitting index.server.ts: the RPC surface must not change.
const EXPECTED_RPC_NAMES: string[] = [
  "orchestration.context.act",
  "orchestration.context.sessions",
  "orchestration.context.summary",
  "orchestration.control.act",
  "orchestration.control.badge",
  "orchestration.daily-verse",
  "orchestration.epic-boards",
  "orchestration.epic-delete-initiative",
  "orchestration.factory.file-initiative",
  "orchestration.factory.file-slice",
  "orchestration.folders",
  "orchestration.gates.act",
  "orchestration.harness-create-epic",
  "orchestration.harness-initiatives",
  "orchestration.harness-open-plan",
  "orchestration.harness-plan-phase",
  "orchestration.harness-refresh-plan",
  "orchestration.initiative-loop.start",
  "orchestration.initiative-loop.stop",
  "orchestration.jira-board",
  "orchestration.jira-boards",
  "orchestration.jira-move",
  "orchestration.jira-prs",
  "orchestration.loop-tree.copy",
  "orchestration.loop-tree.export",
  "orchestration.loop-tree.get",
  "orchestration.loop-tree.import",
  "orchestration.loop-tree.reset",
  "orchestration.loop-tree.save",
  "orchestration.mcp-scope-register",
  "orchestration.naming.branch-initials",
  "orchestration.obsidian.detect",
  "orchestration.obsidian.templates",
  "orchestration.parents",
  "orchestration.pipeline.catalog",
  "orchestration.pipeline.registry.search",
  "orchestration.pipeline.repo-errors",
  "orchestration.pipeline.source.add",
  "orchestration.pipeline.source.check",
  "orchestration.pipeline.source.remove",
  "orchestration.pipeline.start",
  "orchestration.prod-pulse",
  "orchestration.prod-pulse.automation",
  "orchestration.promote.session-to-story",
  "orchestration.replay.start",
  "orchestration.schedules",
  "orchestration.skills.attach",
  "orchestration.slack-drawer.dismiss",
  "orchestration.slack-drawer.get",
  "orchestration.slack-drawer.refresh",
  "orchestration.speak-replies.set",
  "orchestration.speak-replies.state",
  "orchestration.standup.merged",
  "orchestration.standup.todos.list",
  "orchestration.standup.todos.save",
  "orchestration.standup.upsert",
  "orchestration.standup.work",
  "orchestration.start-ticket",
  "orchestration.story.context",
  "orchestration.sulti-panel.read",
  "orchestration.sulti-panel.rephrase",
  "orchestration.sulti-strip.read",
  "orchestration.sulti-strip.send",
  "orchestration.usage.plan",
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
];

const quietSpeaker = (readClip: () => string | undefined) => {
  const worker = { ready: () => false, render: async () => "" };
  return { chatterbox: worker, kokoro: worker, readClip, now: Date.now, sleep: async () => undefined, start: () => undefined, stop: () => undefined };
};

const madeDirs: string[] = [];
after(() => madeDirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function registeredRpcNames(): string[] {
  const names: string[] = [];
  const noop: () => unknown = () => noop;
  const server = new Proxy({} as PluginServerContext, {
    get: (_target, key) => {
      if (key === "handle") return (rpc: { name: string }) => void names.push(rpc.name);
      if (key === "registerSettings") return () => new Proxy({}, { get: (_t, k) => (k === "read" ? async () => ({ status: "loading" }) : noop) });
      return noop;
    },
  });
  const dir = mkdtempSync(join(tmpdir(), "loops-registry-"));
  madeDirs.push(dir);
  const dispose = contribute(server, { initiativeLoopsFile: join(dir, "initiative-loops.json"), speakerPorts: quietSpeaker });
  // Release the settings subscriptions, mic-off gate and timers so they do not outlive this call.
  if (typeof dispose === "function") dispose();
  return names;
}

test("contribute registers exactly the 74 known RPCs, each once", () => {
  const names = registeredRpcNames();
  const duplicates = names.filter((n, i) => names.indexOf(n) !== i);
  assert.deepEqual(duplicates, [], "registered twice");
  assert.equal(EXPECTED_RPC_NAMES.length, 74);
  assert.deepEqual([...names].sort(), EXPECTED_RPC_NAMES);
});

// The split's point: index.server.ts stays setup + singletons + registrar order + cleanup, and no new file grows into a second one.
const lineCount = (file: string) => readFileSync(join(process.cwd(), file), "utf8").split("\n").length;
const SPLIT_FILES = [
  "server/rpc/deps.ts",
  "server/rpc/loop.ts",
  "server/rpc/control-room.ts",
  "server/rpc/context.ts",
  "server/rpc/skills.ts",
  "server/rpc/jira.ts",
  "server/rpc/slack-memory.ts",
  "server/today/rpc.ts",
  "server/voice/rpc.ts",
  "server/plugin/events.ts",
  "server/plugin/timers.ts",
];

test("index.server.ts is under 400 lines and each file split out of it is under 700", () => {
  assert.ok(lineCount("index.server.ts") < 400, `index.server.ts has ${lineCount("index.server.ts")} lines`);
  for (const file of SPLIT_FILES) assert.ok(lineCount(file) < 700, `${file} has ${lineCount(file)} lines`);
});
