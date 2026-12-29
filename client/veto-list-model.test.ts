import assert from "node:assert/strict";
import { test } from "node:test";
import type { VetoItem } from "../shared/veto-list";
import { vetoRow } from "./veto-list-model";

const item = (rest: Partial<VetoItem> = {}): VetoItem => ({
  repo: "/repo",
  id: "corrections/testing/mock-the-clock",
  kind: "activated",
  category: "testing",
  area: "server",
  phrase: "Mock the clock in tests",
  count: 3,
  at: "2026-12-28",
  ...rest,
});

test("each kind gets its tag", () => {
  assert.deepEqual(
    (["activated", "rewritten", "promoted"] as const).map((kind) => vetoRow(item({ kind })).tag),
    ["Activated", "Rewritten", "Promoted"],
  );
});

test("the text is the phrase and the meta lists category, area, count and date", () => {
  assert.deepEqual(vetoRow(item()), {
    tag: "Activated",
    text: "Mock the clock in tests",
    meta: "testing · server · 3× · 2026-12-28",
  });
});

test("a note with no area says so", () => {
  assert.equal(vetoRow(item({ area: null })).meta, "testing · no area · 3× · 2026-12-28");
});

test("a rewritten fact has no category, so the meta skips it instead of opening with a separator", () => {
  assert.equal(vetoRow(item({ category: "", kind: "rewritten" })).meta, "server · 3× · 2026-12-28");
});
