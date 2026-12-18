import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { seatModel } from "./factory-seat-model.mjs";

const PIPELINE = {
  steps: {
    plan: { provider: "cursor/gemini-4-neon", thinkingOptionId: "medium" },
    review: { provider: "cursor/gemini-4-neon", thinkingOptionId: "medium" },
    implement: { provider: "cursor/composer-2.5" },
  },
  seats: { reviewer: { provider: "cursor/gemini-4-neon", thinkingOptionId: "medium" } },
};

function withRepo(pipeline, fn) {
  const root = mkdtempSync(join(tmpdir(), "seat-model-"));
  try {
    if (pipeline !== null) {
      const dir = join(root, ".harness", "factory", "missions", "quickpress-rea");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "pipeline.json"), typeof pipeline === "string" ? pipeline : JSON.stringify(pipeline));
    }
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("spawn-factory-seat: a quickpress-rea reviewer takes Gemini 4 Neon from pipeline.json, other seats Composer 2.5", () => {
  withRepo(PIPELINE, (root) => {
    assert.deepEqual(seatModel(root, "quickpress-rea", "reviewer"), { provider: "cursor/gemini-4-neon", thinkingOptionId: "medium" });
    for (const seat of ["qa", "builder", "design"]) {
      assert.deepEqual(seatModel(root, "quickpress-rea", seat), { provider: "cursor/composer-2.5", thinkingOptionId: "medium" }, seat);
    }
  });
});

test("spawn-factory-seat: other missions keep the built-in table", () => {
  withRepo(PIPELINE, (root) => {
    assert.deepEqual(seatModel(root, "hearthplay-e4", "reviewer"), { provider: "cursor/grok-4.7" });
    assert.deepEqual(seatModel(root, "quickpress", "qa"), { provider: "cursor/composer-2.5" });
  });
});

test("spawn-factory-seat: a quickpress-rea seat is refused on a missing file or a model outside the allowed four", () => {
  withRepo(null, (root) => assert.match(seatModel(root, "quickpress-rea", "reviewer").refused, /has no/));
  withRepo("{ nope", (root) => assert.match(seatModel(root, "quickpress-rea", "reviewer").refused, /not valid JSON/));
  withRepo({ ...PIPELINE, seats: { reviewer: { provider: "cursor/grok-4.7" } } }, (root) =>
    assert.match(seatModel(root, "quickpress-rea", "reviewer").refused, /grok-4\.7 is not allowed/),
  );
  withRepo({ ...PIPELINE, steps: { ...PIPELINE.steps, implement: { provider: "claude/claude-opus-5-5" } } }, (root) =>
    assert.match(seatModel(root, "quickpress-rea", "builder").refused, /claude-opus-5-5 is not allowed/),
  );
  withRepo({ ...PIPELINE, seats: { reviewer: { provider: "cursor/gemini-4-neon", thinkingOptionId: "high" } } }, (root) =>
    assert.match(seatModel(root, "quickpress-rea", "reviewer").refused, /thinking high/),
  );
});

test("spawn-factory-seat: Kiro Opus reviews and Sonnet builds, with no thinking setting passed", () => {
  const kiro = {
    steps: { plan: { provider: "kiro/claude-opus-5.5" }, review: { provider: "kiro/claude-opus-5.5" }, implement: { provider: "kiro/claude-sonnet-5.5" } },
    seats: { reviewer: { provider: "kiro/claude-opus-5.5" } },
  };
  withRepo(kiro, (root) => {
    assert.deepEqual(seatModel(root, "quickpress-rea", "reviewer"), { provider: "kiro/claude-opus-5.5" });
    for (const seat of ["qa", "builder", "design"]) {
      assert.deepEqual(seatModel(root, "quickpress-rea", seat), { provider: "kiro/claude-sonnet-5.5" }, seat);
    }
  });
  withRepo({ ...kiro, seats: { reviewer: { provider: "kiro/claude-haiku-5.5" } } }, (root) =>
    assert.match(seatModel(root, "quickpress-rea", "reviewer").refused, /claude-haiku-5\.5 is not allowed/),
  );
});

test("spawn-factory-seat: Antigravity models default to full-access mode and refuse unlisted models", () => {
  const agy = {
    steps: {
      plan: { provider: "antigravity/gemini-4-neon", thinkingOptionId: "medium" },
      review: { provider: "antigravity/gemini-4-neon", thinkingOptionId: "medium" },
      implement: { provider: "antigravity/gemini-helium" },
    },
    seats: {
      reviewer: { provider: "antigravity/gemini-4-neon", thinkingOptionId: "medium" },
      qa: { provider: "antigravity/gemini-pro-orchestrator-neon" },
    },
  };
  withRepo(agy, (root) => {
    assert.deepEqual(seatModel(root, "quickpress-rea", "reviewer"), {
      provider: "antigravity/gemini-4-neon",
      modeId: "full-access",
      thinkingOptionId: "medium",
    });
    assert.deepEqual(seatModel(root, "quickpress-rea", "builder"), {
      provider: "antigravity/gemini-helium",
      modeId: "full-access",
    });
    assert.deepEqual(seatModel(root, "quickpress-rea", "qa"), {
      provider: "antigravity/gemini-pro-orchestrator-neon",
      modeId: "full-access",
    });
  });
  withRepo({ ...agy, seats: { reviewer: { provider: "antigravity/gemini-4-hydrogen" } } }, (root) =>
    assert.match(seatModel(root, "quickpress-rea", "reviewer").refused, /gemini-4-hydrogen is not allowed/),
  );
});
