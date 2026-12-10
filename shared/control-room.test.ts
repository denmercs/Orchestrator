import assert from "node:assert/strict";
import { test } from "node:test";
import { CONTROL_ACTIONS, badgeLabel, cardKey, controlAct, controlActInput, controlBadge } from "./control-room";

const ref = { repo: "/work/repo", initiative: "alpha", storyId: "V1" };

test("the control actions are approve, nudge, restart, retry and leave", () => {
  // The registry's names are the contract both entry points share; a rename breaks the page.
  assert.deepEqual([...CONTROL_ACTIONS], ["approve", "nudge", "restart", "retry", "leave", "resume-stuck", "resume-paused", "raise-cap", "grant-round", "merge", "fix-conflicts"]);
});

test("controlAct input accepts each action with a story reference", () => {
  for (const action of CONTROL_ACTIONS) {
    const parsed = controlActInput.safeParse({ action, ...ref });
    assert.equal(parsed.success, true, action);
  }
  assert.equal(controlAct.name, "orchestration.control.act");
});

test("controlAct input rejects an unknown action", () => {
  const parsed = controlActInput.safeParse({ action: "delete", ...ref });
  assert.equal(parsed.success, false);
});

test("controlAct input rejects a missing storyId", () => {
  const { storyId: _omit, ...partial } = ref;
  const parsed = controlActInput.safeParse({ action: "retry", ...partial });
  assert.equal(parsed.success, false);
});

test("controlBadge is the badge RPC", () => {
  assert.equal(controlBadge.name, "orchestration.control.badge");
});

test("badgeLabel counts what needs you and what runs", () => {
  assert.equal(badgeLabel(2, 1), "2 need you · 1 running → Open Control Room");
  assert.equal(badgeLabel(0, 0), "Nothing needs you");
});

test("cardKey joins repo, initiative, story and kind with newlines", () => {
  assert.equal(cardKey(ref, "stuck"), "/work/repo\nalpha\nV1\nstuck");
});

test("controlAct input parses a merge with the head sha the person confirmed, and rejects a non-string head", () => {
  const parsed = controlActInput.safeParse({ action: "merge", ...ref, confirmed: true, headSha: "abc123" });
  assert.equal(parsed.success, true);
  assert.equal(parsed.success && "headSha" in parsed.data ? parsed.data.headSha : null, "abc123");
  assert.equal(controlActInput.safeParse({ action: "merge", ...ref, headSha: 5 }).success, false);
  assert.equal(controlActInput.safeParse({ action: "fix-conflicts", ...ref, confirmed: true }).success, true);
});

test("controlAct output carries the merge and conflict confirms", () => {
  const story = { storyId: "V1", title: "T" };
  const base = { ok: false, error: "confirm", state: null, agentId: null, undo: null };
  const merge = controlAct.output.safeParse({ ...base, confirm: { kind: "merge", story, pr: 7, headSha: "abc", ci: "green" } });
  const conflict = controlAct.output.safeParse({ ...base, confirm: { kind: "conflict", story, pr: 7, branch: "b", base: "main" } });
  assert.equal(merge.success, true);
  assert.equal(conflict.success, true);
});
