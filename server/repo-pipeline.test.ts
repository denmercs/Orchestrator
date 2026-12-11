import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_PHASES, type PipelineConfig } from "../shared/pipeline";
import { repoAutoMerge, repoMaxFixes, repoPipelineConfig, repoPipelineErrors, repoReviewMode } from "./repo-pipeline";

const host: PipelineConfig = { enabled: true, phases: DEFAULT_PHASES, reviewRounds: 3, maxFixes: 3, closeOnMerge: true, sources: [] };

test("reads the repo's pipeline file from the worktree", () => {
  const cwd = mkdtempSync(join(tmpdir(), "repo-pipeline-"));
  assert.equal(repoPipelineConfig(host, cwd), host);
  assert.equal(repoPipelineConfig(host, null), host);
  mkdirSync(join(cwd, ".orchestrator"));
  writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), JSON.stringify({ maxFixes: 1 }));
  assert.equal(repoPipelineConfig(host, cwd).maxFixes, 1);
  writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), "{broken");
  assert.equal(repoPipelineConfig(host, cwd).maxFixes, 3);
});

test("repoMaxFixes reads the repo's CI fix limit, 0 included, else null", () => {
  const cwd = mkdtempSync(join(tmpdir(), "repo-pipeline-"));
  assert.equal(repoMaxFixes(null), null);
  assert.equal(repoMaxFixes(cwd), null);
  mkdirSync(join(cwd, ".orchestrator"));
  writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), JSON.stringify({ maxFixes: 0 }));
  assert.equal(repoMaxFixes(cwd), 0);
  assert.equal(repoPipelineConfig(host, cwd).maxFixes, 0);
  writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), JSON.stringify({ reviewRounds: 2 }));
  assert.equal(repoMaxFixes(cwd), null);
  writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), "{broken");
  assert.equal(repoMaxFixes(cwd), null);
});

test("loadPhaseConfig uses the phase's profile, else the fallback", async () => {
  const { loadPhaseConfig } = await import("./agent-runner");
  const fallback = { provider: "claude", modeId: "auto" };
  const paseo = {
    config: { get: async () => ({ daemon: { agentProfiles: [{ id: "p1", name: "fast", provider: "claude", model: "haiku" }] } }) },
  } as never;
  assert.deepEqual(await loadPhaseConfig(paseo, undefined, fallback), fallback);
  assert.deepEqual(await loadPhaseConfig(paseo, "fast", fallback), { provider: "claude/haiku" });
  assert.deepEqual(await loadPhaseConfig(paseo, "missing", fallback), fallback);
});

test("repoReviewMode reads the repo's review mode, else full", () => {
  const cwd = mkdtempSync(join(tmpdir(), "repo-pipeline-"));
  assert.equal(repoReviewMode(null), "full");
  assert.equal(repoReviewMode(cwd), "full");
  mkdirSync(join(cwd, ".orchestrator"));
  writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), JSON.stringify({ reviewRounds: 3 }));
  assert.equal(repoReviewMode(cwd), "full");
  writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), JSON.stringify({ reviewMode: "light" }));
  assert.equal(repoReviewMode(cwd), "light");
  writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), JSON.stringify({ reviewMode: "lite" }));
  assert.equal(repoReviewMode(cwd), "full");
  writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), "{broken");
  assert.equal(repoReviewMode(cwd), "full");
});

test("repoAutoMerge is on only when the repo sets it", () => {
  const cwd = mkdtempSync(join(tmpdir(), "repo-pipeline-"));
  assert.equal(repoAutoMerge(null), false);
  assert.equal(repoAutoMerge(cwd), false);
  mkdirSync(join(cwd, ".orchestrator"));
  writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), JSON.stringify({ reviewRounds: 3 }));
  assert.equal(repoAutoMerge(cwd), false);
  writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), JSON.stringify({ autoMerge: true }));
  assert.equal(repoAutoMerge(cwd), true);
  writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), JSON.stringify({ autoMerge: "yes" }));
  assert.equal(repoAutoMerge(cwd), false);
  writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), "{broken");
  assert.equal(repoAutoMerge(cwd), false);
});

test("repoPipelineErrors names each repo whose pipeline file is broken, once, and skips good, empty and missing ones", () => {
  const make = (name: string, body: string | null): string => {
    const dir = join(mkdtempSync(join(tmpdir(), "repo-pipeline-")), name);
    mkdirSync(join(dir, ".orchestrator"), { recursive: true });
    if (body !== null) writeFileSync(join(dir, ".orchestrator", "pipeline.json"), body);
    return dir;
  };
  const bad = make("bad-repo", JSON.stringify({ verify: { commands: [] } }));
  const good = make("good-repo", JSON.stringify({ maxFixes: 1 }));
  const empty = make("empty-repo", "");
  const missing = make("missing-repo", null);
  const result = repoPipelineErrors([bad, good, empty, missing, bad]);
  assert.equal(result.length, 1);
  assert.equal(result[0].repo, "bad-repo");
  assert.equal(result[0].file, join(bad, ".orchestrator", "pipeline.json"));
  assert.match(result[0].error, /^verify\.commands:/);
});
