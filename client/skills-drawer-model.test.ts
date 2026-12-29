import assert from "node:assert/strict";
import { test } from "node:test";
import { KIT_SOURCE, MACHINE_SOURCE, type CatalogSkill, type Phase, type PipelineConfig, type SkillSource } from "../shared/pipeline";
import {
  addExtra,
  connectErrorFor,
  connectThrownFor,
  connectedSource,
  disconnectPrompt,
  extraChipText,
  filterSkills,
  isKnownRef,
  nextPolicy,
  pickRuns,
  removeExtra,
  replacePhase,
  replaceSource,
  runsChipLabel,
  sameRef,
  shortSha,
  sourceLabel,
  stepClamp,
  updateFromError,
  updateFromResult,
  updateView,
  upsertSource,
  usedByLabels,
  withoutSource,
  type UpdateCheck,
} from "./skills-drawer-model";

const values = { sources: [{ id: "team", label: "Team skills" }] } as unknown as PipelineConfig;

function skill(name: string, source = KIT_SOURCE): CatalogSkill {
  return { name, folder: name, description: "", source, kind: "skill" };
}

test("sameRef: equal only when name and source both match", () => {
  assert.equal(sameRef({ name: "a", source: "s" }, { name: "a", source: "s" }), true);
  assert.equal(sameRef({ name: "a", source: "s" }, { name: "b", source: "s" }), false);
  assert.equal(sameRef({ name: "a", source: "s" }, { name: "a", source: "t" }), false);
});

test("shortSha: first seven characters, null stays null", () => {
  assert.equal(shortSha("0123456789abcdef"), "0123456");
  assert.equal(shortSha(null), null);
  assert.equal(shortSha(""), null);
});

test("sourceLabel: machine, kit, a known source, and a removed one", () => {
  assert.equal(sourceLabel(values, MACHINE_SOURCE), "This machine");
  assert.equal(sourceLabel(values, KIT_SOURCE), "Kit");
  assert.equal(sourceLabel(values, "team"), "Team skills");
  assert.equal(sourceLabel(values, "gone"), "gone (removed)");
});

test("runsChipLabel: skill with its source, or the built-in step when none", () => {
  assert.equal(runsChipLabel({ runs: { name: "plan", source: "team" } }, values), "plan · Team skills ▾");
  assert.equal(runsChipLabel({ runs: null }, values), "built-in step ▾");
});

test("extraChipText: appends not found only when the skill is unknown", () => {
  const extra = { name: "lint", source: KIT_SOURCE };
  assert.equal(extraChipText(extra, values, true), "lint · Kit");
  assert.equal(extraChipText(extra, values, false), "lint · Kit · not found");
});

test("isKnownRef: in the catalog, missing, and while loading", () => {
  const catalog = [skill("plan")];
  assert.equal(isKnownRef({ name: "plan", source: KIT_SOURCE }, catalog, false), true);
  assert.equal(isKnownRef({ name: "other", source: KIT_SOURCE }, catalog, false), false);
  // Loading counts as known so rows don't flash "not found" before the catalog arrives.
  assert.equal(isKnownRef({ name: "other", source: KIT_SOURCE }, [], true), true);
});

test("filterSkills: trims, ignores case, matches by name", () => {
  const catalog = [skill("React-Tips"), skill("sql"), skill("reactor")];
  assert.deepEqual(filterSkills(catalog, "  REACT ").map((s) => s.name), ["React-Tips", "reactor"]);
  assert.equal(filterSkills(catalog, "   ").length, 3);
  assert.deepEqual(filterSkills(catalog, "zzz"), []);
});

test("filterSkills: caps the list at 60", () => {
  const catalog = Array.from({ length: 80 }, (_, i) => skill(`skill-${i}`));
  const list = filterSkills(catalog, "");
  assert.equal(list.length, 60);
  assert.equal(list[59]?.name, "skill-59");
});

const ref = (name: string, source = KIT_SOURCE) => ({ name, source });

function phase(over: Partial<Phase> = {}): Phase {
  return { id: "plan", label: "Plan", runs: null, extras: [], then: "auto", ...over } as Phase;
}

function src(id: string, over: Partial<SkillSource> = {}): SkillSource {
  return { id, label: id, location: `org/${id}`, kind: "team", enabled: true, pin: null, ...over };
}

test("pickRuns: sets runs and drops that ref from extras, keeping other extras", () => {
  const before = phase({ extras: [ref("a"), ref("b")] });
  const after = pickRuns(before, ref("a"));
  assert.deepEqual(after.runs, ref("a"));
  assert.deepEqual(after.extras, [ref("b")]);
  // The same name from another source is a different skill and stays.
  assert.deepEqual(pickRuns(phase({ extras: [ref("a", "team")] }), ref("a")).extras, [ref("a", "team")]);
});

test("addExtra: appends a new ref, ignores one already run or listed", () => {
  assert.deepEqual(addExtra(phase({ extras: [ref("a")] }), ref("b")).extras, [ref("a"), ref("b")]);
  const running = phase({ runs: ref("a") });
  assert.equal(addExtra(running, ref("a")), running);
  const listed = phase({ extras: [ref("a")] });
  assert.equal(addExtra(listed, ref("a")), listed);
});

test("removeExtra: drops only the matching ref", () => {
  assert.deepEqual(removeExtra(phase({ extras: [ref("a"), ref("b")] }), ref("a")).extras, [ref("b")]);
  assert.deepEqual(removeExtra(phase({ extras: [ref("a")] }), ref("zzz")).extras, [ref("a")]);
});

test("replacePhase: changes only the phase with that id", () => {
  const phases = [phase({ id: "plan" }), phase({ id: "implement", label: "Implement" })];
  const out = replacePhase(phases, "implement", (p) => ({ ...p, label: "Build" }));
  assert.deepEqual(out.map((p) => p.label), ["Plan", "Build"]);
  assert.equal(out[0], phases[0]);
  assert.deepEqual(replacePhase(phases, "review", (p) => ({ ...p, label: "X" })), phases);
});

test("replaceSource and withoutSource: touch only the source with that id", () => {
  const sources = [src("a"), src("b")];
  assert.deepEqual(replaceSource(sources, "b", (s) => ({ ...s, enabled: false })).map((s) => s.enabled), [true, false]);
  assert.deepEqual(replaceSource(sources, "nope", (s) => ({ ...s, enabled: false })), sources);
  assert.deepEqual(withoutSource(sources, "a").map((s) => s.id), ["b"]);
  assert.deepEqual(withoutSource(sources, "nope"), sources);
});

test("connectedSource: enabled, with the chosen kind and the result's pin", () => {
  const result = { id: "x", label: "X", location: "org/x", pin: "abc" };
  assert.deepEqual(connectedSource(result, "imported"), { ...result, kind: "imported", enabled: true });
  assert.equal(connectedSource({ ...result, pin: null }, "team").pin, null);
});

test("upsertSource: replaces by id and puts it last, or appends a new one", () => {
  const sources = [src("a"), src("b"), src("c")];
  const updated = upsertSource(sources, src("a", { pin: "new" }));
  assert.deepEqual(updated.map((s) => s.id), ["b", "c", "a"]);
  assert.equal(updated[2]?.pin, "new");
  assert.deepEqual(upsertSource(sources, src("d")).map((s) => s.id), ["a", "b", "c", "d"]);
  assert.deepEqual(upsertSource([], src("a")).map((s) => s.id), ["a"]);
});

test("usedByLabels: phases that run or list a skill from the source", () => {
  const phases = [
    phase({ id: "plan", label: "Plan", runs: ref("a", "team") }),
    phase({ id: "implement", label: "Implement", extras: [ref("b", "team")] }),
    phase({ id: "review", label: "Review", runs: ref("c") }),
  ];
  assert.deepEqual(usedByLabels(phases, "team"), ["Plan", "Implement"]);
  assert.deepEqual(usedByLabels(phases, "other"), []);
});

test("disconnectPrompt: names the users when there are some", () => {
  assert.equal(disconnectPrompt("Team skills", []), "Disconnect Team skills?");
  assert.equal(
    disconnectPrompt("Team skills", ["Plan", "Review"]),
    'Disconnect Team skills? Used by Plan, Review; they will show "not found".',
  );
});

test("nextPolicy: merged policy, or null when warn, act and mode are unchanged", () => {
  const policy = { warn: 50, act: 80, mode: "ask" };
  assert.deepEqual(nextPolicy(policy, { warn: 60 }), { warn: 60, act: 80, mode: "ask" });
  assert.deepEqual(nextPolicy(policy, { mode: "auto" }), { warn: 50, act: 80, mode: "auto" });
  assert.equal(nextPolicy(policy, { warn: 50 }), null);
  assert.equal(nextPolicy(policy, {}), null);
});

test("stepClamp: moves by the delta and stays between 1 and 20", () => {
  assert.equal(stepClamp(5, 1), 6);
  assert.equal(stepClamp(5, -1), 4);
  assert.equal(stepClamp(1, -1), 1);
  assert.equal(stepClamp(20, 1), 20);
  assert.equal(stepClamp(2, -5), 1);
});

const commit = (n: number) => ({ sha: `${String(n).padStart(2, "0")}abcdef123456`, subject: `change ${n}` });
const check = (over: Partial<UpdateCheck> = {}): UpdateCheck => ({ head: "9999999aaaa", commits: [], changedSkills: [], error: null, ...over });

test("updateFromResult: keeps head, commits, changed skills and error", () => {
  const result = { head: "abc1234ff", commits: [commit(1)], changedSkills: ["plan"], error: null, extra: 1 };
  assert.deepEqual(updateFromResult(result), { head: "abc1234ff", commits: [commit(1)], changedSkills: ["plan"], error: null });
});

test("updateFromError: uses the Error message, else Check failed.", () => {
  const empty = { head: null, commits: [], changedSkills: [] };
  assert.deepEqual(updateFromError(new Error("offline")), { ...empty, error: "offline" });
  assert.deepEqual(updateFromError("boom"), { ...empty, error: "Check failed." });
});

test("updateView: an error wins over commits", () => {
  const view = updateView(check({ error: "bad", commits: [commit(1)] }));
  assert.equal(view.kind, "error");
  assert.equal(view.summary, "bad");
});

test("updateView: no commits means up to date", () => {
  assert.equal(updateView(check()).kind, "current");
});

test("updateView: one commit is singular, two are plural", () => {
  assert.equal(updateView(check({ commits: [commit(1)] })).summary, "1 new commit");
  assert.equal(updateView(check({ commits: [commit(1), commit(2)] })).summary, "2 new commits");
});

test("updateView: lists changed skills after the count", () => {
  const view = updateView(check({ commits: [commit(1), commit(2)], changedSkills: ["a", "b"] }));
  assert.equal(view.kind, "commits");
  assert.equal(view.summary, "2 new commits · changes a, b");
});

test("updateView: shows only the first 10 commits but counts all", () => {
  const commits = Array.from({ length: 12 }, (_, i) => commit(i));
  const view = updateView(check({ commits }));
  assert.equal(view.commits.length, 10);
  assert.deepEqual(view.commits, commits.slice(0, 10));
  assert.equal(view.summary, "12 new commits");
});

test("updateView: the Update label uses the short head sha", () => {
  assert.equal(updateView(check({ commits: [commit(1)], head: "1234567890" })).updateLabel, "Update to 1234567");
});

test("connectErrorFor: the server's message or the fallback, tagged with the card", () => {
  // result.error is a string or null
  assert.deepEqual(connectErrorFor("no repo", "search"), { message: "no repo", from: "search" });
  assert.deepEqual(connectErrorFor(null, "search"), { message: "Could not connect that source.", from: "search" });
  assert.deepEqual(connectErrorFor(undefined, "field"), { message: "Could not connect that source.", from: "field" });
  // An empty string from the server is shown as it is, as before
  assert.deepEqual(connectErrorFor("", "field"), { message: "", from: "field" });
});

test("connectThrownFor: an Error's message; any other thrown value gets the fallback", () => {
  assert.deepEqual(connectThrownFor(new Error("denied"), "field"), { message: "denied", from: "field" });
  // A thrown string is not shown (the old catch ignored it)
  assert.deepEqual(connectThrownFor("x", "field"), { message: "Could not connect that source.", from: "field" });
  assert.deepEqual(connectThrownFor(42, "search"), { message: "Could not connect that source.", from: "search" });
});

// Deterministic pseudo-random inputs (no property library in this repo).
function lcg(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

test("stepClamp property: for any integers the result stays between 1 and 20", () => {
  const rand = lcg(7);
  for (let i = 0; i < 500; i++) {
    const value = Math.round((rand() - 0.5) * 200);
    const delta = Math.round((rand() - 0.5) * 200);
    const result = stepClamp(value, delta);
    assert.ok(result >= 1 && result <= 20, `stepClamp(${value}, ${delta}) = ${result}`);
  }
});

test("filterSkills property: never more than 60, and every hit contains the trimmed lowercase query", () => {
  const rand = lcg(11);
  const letters = "abcAB ";
  const word = () => Array.from({ length: 1 + Math.floor(rand() * 6) }, () => letters[Math.floor(rand() * letters.length)]).join("");
  const catalog = Array.from({ length: 200 }, (_, i) => ({ name: `${word()}-${i}` }) as CatalogSkill);
  for (let i = 0; i < 100; i++) {
    const query = word();
    const hits = filterSkills(catalog, query);
    const needle = query.trim().toLowerCase();
    assert.ok(hits.length <= 60);
    assert.ok(hits.every((skill) => skill.name.toLowerCase().includes(needle)));
  }
});
