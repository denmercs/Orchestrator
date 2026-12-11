import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { MANAGER_SESSION_MODELS, type ManagerPaseo } from "../factory-manager";
import { applySultiSession, ensureSulti, steerSulti, SULTI_DENIED_TOOLS, SULTI_SESSION_ENV } from "./sulti-session";

const marked = (systemPrompt?: string) => ({
  config: { provider: "claude", ...(systemPrompt ? { systemPrompt } : {}) },
  env: { [SULTI_SESSION_ENV]: "1" },
});

// What the Sulti prompt must say, each by a distinctive phrase: its role, then the limits.
const rules = [
  /global manager/i,
  /paseo tools/i,
  /across (all )?repos/i,
  /steer a repo's (factory )?manager/i,
  /never send[^.]*\$PASEO_AGENT_ID/i,
  /do not edit product code/i,
  /do not treat another agent's approval as permission to merge/i,
  /\[system\][^.]*factory tick/i,
  /manager's to write[^\n]*never on your own/i,
];

test("applySultiSession gives a marked request the Sulti prompt as its system prompt", () => {
  const prompt = applySultiSession(marked()).config.systemPrompt ?? "";
  for (const rule of rules) assert.match(prompt, rule);
});

test("applySultiSession appends the Sulti prompt after an existing system prompt", () => {
  const prompt = applySultiSession(marked("Be brief.")).config.systemPrompt ?? "";
  assert.ok(prompt.startsWith("Be brief.\n\n"));
  for (const rule of rules) assert.match(prompt, rule);
});

test("applySultiSession returns an unmarked request as the same object", () => {
  const plain = { config: { provider: "claude", systemPrompt: "Be brief." }, env: { OTHER: "1" } };
  assert.equal(applySultiSession(plain), plain);
  const off = { config: { provider: "claude" }, env: { [SULTI_SESSION_ENV]: "0" } };
  assert.equal(applySultiSession(off), off);
});

// True when `tool` matches a rule: an exact name, or a name starting with the part before a trailing `*`.
const deniesTool = (rules: readonly string[], tool: string): boolean =>
  rules.some((rule) => (rule.endsWith("*") ? tool.startsWith(rule.slice(0, -1)) : tool === rule));

// Every tool of the claude.ai Slack connector: the Sulti session must never be able to call one.
const SLACK_TOOLS = [
  "send_message", "send_message_draft", "read_channel", "read_thread", "search_public", "search_public_and_private",
  "schedule_message", "create_canvas", "read_canvas", "add_reaction", "search_users", "list_user_channels",
].map((name) => `mcp__claude_ai_Slack__slack_${name}`);

// Protects the hard guarantee: any Slack connector tool is denied, Paseo's own tools are not.
test("SULTI_DENIED_TOOLS denies every Slack connector tool and leaves Paseo's tools alone", () => {
  for (const tool of SLACK_TOOLS) assert.equal(deniesTool(SULTI_DENIED_TOOLS, tool), true, tool);
  assert.equal(deniesTool(SULTI_DENIED_TOOLS, "mcp__paseo__list_agents"), false);
  assert.equal(deniesTool(SULTI_DENIED_TOOLS, "mcp__claude_ai_Slackish__x"), false);
});

// Arrange a Claude request with its own provider options; act through the hook; the deny is added and nothing else lost.
test("applySultiSession denies Slack tools on a marked Claude request and keeps its other provider options", () => {
  const request: Parameters<typeof applySultiSession>[0] = { ...marked(), config: { ...marked().config, providerOptions: { extraArgs: { x: "1" } } } };
  const { providerOptions } = applySultiSession(request).config;
  assert.deepEqual(providerOptions?.disallowedTools, [...SULTI_DENIED_TOOLS]);
  assert.deepEqual(providerOptions?.extraArgs, { x: "1" });
});

// Cursor has no claude.ai connectors and a strict options schema, so a bad key could fail its create.
test("applySultiSession leaves a marked Cursor request's provider options alone", () => {
  const cursor: Parameters<typeof applySultiSession>[0] = { config: { provider: "cursor/composer" }, env: { [SULTI_SESSION_ENV]: "1" } };
  assert.equal(applySultiSession(cursor).config.providerOptions, undefined);
});

const homes: string[] = [];
afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// A real temp home; with `agent` set it already holds sulti.json naming that id.
function tempHome(agent?: string, slackDenied = true) {
  const home = mkdtempSync(join(tmpdir(), "sulti-"));
  homes.push(home);
  if (agent) writeFileSync(join(home, "sulti.json"), JSON.stringify(slackDenied ? { agent, slackDenied } : { agent }));
  return home;
}
const idFile = (home: string) => JSON.parse(readFileSync(join(home, "sulti.json"), "utf8"));

type Created = Parameters<ManagerPaseo["agents"]["create"]>[0];

// A fake Paseo: `known` maps session ids to their state (absent = Paseo has no such session), `failing` provider names
// reject their create.
function fakePaseo(known: Record<string, { status: string; archivedAt?: string | null }> = {}, failing: string[] = []) {
  const created: Created[] = [];
  const sent: { id: string; text: string }[] = [];
  const archived: string[] = [];
  const paseo: ManagerPaseo = {
    agents: {
      ref: (id) => ({
        send: async (text) => void sent.push({ id, text }),
        refresh: async () => (known[id] ? { agent: known[id] } : null),
        archive: async () => void archived.push(id),
      }),
      create: async (request) => {
        created.push(request);
        await new Promise((resolve) => setImmediate(resolve));
        if (failing.includes(request.config.provider.split("/")[0])) throw new Error("unavailable");
        return { id: `new-${created.length}` };
      },
    },
  };
  return { paseo, created, sent, archived };
}

test("ensureSulti creates the Sulti session in <home>/sulti on Sonnet and records its id in sulti.json", async () => {
  const home = tempHome();
  const { paseo, created } = fakePaseo();
  assert.equal(await ensureSulti(paseo, home), "new-1");
  assert.deepEqual(created, [
    { cwd: join(home, "sulti"), config: MANAGER_SESSION_MODELS[0], env: { [SULTI_SESSION_ENV]: "1" }, title: "Sulti", labels: { kind: "sulti" } },
  ]);
  assert.ok(existsSync(join(home, "sulti")));
  assert.deepEqual(idFile(home), { agent: "new-1", slackDenied: true });
  assert.ok(!existsSync(join(home, "manager.md")) && !existsSync(join(home, "sulti", "manager.md")));
});

test("ensureSulti falls back to Cursor Composer when the Claude create fails", async () => {
  const home = tempHome();
  const { paseo, created } = fakePaseo({}, ["claude"]);
  assert.equal(await ensureSulti(paseo, home), "new-2");
  assert.deepEqual(created.map((request) => request.config), [...MANAGER_SESSION_MODELS]);
  assert.deepEqual(idFile(home), { agent: "new-2", slackDenied: true });
});

test("ensureSulti returns the live id from sulti.json without creating one", async () => {
  const home = tempHome("live-1");
  const { paseo, created } = fakePaseo({ "live-1": { status: "idle" } });
  assert.equal(await ensureSulti(paseo, home), "live-1");
  assert.equal(created.length, 0);
});

const dead: [string, string | undefined, Record<string, { status: string; archivedAt?: string | null }>][] = [
  ["no id in sulti.json", undefined, {}],
  ["an id Paseo no longer has", "gone", {}],
  ["an archived session", "old", { old: { status: "idle", archivedAt: "2026-01-01T00:00:00Z" } }],
  ["a closed, archived session", "old", { old: { status: "closed", archivedAt: "2026-01-01T00:00:00Z" } }],
  ["a session in error", "old", { old: { status: "error" } }],
];
test("ensureSulti keeps a closed, unarchived session: Paseo resumes it on the next send", async () => {
  const home = tempHome("old");
  const { paseo, created } = fakePaseo({ old: { status: "closed" } });
  assert.equal(await ensureSulti(paseo, home), "old");
  assert.equal(created.length, 0);
});
for (const [name, agent, known] of dead) {
  test(`ensureSulti creates a fresh session and records it when sulti.json has ${name}`, async () => {
    const home = tempHome(agent);
    const { paseo, created } = fakePaseo(known);
    assert.equal(await ensureSulti(paseo, home), "new-1");
    assert.equal(created.length, 1);
    assert.deepEqual(idFile(home), { agent: "new-1", slackDenied: true });
  });
}

test("ensureSulti archives a live session recorded without the Slack deny and replaces it under the deny", async () => {
  // Arrange: a live Sulti made before the deny existed (no marker in sulti.json)
  const home = tempHome("live-1", false);
  const { paseo, created, archived } = fakePaseo({ "live-1": { status: "idle" } });
  // Act
  const id = await ensureSulti(paseo, home);
  // Assert: old one archived, a new one created, marker written
  assert.equal(id, "new-1");
  assert.deepEqual(archived, ["live-1"]);
  assert.equal(created.length, 1);
  assert.deepEqual(idFile(home), { agent: "new-1", slackDenied: true });
});

test("ensureSulti still replaces an unmarked session when the archive fails", async () => {
  const home = tempHome("live-1", false);
  const { paseo, created } = fakePaseo({ "live-1": { status: "idle" } });
  const ref = paseo.agents.ref;
  paseo.agents.ref = (id) => ({ ...ref(id), archive: async () => { throw new Error("nope"); } });
  assert.equal(await ensureSulti(paseo, home), "new-1");
  assert.equal(created.length, 1);
});

test("ensureSulti reuses a live marked session without archiving or creating", async () => {
  const home = tempHome("live-1");
  const { paseo, created, archived } = fakePaseo({ "live-1": { status: "idle" } });
  assert.equal(await ensureSulti(paseo, home), "live-1");
  assert.equal(created.length + archived.length, 0);
});

test("ensureSulti shares one create between two callers at once", async () => {
  const home = tempHome();
  const { paseo, created } = fakePaseo();
  const ids = await Promise.all([ensureSulti(paseo, home), ensureSulti(paseo, home)]);
  assert.deepEqual(ids, ["new-1", "new-1"]);
  assert.equal(created.length, 1);
});

test("steerSulti sends the live Sulti session one tagged line naming the repo and mission", async () => {
  const home = tempHome("s-1");
  const { paseo, created, sent } = fakePaseo({ "s-1": { status: "idle" } });
  assert.equal(await steerSulti("/repos/hearthplay", "Slice s1 is ready for you.", paseo, "e4", home), true);
  assert.equal(await steerSulti("/repos/orchestrator", "Swept 2.", paseo, undefined, home), true);
  assert.deepEqual(sent, [
    { id: "s-1", text: "[system] hearthplay factory, mission e4: Slice s1 is ready for you." },
    { id: "s-1", text: "[system] orchestrator factory: Swept 2." },
  ]);
  assert.equal(created.length, 0);
});

for (const [name, known] of [
  ["no sulti.json", undefined],
  ["a session Paseo doesn't have", {}],
  ["a closed session", { "s-1": { status: "closed" } }],
  ["an errored session", { "s-1": { status: "error" } }],
  ["an archived session", { "s-1": { status: "idle", archivedAt: "2026-11-01T00:00:00Z" } }],
] as const) {
  test(`steerSulti returns false and creates nothing with ${name}`, async () => {
    const home = tempHome(known ? "s-1" : undefined);
    const { paseo, created, sent } = fakePaseo(known ?? {});
    assert.equal(await steerSulti("/repos/hearthplay", "ready", paseo, undefined, home), false);
    assert.equal(created.length + sent.length, 0);
    assert.equal(existsSync(join(home, "sulti")), false);
  });
}
