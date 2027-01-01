import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_PHASES, type PipelineConfig } from "../shared/pipeline";
import { SC7_PHASE_LINE } from "../shared/repo-pipeline";
import { repoAutoMerge, repoExpectedResult, repoKnownMistakes, repoLint, repoMaxFixes, repoPipelineConfig, repoPipelineErrors, repoRelatedStory, repoReviewMode, repoSubtractLine } from "./repo-pipeline";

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

test("repoKnownMistakes is on unless the repo sets it false", () => {
  const cwd = mkdtempSync(join(tmpdir(), "repo-pipeline-"));
  assert.equal(repoKnownMistakes(null), true);
  assert.equal(repoKnownMistakes(cwd), true);
  mkdirSync(join(cwd, ".orchestrator"));
  writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), JSON.stringify({ knownMistakes: false }));
  assert.equal(repoKnownMistakes(cwd), false);
  writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), JSON.stringify({ reviewRounds: 3 }));
  assert.equal(repoKnownMistakes(cwd), true);
  writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), "{broken");
  assert.equal(repoKnownMistakes(cwd), true);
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

test("Expected result is off only when the repo sets expectedResult to false", () => {
  const cwd = mkdtempSync(join(tmpdir(), "repo-pipeline-"));
  assert.equal(repoExpectedResult(null), true);
  assert.equal(repoExpectedResult(cwd), true);
  mkdirSync(join(cwd, ".orchestrator"));
  writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), JSON.stringify({ reviewRounds: 3 }));
  assert.equal(repoExpectedResult(cwd), true);
  writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), JSON.stringify({ expectedResult: false }));
  assert.equal(repoExpectedResult(cwd), false);
  writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), "{broken");
  assert.equal(repoExpectedResult(cwd), true);
});

const makeRepo = (name: string, body: string | null): string => {
  const dir = join(mkdtempSync(join(tmpdir(), "repo-pipeline-")), name);
  mkdirSync(join(dir, ".orchestrator"), { recursive: true });
  if (body !== null) writeFileSync(join(dir, ".orchestrator", "pipeline.json"), body);
  return dir;
};

test("repoPipelineErrors names a repo whose pipeline file is broken, once however often it is listed", () => {
  // Arrange: one repo with a bad verify.commands.
  const bad = makeRepo("bad-repo", JSON.stringify({ verify: { commands: [] } }));
  // Act: list the same root twice.
  const result = repoPipelineErrors([bad, bad]);
  // Assert: one entry naming the repo, the file and the key.
  assert.equal(result.length, 1);
  assert.equal(result[0].repo, "bad-repo");
  assert.equal(result[0].file, join(bad, ".orchestrator", "pipeline.json"));
  assert.match(result[0].error, /^verify\.commands:/);
});

test("repoPipelineErrors skips good, empty and missing pipeline files", () => {
  // Arrange
  const roots = [
    makeRepo("good-repo", JSON.stringify({ maxFixes: 1 })),
    makeRepo("empty-repo", ""),
    makeRepo("missing-repo", null),
  ];
  // Act + Assert
  assert.deepEqual(repoPipelineErrors(roots), []);
});

test("repoPipelineErrors reports the read error when the pipeline file cannot be read", () => {
  // Arrange: the pipeline file path is a directory, so reading it throws.
  const dir = makeRepo("unreadable-repo", null);
  mkdirSync(join(dir, ".orchestrator", "pipeline.json"));
  // Act
  const result = repoPipelineErrors([dir]);
  // Assert
  assert.equal(result.length, 1);
  assert.equal(result[0].repo, "unreadable-repo");
  assert.ok(result[0].error.length > 0);
});

test("repoLint reads the lint command from the repo's checkout", () => {
  const cwd = mkdtempSync(join(tmpdir(), "repo-pipeline-"));
  assert.equal(repoLint(null), null);
  assert.equal(repoLint(cwd), null);
  mkdirSync(join(cwd, ".orchestrator"));
  writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), JSON.stringify({ reviewRounds: 3 }));
  assert.equal(repoLint(cwd), null);
  writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), JSON.stringify({ lint: "npx biome check" }));
  assert.equal(repoLint(cwd), "npx biome check");
  writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), "{broken");
  assert.equal(repoLint(cwd), null);
});

test("repoSubtractLine is the SC-7 line unless the repo sets its own, 0 included", () => {
  const cwd = mkdtempSync(join(tmpdir(), "repo-pipeline-"));
  assert.equal(repoSubtractLine(null), SC7_PHASE_LINE);
  assert.equal(repoSubtractLine(cwd), SC7_PHASE_LINE);
  mkdirSync(join(cwd, ".orchestrator"));
  writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), JSON.stringify({ subtractLine: 8000 }));
  assert.equal(repoSubtractLine(cwd), 8000);
  writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), JSON.stringify({ subtractLine: 0 }));
  assert.equal(repoSubtractLine(cwd), 0);
  writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), "{broken");
  assert.equal(repoSubtractLine(cwd), SC7_PHASE_LINE);
});

test("the related story block is off only when the repo sets relatedStory to false", () => {
  const cwd = mkdtempSync(join(tmpdir(), "repo-pipeline-"));
  assert.equal(repoRelatedStory(null), true);
  assert.equal(repoRelatedStory(cwd), true);
  mkdirSync(join(cwd, ".orchestrator"));
  writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), JSON.stringify({ relatedStory: false }));
  assert.equal(repoRelatedStory(cwd), false);
  writeFileSync(join(cwd, ".orchestrator", "pipeline.json"), "{broken");
  assert.equal(repoRelatedStory(cwd), true);
});
