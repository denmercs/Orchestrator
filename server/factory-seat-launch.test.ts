import assert from "node:assert/strict";
import { test } from "node:test";
import type { FactorySlice } from "../shared/factory";
import { launcher } from "./factory-seat-launch";
import type { TickPaseo } from "./factory-tick";

test("launcher names the missing steps port instead of failing later on undefined", () => {
  // A handle that can't run loop steps has no `steps`; the launcher must refuse it up front.
  assert.throws(() => launcher("/nowhere", {} as FactorySlice, {} as TickPaseo, {} as never), /ports\.steps is missing/);
});
