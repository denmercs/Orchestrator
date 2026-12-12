import assert from "node:assert/strict";
import { test } from "node:test";
import { CONTROL_ACTIONS, badgeLabel, cardKey, controlAct, controlActInput, controlBadge } from "./control-room";

const ref = { repo: "/work/repo", initiative: "alpha", storyId: "V1" };
const phaseRef = { repo: "/work/repo", initiative: "alpha", phase: "1-meter" };

test("the control actions are approve, nudge, restart, retry and leave", () => {
  // The registry's names are the contract both entry points share; a rename breaks the page.
  assert.deepEqual([...CONTROL_ACTIONS], ["approve", "nudge", "restart", "retry", "leave", "resume-stuck", "resume-paused", "raise-cap", "grant-round", "pause-after-step", "pause-story", "resume-manager-pause", "hold-phase", "release-phase", "keep-story", "hold-story", "set-parallel", "undo", "pause-loop", "resume-loop", "merge", "fix-conflicts", "rerun-verify", "second-review"]);
});

test("controlAct input accepts each action with a story reference", () => {
  for (const action of CONTROL_ACTIONS) {
    const parsed = controlActInput.safeParse({ action, ...ref, ...phaseRef, token: "t", on: true, n: 2, from: 1 });
    assert.equal(parsed.success, true, action);
  }
  assert.equal(controlAct.name, "orchestration.control.act");
});

test("pause-after-step needs a boolean on; the other actions don't", () => {
  assert.equal(controlActInput.safeParse({ action: "pause-after-step", ...ref }).success, false);
  assert.equal(controlActInput.safeParse({ action: "pause-after-step", ...ref, on: "yes" }).success, false);
  assert.equal(controlActInput.safeParse({ action: "pause-after-step", ...ref, on: false }).success, true);
  assert.equal(controlActInput.safeParse({ action: "pause-story", ...ref }).success, true);
});

test("the act result carries a confirm with a kind, a message and the stories it affects", () => {
  const base = { ok: false, error: "confirm", state: null, agentId: null, undo: null };
  const confirm = { kind: "parallel", message: "Raising parallel starts 2 stories.", stories: ["V1", "V2"] };
  assert.equal(controlAct.output.safeParse({ ...base, confirm }).success, true);
  assert.equal(controlAct.output.safeParse({ ...base, confirm: { kind: "parallel", message: "x" } }).success, false);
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
  const merge = controlAct.output.safeParse({ ...base, confirm: { kind: "merge", story, pr: 7, headSha: "abc", ci: "green", verify: null } });
  const conflict = controlAct.output.safeParse({ ...base, confirm: { kind: "conflict", story, pr: 7, branch: "b", base: "main" } });
  assert.equal(merge.success, true);
  assert.equal(conflict.success, true);
});

test("phase actions take a phase folder, not a story; undo takes a token", () => {
  assert.equal(controlActInput.safeParse({ action: "hold-phase", ...phaseRef }).success, true);
  assert.equal(controlActInput.safeParse({ action: "release-phase", ...phaseRef, confirmed: true }).success, true);
  assert.equal(controlActInput.safeParse({ action: "hold-phase", ...ref }).success, false);
  assert.equal(controlActInput.safeParse({ action: "undo", token: "abc" }).success, true);
  assert.equal(controlActInput.safeParse({ action: "undo" }).success, false);
  assert.equal(controlActInput.safeParse({ action: "keep-story", ...ref }).success, true);
});

test("set-parallel takes a count from 1 to 4 or null, and the count the person saw; no story or phase", () => {
  assert.equal(controlActInput.safeParse({ action: "set-parallel", n: 3, from: 1 }).success, true);
  assert.equal(controlActInput.safeParse({ action: "set-parallel", n: null, from: 2, confirmed: true }).success, true);
  assert.equal(controlActInput.safeParse({ action: "set-parallel", n: 5, from: 1 }).success, false);
  assert.equal(controlActInput.safeParse({ action: "set-parallel", n: 0, from: 1 }).success, false);
  assert.equal(controlActInput.safeParse({ action: "set-parallel", n: 2 }).success, false);
});

test("pause-loop and resume-loop take a repo and an initiative, no story", () => {
  assert.equal(controlActInput.safeParse({ action: "pause-loop", repo: "/r", initiative: "alpha" }).success, true);
  assert.equal(controlActInput.safeParse({ action: "resume-loop", repo: "/r", initiative: "alpha" }).success, true);
  assert.equal(controlActInput.safeParse({ action: "pause-loop", repo: "/r" }).success, false);
});
