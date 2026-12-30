import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import type { FactorySlice } from "../shared/factory";
import { sliceDir } from "./factory-layout";
import { sliceCostCap } from "./factory-phases";
import { sliceSpendKey } from "./factory-seat-launch";
import type { TickPaseo } from "./factory-tick";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const put = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};

// A slice whose story is an initiative story at `phases/<phase>/stories/01.md` with `id: S1`.
function initiativeSlice(root: string, id: string, phase: string | null): FactorySlice {
  const story = phase
    ? join(root, ".harness", "initiatives", "demo", "phases", phase, "stories", "01.md")
    : join(root, "loose", "story.md");
  put(story, "---\nid: S1\nstatus: building\n---\nBody.\n");
  const dir = sliceDir(root, "m1", id);
  put(join(dir, "state.md"), `---\nphase: build\nrun: on\nstory: ${story}\n---\n`);
  return { id, mission: "m1", spec: "", design: "", proof: "", state: { phase: "build", story } as FactorySlice["state"] };
}

const row = (phase: string, costUsd: number) => ({ at: "2026-01-01T00:00:00Z", agentId: `a-${phase}`, provider: "claude", step: "implement", used: null, max: null, event: "turn" as const, initiative: "demo", story: "S1", phase, costUsd });

test("sliceSpendKey names the phase folder of an initiative story, and no phase for any other story", () => {
  const root = mkdtempSync(join(tmpdir(), "spend-key-"));
  roots.push(root);
  // Act and assert: an initiative story carries its phase, a loose story keeps the mission and slice with no phase.
  assert.deepEqual(sliceSpendKey(initiativeSlice(root, "s1", "2-x")), { initiative: "demo", story: "S1", phase: "2-x" });
  assert.deepEqual(sliceSpendKey(initiativeSlice(root, "s2", null)), { initiative: "m1", story: "s2" });
});

test("sliceCostCap: spend in another phase with the same story id does not count toward the cap", async () => {
  const root = mkdtempSync(join(tmpdir(), "spend-cap-"));
  roots.push(root);
  // Arrange: S1 in phases 1-a ($9) and 2-b ($1) of one initiative, cap $5.
  const slices = [initiativeSlice(root, "s1", "1-a"), initiativeSlice(root, "s2", "2-b")];
  const ports = { agents: { ref: () => ({ refresh: async () => undefined }) }, cost: { cap: () => 5, rows: () => [row("1-a", 9), row("2-b", 1)] } } as unknown as TickPaseo;
  // Act
  const [over, under] = [await sliceCostCap(root, slices[0], ports), await sliceCostCap(root, slices[1], ports)];
  // Assert: only the phase over the cap blocks, with cost-cap.
  assert.equal(over?.kind, "waiting");
  assert.equal(under, null);
  assert.match(readFileSync(slices[0].state.story, "utf8"), /block_kind: cost-cap/);
  assert.doesNotMatch(readFileSync(slices[1].state.story, "utf8"), /block_kind/);
});
