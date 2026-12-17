// loopAgents reuses S11's join: only this repo's loop agents, and only whitelisted fields leave the record.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { loopAgents, transcriptPath } from "../s11/load.mjs";

const record = (id, repo) => ({
  id,
  cwd: "/w/x",
  createdAt: "2026-10-01T00:00:00Z",
  labels: { "loop-step": "review", "loop-repo": repo, "loop-initiative": "i", "loop-story": "S1", "loop-round": "2" },
  config: { model: "m", mcpServers: { x: { env: { SECRET: "hunter2-secret" } } } },
});

test("transcriptPath slug matches Claude project folders on Windows and Mac cwd", () => {
  // Corpus joins transcripts by this path; Windows needs : and \\ normalized, Mac keeps leading-dash slug.
  const win = transcriptPath(
    { cwd: "C:\\Users\\x\\.paseo\\w", persistence: { sessionId: "s" } },
    "P",
  );
  assert.equal(win, join("P", "C--Users-x--paseo-w", "s.jsonl"));
  const mac = transcriptPath({ cwd: "/Users/x/.paseo/w", persistence: { sessionId: "s" } }, "P");
  assert.equal(mac, join("P", "-Users-x--paseo-w", "s.jsonl"));
});

test("loopAgents keeps this repo's loop agents and copies only whitelisted fields", () => {
  const root = mkdtempSync(join(tmpdir(), "loop-agents-"));
  try {
    const agentsDir = join(root, "agents");
    mkdirSync(join(agentsDir, "p"), { recursive: true });
    writeFileSync(join(agentsDir, "p", "a.json"), JSON.stringify(record("a", "/repo/this")));
    writeFileSync(join(agentsDir, "p", "b.json"), JSON.stringify(record("b", "/repo/other")));
    const out = loopAgents({ agentsDir, projectsDir: join(root, "projects"), repo: "/repo/this", until: "2026-10-09T00:00:00Z" });
    assert.deepEqual(out.map((a) => a.id), ["a"]);
    assert.equal(out[0].round, 2);
    assert.equal(out[0].repo, "/repo/this");
    assert.equal(out[0].step, "review");
    const json = JSON.stringify(out);
    for (const s of ["env", "mcpServers", "hunter2-secret", "SECRET"]) assert.ok(!json.includes(s), s);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The cutoff has no milliseconds; stamps do. As strings "…28.300Z" sorts before "…28Z", so it wrongly passed.
const CUTOFF = "2026-10-09T14:01:28Z";
const loopRecord = (id, createdAt) => ({ ...record(id, "/repo/this"), createdAt });

test("loopAgents compares createdAt with the cutoff as times: later in the cutoff second is out, exactly at it is in", () => {
  const root = mkdtempSync(join(tmpdir(), "loop-agents-"));
  try {
    const agentsDir = join(root, "agents");
    mkdirSync(join(agentsDir, "p"), { recursive: true });
    const stamps = { late: "2026-10-09T14:01:28.300Z", exact: CUTOFF, early: "2026-10-09T14:01:27.900Z" };
    for (const [id, at] of Object.entries(stamps)) writeFileSync(join(agentsDir, "p", `${id}.json`), JSON.stringify(loopRecord(id, at)));
    const run = (until) => loopAgents({ agentsDir, projectsDir: join(root, "projects"), repo: "/repo/this", until }).map((a) => a.id).sort();
    assert.deepEqual(run(CUTOFF), ["early", "exact"]);
    // "9999" is the corpus caller's open cutoff: every agent stays.
    assert.deepEqual(run("9999"), ["early", "exact", "late"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loopAgents passes the cutoff to the transcript: a call later in the cutoff second is dropped, one exactly at it is kept", () => {
  const root = mkdtempSync(join(tmpdir(), "loop-agents-"));
  try {
    const agentsDir = join(root, "agents");
    const projectsDir = join(root, "projects");
    mkdirSync(join(agentsDir, "p"), { recursive: true });
    const rec = { ...loopRecord("t", "2026-10-01T00:00:00Z"), persistence: { sessionId: "sess" } };
    writeFileSync(join(agentsDir, "p", "t.json"), JSON.stringify(rec));
    const call = (id, timestamp) => JSON.stringify({ type: "assistant", timestamp, message: { id, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } });
    const file = transcriptPath(rec, projectsDir);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, [call("late", "2026-10-09T14:01:28.300Z"), call("exact", CUTOFF), call("early", "2026-10-09T14:01:27.900Z")].join("\n") + "\n");
    const [agent] = loopAgents({ agentsDir, projectsDir, repo: "/repo/this", until: CUTOFF });
    assert.deepEqual(agent.calls.map((c) => c.at).sort(), ["2026-10-09T14:01:27.900Z", CUTOFF]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loopAgents keeps a transcript call that has no timestamp, as before the time compare", () => {
  const root = mkdtempSync(join(tmpdir(), "loop-agents-"));
  try {
    const agentsDir = join(root, "agents");
    const projectsDir = join(root, "projects");
    mkdirSync(join(agentsDir, "p"), { recursive: true });
    const rec = { ...loopRecord("n", "2026-10-01T00:00:00Z"), persistence: { sessionId: "sess" } };
    writeFileSync(join(agentsDir, "p", "n.json"), JSON.stringify(rec));
    const file = transcriptPath(rec, projectsDir);
    mkdirSync(dirname(file), { recursive: true });
    const noStamp = { type: "assistant", message: { id: "nostamp", model: "m", usage: { input_tokens: 1, output_tokens: 1 } } };
    writeFileSync(file, JSON.stringify(noStamp) + "\n");
    const [agent] = loopAgents({ agentsDir, projectsDir, repo: "/repo/this", until: CUTOFF });
    assert.equal(agent.calls.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
