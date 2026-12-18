import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FALLBACK_AGENT_CONFIG,
  pickProfile,
  productStepConfig,
  profileCaption,
  profilesFromConfigGet,
  resolveRunnerConfig,
  withProductPlanReviewStepConfig,
  type AgentProfile,
} from "./agent-profiles";
import { profileForStep, seatProfile } from "./agent-runner";
import type { FactorySeat } from "./factory";
import { DEFAULT_LOOP_CONFIG, type LoopConfig } from "./initiative-loop";

const claude: AgentProfile = {
  id: "legacy_favorite:cursor:default",
  name: "default",
  provider: "claude",
  model: "claude-opus-5-5",
  modeId: "auto",
  thinkingOptionId: "medium",
};

const kiro: AgentProfile = {
  id: "agent_profile_kiro",
  name: "Kiro",
  provider: "kiro",
  model: "auto",
  modeId: "kiro_default",
  featureValues: { auto_accept: true },
};

test("empty profileId prefers the profile named default", () => {
  assert.equal(pickProfile([kiro, claude], ""), claude);
});

test("profileId matches id, then name", () => {
  assert.equal(pickProfile([claude, kiro], kiro.id), kiro);
  assert.equal(pickProfile([claude, kiro], "Kiro"), kiro);
});

test("unknown profileId does not silently stay on Claude", () => {
  const resolved = resolveRunnerConfig([claude, kiro], "missing");
  assert.equal(resolved.profile, null);
  assert.deepEqual(resolved.config, { ...FALLBACK_AGENT_CONFIG });
});

test("materialize joins provider/model and copies mode settings", () => {
  const { config } = resolveRunnerConfig([claude, kiro], kiro.id);
  assert.deepEqual(config, {
    provider: "kiro/auto",
    modeId: "kiro_default",
    featureValues: { auto_accept: true },
  });
});

test("profilesFromConfigGet reads daemon.agentProfiles", () => {
  const profiles = profilesFromConfigGet({
    config: { daemon: { agentProfiles: [claude, kiro] } },
  });
  assert.equal(profiles.length, 2);
  assert.equal(profileCaption(profiles[1]!), "Kiro · kiro/auto");
});

const opus: AgentProfile = { id: "p_opus", name: "Deep", provider: "claude", model: "claude-opus-5-5" };
const sonnet: AgentProfile = { id: "p_sonnet", name: "Sonnet fast", provider: "claude", model: "claude-sonnet-5-5" };
const kiroOpus: AgentProfile = { id: "p_kiro_opus", name: "Kiro opus", provider: "kiro", model: "opus" };
const runner: AgentProfile = { id: "p_runner", name: "Runner", provider: "claude", model: "claude-haiku-4-5" };

const loopWith = (profiles: Partial<LoopConfig["profiles"]>): LoopConfig => ({
  ...DEFAULT_LOOP_CONFIG,
  profiles: { ...DEFAULT_LOOP_CONFIG.profiles, ...profiles },
});

test("profileForStep: a set id wins over the default tier", () => {
  const { profile, config } = profileForStep(loopWith({ plan: sonnet.id }), "plan", [opus, sonnet, runner], runner.id);
  assert.equal(profile, sonnet);
  assert.deepEqual(config, { provider: "claude/claude-sonnet-5-5" });
});

test("profileForStep: a set name wins too", () => {
  assert.equal(profileForStep(loopWith({ fix: "Deep" }), "fix", [opus, sonnet, runner], runner.id).profile, opus);
});

test("profileForStep: empty picks Opus for plan/review and Sonnet for implement/fix", () => {
  const all = [runner, sonnet, opus];
  assert.equal(profileForStep(DEFAULT_LOOP_CONFIG, "plan", all, runner.id).profile, opus);
  assert.equal(profileForStep(DEFAULT_LOOP_CONFIG, "review", all, runner.id).profile, opus);
  assert.equal(profileForStep(DEFAULT_LOOP_CONFIG, "implement", all, runner.id).profile, sonnet);
  assert.equal(profileForStep(DEFAULT_LOOP_CONFIG, "fix", all, runner.id).profile, sonnet);
});

test("profileForStep: diagnose runs on the Plan setting, else Opus", () => {
  const all = [runner, sonnet, opus];
  assert.equal(profileForStep(loopWith({ plan: sonnet.id }), "diagnose", all, runner.id).profile, sonnet);
  assert.equal(profileForStep(DEFAULT_LOOP_CONFIG, "diagnose", all, runner.id).profile, opus);
});

test("profileForStep: an unknown id falls back like empty", () => {
  const all = [runner, sonnet, opus];
  assert.equal(profileForStep(loopWith({ review: "missing" }), "review", all, runner.id).profile, opus);
  assert.equal(profileForStep(loopWith({ implement: "missing" }), "implement", all, runner.id).profile, sonnet);
});

test("profileForStep: no profile of the tier means the runner profile", () => {
  assert.equal(profileForStep(DEFAULT_LOOP_CONFIG, "plan", [sonnet, runner], runner.id).profile, runner);
  assert.equal(profileForStep(DEFAULT_LOOP_CONFIG, "fix", [opus, runner], runner.id).profile, runner);
});

test("profileForStep: another provider's Opus is ignored", () => {
  const { profile } = profileForStep(DEFAULT_LOOP_CONFIG, "plan", [kiroOpus, runner], runner.id);
  assert.equal(profile, runner);
  assert.equal(profileForStep(DEFAULT_LOOP_CONFIG, "plan", [opus, kiroOpus, kiro], kiro.id).profile, kiroOpus);
});

test("profileForStep: deep and fast pick profiles on a provider with no Claude model names", () => {
  const cursor: AgentProfile = { id: "p_cursor", name: "Cursor", provider: "cursor", model: "composer-2.5" };
  const grokDeep: AgentProfile = { id: "p_grok_deep", name: "Grok deep", provider: "cursor", model: "grok-4" };
  const grokFast: AgentProfile = { id: "p_grok_fast", name: "Grok fast", provider: "cursor", model: "grok-code-fast" };
  const all = [opus, sonnet, cursor, grokFast, grokDeep];
  assert.equal(profileForStep(DEFAULT_LOOP_CONFIG, "plan", all, cursor.id).profile, grokDeep);
  assert.equal(profileForStep(DEFAULT_LOOP_CONFIG, "review", all, cursor.id).profile, grokDeep);
  assert.equal(profileForStep(DEFAULT_LOOP_CONFIG, "implement", all, cursor.id).profile, grokFast);
  assert.equal(profileForStep(DEFAULT_LOOP_CONFIG, "fix", all, cursor.id).profile, grokFast);
});

test("profileForStep: a role word inside another word is no tier", () => {
  const deepseek: AgentProfile = { id: "p_deepseek", name: "DeepSeek", provider: "opencode", model: "deepseek-chat" };
  const fallback: AgentProfile = { id: "p_oc", name: "OpenCode", provider: "opencode", model: "qwen3-coder" };
  assert.equal(profileForStep(DEFAULT_LOOP_CONFIG, "plan", [deepseek, fallback], fallback.id).profile, fallback);
});

test("profileForStep: a role word beats a Claude model name on the same provider", () => {
  const plainOpus: AgentProfile = { id: "p_plain_opus", name: "Opus", provider: "claude", model: "claude-opus-5-5" };
  const deepNamed: AgentProfile = { id: "p_deep", name: "Review deep", provider: "claude", model: "claude-sonnet-5-5" };
  assert.equal(profileForStep(DEFAULT_LOOP_CONFIG, "plan", [plainOpus, deepNamed, runner], runner.id).profile, deepNamed);
});

test("profileForStep: pr runs on the runner profile", () => {
  assert.equal(profileForStep(DEFAULT_LOOP_CONFIG, "pr", [opus, sonnet, runner], runner.id).profile, runner);
});

test("profileForStep: no profiles falls back to FALLBACK_AGENT_CONFIG", () => {
  const resolved = profileForStep(DEFAULT_LOOP_CONFIG, "plan", [], "");
  assert.equal(resolved.profile, null);
  assert.deepEqual(resolved.config, { ...FALLBACK_AGENT_CONFIG });
});

const seatOf = (role: string, profile = ""): FactorySeat => ({ role, profile, skills: [], agent: "", notes: "" });

test("seatProfile: the seat file's named profile wins, by id or by name", () => {
  const all = [opus, sonnet, runner];
  assert.equal(seatProfile(seatOf("qa", sonnet.id), "qa", all, runner.id), sonnet);
  assert.equal(seatProfile(seatOf("builder", "Deep"), "builder", all, runner.id), opus);
});

test("seatProfile: a seat with no profile gets deep for the reviewer and fast for the other roles", () => {
  const all = [opus, sonnet, runner];
  assert.equal(seatProfile(seatOf("reviewer"), "reviewer", all, runner.id), opus);
  for (const role of ["qa", "design", "builder"]) {
    assert.equal(seatProfile(seatOf(role), role, all, runner.id), sonnet);
  }
});

test("seatProfile: a role with no seat file still gets its tier", () => {
  assert.equal(seatProfile(undefined, "reviewer", [opus, sonnet, runner], runner.id), opus);
});

test("seatProfile: null when nothing matches, so the caller falls back", () => {
  assert.equal(seatProfile(seatOf("qa"), "qa", [runner], runner.id), null);
  assert.equal(seatProfile(seatOf("qa"), "qa", [], ""), null);
  // A profile named in the seat file but missing from Paseo falls back to the role tier.
  assert.equal(seatProfile(seatOf("qa", "missing"), "qa", [opus, sonnet, runner], runner.id), sonnet);
});

test("seatProfile: the tier is searched among the runner's provider only", () => {
  assert.equal(seatProfile(seatOf("reviewer"), "reviewer", [kiroOpus, runner], runner.id), null);
});

test("seatProfile: another repo's slice respects explicit seat profiles on any provider and falls back to Cursor when unset", () => {
  const composer: AgentProfile = { id: "p_comp", name: "Business - Coder", provider: "cursor", model: "composer-2.5" };
  const grokDeep: AgentProfile = { id: "p_grok", name: "Business - Thinker", provider: "cursor", model: "grok-4.7" };
  const grokFast: AgentProfile = { id: "p_fast_grok", name: "Grok fast", provider: "cursor", model: "grok-code-fast" };
  const agy: AgentProfile = { id: "p_agy", name: "Antigravity Neon", provider: "antigravity", model: "gemini-4-neon" };
  const profiles = [composer, grokFast, grokDeep, agy, opus, sonnet, runner];
  // Explicit seat.profile wins regardless of provider (Antigravity, Claude, Cursor).
  assert.equal(seatProfile(seatOf("builder", agy.id), "builder", profiles, runner.id, false), agy);
  assert.equal(seatProfile(seatOf("builder", sonnet.id), "builder", profiles, runner.id, false), sonnet);
  assert.equal(seatProfile(seatOf("reviewer", opus.id), "reviewer", profiles, runner.id, false), opus);
  assert.equal(seatProfile(seatOf("qa", composer.id), "qa", profiles, runner.id, false), composer);
  // Unset or unknown seat.profile falls back to Cursor repoSeatDefault.
  assert.equal(seatProfile(seatOf("builder"), "builder", profiles, runner.id, false), composer);
  assert.equal(seatProfile(seatOf("builder", "missing"), "builder", profiles, runner.id, false), composer);
  assert.equal(seatProfile(seatOf("reviewer"), "reviewer", profiles, runner.id, false), grokDeep);
});

test("seatProfile: an Orchestrator slice still honors a Claude profile in the seat file", () => {
  const all = [opus, sonnet, runner];
  assert.equal(seatProfile(seatOf("qa", sonnet.id), "qa", all, runner.id, true), sonnet);
});

test("productStepConfig: quickpress plan uses Cursor Opus; review and diagnose use Grok", () => {
  const composer: AgentProfile = { id: "p_comp", name: "Business - Coder", provider: "cursor", model: "composer-2.5" };
  const grokDeep: AgentProfile = { id: "p_grok", name: "Business - Thinker", provider: "cursor", model: "grok-4.7" };
  const cursorOpus: AgentProfile = { id: "p_c_opus", name: "Opus", provider: "cursor", model: "claude-opus-5-5" };
  const profiles = [composer, grokDeep, cursorOpus, opus, sonnet];
  assert.deepEqual(productStepConfig("plan", profiles), { provider: "cursor/claude-opus-5-5" });
  assert.deepEqual(productStepConfig("diagnose", profiles), { provider: "cursor/grok-4.7" });
  assert.deepEqual(productStepConfig("review", profiles), { provider: "cursor/grok-4.7" });
  assert.equal(productStepConfig("implement", profiles), null);
});

test("withProductPlanReviewStepConfig: pipeline Business - Thinker does not win on product repos", () => {
  const grokDeep: AgentProfile = { id: "p_grok", name: "Business - Thinker", provider: "cursor", model: "grok-4.7" };
  const cursorOpus: AgentProfile = { id: "p_c_opus", name: "Opus", provider: "cursor", model: "claude-opus-5-5" };
  const fromPipeline = { provider: "cursor/grok-4.7" };
  assert.deepEqual(withProductPlanReviewStepConfig(true, "plan", [grokDeep, cursorOpus], fromPipeline), {
    provider: "cursor/claude-opus-5-5",
  });
  assert.deepEqual(withProductPlanReviewStepConfig(false, "plan", [grokDeep, cursorOpus], fromPipeline), fromPipeline);
});

test("seatProfile: product repo reviewer respects explicit profiles and falls back to Grok when unset", () => {
  const composer: AgentProfile = { id: "p_comp", name: "Business - Coder", provider: "cursor", model: "composer-2.5" };
  const grokDeep: AgentProfile = { id: "p_grok", name: "Business - Thinker", provider: "cursor", model: "grok-4.7" };
  const agy: AgentProfile = { id: "p_agy", name: "Antigravity Neon", provider: "antigravity", model: "gemini-4-neon" };
  const profiles = [composer, grokDeep, agy, opus, sonnet, runner];
  assert.equal(seatProfile(seatOf("reviewer", agy.id), "reviewer", profiles, runner.id, false, true), agy);
  assert.equal(seatProfile(seatOf("reviewer", grokDeep.id), "reviewer", profiles, runner.id, false, true), grokDeep);
  assert.equal(seatProfile(seatOf("reviewer", composer.id), "reviewer", profiles, runner.id, false, true), composer);
  assert.equal(seatProfile(seatOf("reviewer", opus.id), "reviewer", profiles, runner.id, false, true), opus);
  // Fallback when unset or unknown still picks Cursor Grok.
  assert.equal(seatProfile(seatOf("reviewer"), "reviewer", profiles, runner.id, false, true), grokDeep);
  assert.equal(seatProfile(seatOf("reviewer", "missing"), "reviewer", profiles, runner.id, false, true), grokDeep);
});

test("seatProfile: gihimo keeps a named Cursor profile on the reviewer seat", () => {
  const composer: AgentProfile = { id: "p_comp", name: "Business - Coder", provider: "cursor", model: "composer-2.5" };
  const grokDeep: AgentProfile = { id: "p_grok", name: "Business - Thinker", provider: "cursor", model: "grok-4.7" };
  const profiles = [composer, grokDeep, runner];
  assert.equal(seatProfile(seatOf("reviewer", composer.id), "reviewer", profiles, runner.id, false, false), composer);
});
