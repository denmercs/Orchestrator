import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { featureMapFailure, prepareFeatureMap } from "./feature-map";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function put(dir: string, file: string, text: string) {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text, "utf8");
}

const state = (...ids: string[]) =>
  `## Plan\nDo it.\n\n${ids.map((id) => `**Feature:** \`${id}\``).join("\n")}\n\n## Cycles\n`;

const table = (...rows: string[]) => `| ID | Behavior | Proof |\n|---|---|---|\n${rows.join("\n")}\n`;

// A throwaway repo on a `story` branch, with a map, two spec files and a state.md holding two cards.
function worktree(options: { map?: string; ids?: string[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "feature-map-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "user.name", "t");
  appendFileSync(join(dir, ".git", "info", "exclude"), ".harness/\n");
  put(dir, "README.md", "hello\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  git(dir, "checkout", "-q", "-b", "story");
  put(dir, "docs/feature-map.md", options.map ?? table("| a | A works | server/a.test.ts |", "| b | B works | server/b.test.ts > b works |"));
  put(dir, "server/a.test.ts", "// a");
  put(dir, "server/b.test.ts", "// b");
  const text = state(...(options.ids ?? ["a", "b"]));
  put(dir, ".harness/state.md", text);
  return { dir, text };
}

test("Review passes when every card has a row and every spec file exists", async () => {
  // Arrange: a map row and spec file for each card
  const { dir, text } = worktree();
  try {
    // Act
    const result = await prepareFeatureMap(dir, "review", { base: "main", state: text });
    // Assert
    assert.deepEqual(result, { featureCheck: { status: "pass", reasons: [] } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Review fails naming a card id that has no row in the map", async () => {
  // Arrange: card `c` has no row
  const { dir, text } = worktree({ ids: ["a", "c"] });
  try {
    // Act
    const result = await prepareFeatureMap(dir, "review", { base: "main", state: text });
    // Assert
    assert.equal(result.featureCheck?.status, "fail");
    assert.match(result.featureCheck?.reasons.join("\n") ?? "", /no row for `c`/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Review fails after a spec file the map names is deleted", async () => {
  // Arrange: delete a spec file the map names
  const { dir, text } = worktree();
  try {
    rmSync(join(dir, "server", "b.test.ts"));
    // Act
    const result = await prepareFeatureMap(dir, "review", { base: "main", state: text });
    // Assert
    assert.equal(result.featureCheck?.status, "fail");
    assert.match(result.featureCheck?.reasons.join("\n") ?? "", /`b` names `server\/b\.test\.ts`, which does not exist/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Review fails when the map file is missing, and honors the featureMap path in pipeline.json", async () => {
  const { dir, text } = worktree({ map: table("| a | A | server/a.test.ts |", "| b | B | server/b.test.ts |") });
  try {
    // Arrange: the map lives at docs/feature-map.md, but the repo says to look in docs/behaviors.md, which is not there.
    put(dir, ".orchestrator/pipeline.json", JSON.stringify({ featureMap: "docs/behaviors.md" }));
    // Act + Assert
    const missing = await prepareFeatureMap(dir, "review", { base: "main", state: text });
    assert.equal(missing.featureCheck?.status, "fail");
    // Once the map is at the configured path, the same story passes.
    put(dir, "docs/behaviors.md", table("| a | A | server/a.test.ts |", "| b | B | server/b.test.ts |"));
    const found = await prepareFeatureMap(dir, "review", { base: "main", state: text });
    assert.equal(found.featureCheck?.status, "pass");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("A runtime-only card passes for a UI story and fails for a non-UI one", async () => {
  // Arrange: a runtime-only row; the second worktree touches a UI file
  const runtimeMap = table("| a | A | runtime: checkout (UI only) |");
  const plain = worktree({ map: runtimeMap, ids: ["a"] });
  const ui = worktree({ map: runtimeMap, ids: ["a"] });
  try {
    put(ui.dir, "src/Page.tsx", "export {}");
    // Act
    const nonUi = await prepareFeatureMap(plain.dir, "review", { base: "main", state: plain.text });
    const uiStory = await prepareFeatureMap(ui.dir, "review", { base: "main", state: ui.text });
    // Assert
    assert.equal(nonUi.featureCheck?.status, "fail");
    assert.equal(uiStory.featureCheck?.status, "pass");
  } finally {
    rmSync(plain.dir, { recursive: true, force: true });
    rmSync(ui.dir, { recursive: true, force: true });
  }
});

test("A story without cards gets nothing from Review or Implement", async () => {
  const { dir } = worktree();
  try {
    // Arrange + Act + Assert: no card lines in the plan
    const noCards = "## Plan\nNothing here.\n\n## Cycles\n";
    assert.deepEqual(await prepareFeatureMap(dir, "review", { base: "main", state: noCards }), {});
    assert.deepEqual(await prepareFeatureMap(dir, "implement", { base: "main", state: noCards }), {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Implement gets the map path and card ids, with the configured path when there is one", async () => {
  // Arrange
  const { dir, text } = worktree();
  try {
    // Act + Assert: default path, then the configured one
    assert.deepEqual(await prepareFeatureMap(dir, "implement", { base: "main", state: text }), {
      featureMap: { path: "docs/feature-map.md", ids: ["a", "b"] },
    });
    put(dir, ".orchestrator/pipeline.json", JSON.stringify({ featureMap: "docs/behaviors.md" }));
    assert.deepEqual(await prepareFeatureMap(dir, "implement", { base: "main", state: text }), {
      featureMap: { path: "docs/behaviors.md", ids: ["a", "b"] },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Other steps get nothing, even with cards", async () => {
  const { dir, text } = worktree();
  try {
    // Act + Assert
    assert.deepEqual(await prepareFeatureMap(dir, "plan", { base: "main", state: text }), {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("featureMapFailure gives Review a failing verdict naming the error, other steps nothing", () => {
  // Arrange + Act
  const review = featureMapFailure("review", new Error("boom"));
  // Assert
  assert.equal(review.featureCheck?.status, "fail");
  assert.match(review.featureCheck?.reasons.join("\n") ?? "", /boom/);
  assert.deepEqual(featureMapFailure("implement", new Error("boom")), {});
});
