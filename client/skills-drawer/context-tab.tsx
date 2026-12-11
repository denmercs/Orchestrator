import { Text, View } from "react-native";
import { useSettings } from "@getpaseo/plugin/client";
import { contextSettings } from "../../shared/context";
import { initiativeLoopSettings } from "../../shared/initiative-loop";
import { budgetSettings } from "../../shared/settings";
import {
  capLabel,
  MODE_LABEL,
  POLICY_STEPS,
  stepAct,
  stepCap,
  stepStuckTurns,
  stepWarn,
} from "../context-tab-model";
import { nextPolicy } from "../skills-drawer-model";
import { Chip, ValueRow, ValueStepper } from "./controls";
import type { Styles } from "./styles";

// Edits three host settings directly; every press saves. It reads its own settings, so it works even
// when the pipeline settings fail to load.
export function ContextTab({ styles }: { styles: Styles }) {
  const context = useSettings(contextSettings);
  const loop = useSettings(initiativeLoopSettings);
  const budget = useSettings(budgetSettings);

  return (
    <>
      <Text style={styles.muted}>
        What happens as a session fills up. Warnings show on the story pill; actions run on their own.
      </Text>
      {context.status !== "ready" ? (
        <Text style={styles.muted}>{context.status === "loading" ? "Loading…" : context.error}</Text>
      ) : (
        <>
          {POLICY_STEPS.map(({ key, label, note }) => {
            const policy = context.values[key];
            // A press at a limit changes nothing, so it doesn't save.
            const save = (patch: Partial<typeof policy>) => {
              const next = nextPolicy(policy, patch);
              if (next === null) {
                return;
              }
              void context.save({ ...context.values, [key]: next }, context.revision);
            };
            return (
              <View key={key} style={styles.card}>
                <Text style={styles.cardTitle}>{label}</Text>
                <ValueRow label="Warn at" styles={styles}>
                  <ValueStepper
                    text={`${policy.warn}%`}
                    tone={styles.warning}
                    styles={styles}
                    onStep={(d) => save({ warn: stepWarn(policy, d) })}
                  />
                </ValueRow>
                <ValueRow label="Act at" styles={styles}>
                  <ValueStepper
                    text={`${policy.act}%`}
                    tone={styles.danger}
                    styles={styles}
                    onStep={(d) => save({ act: stepAct(policy, d) })}
                  />
                </ValueRow>
                <ValueRow label="Then" styles={styles}>
                  <View style={styles.chipRow}>
                    {(["compact", "fresh"] as const).map((mode) => (
                      <Chip
                        key={mode}
                        label={MODE_LABEL[mode]}
                        active={policy.mode === mode}
                        filled
                        styles={styles}
                        onPress={() => save({ mode })}
                      />
                    ))}
                  </View>
                </ValueRow>
                {note ? <Text style={styles.muted}>{note}</Text> : null}
              </View>
            );
          })}
          {context.saveError ? <Text style={[styles.muted, styles.danger]}>{context.saveError}</Text> : null}
        </>
      )}
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Stuck detection</Text>
        {loop.status !== "ready" ? (
          <Text style={styles.muted}>{loop.status === "loading" ? "Loading…" : loop.error}</Text>
        ) : (
          <>
            <ValueRow label="No changes" styles={styles}>
              <ValueStepper
                text={String(loop.values.stuckTurns)}
                suffix="turns"
                styles={styles}
                onStep={(d) => {
                  const stuckTurns = stepStuckTurns(loop.values.stuckTurns, d);
                  if (stuckTurns !== loop.values.stuckTurns) {
                    void loop.save({ ...loop.values, stuckTurns }, loop.revision);
                  }
                }}
              />
            </ValueRow>
            <ValueRow label="Or" styles={styles}>
              <Text style={styles.body}>same test fails 3× in a row</Text>
            </ValueRow>
            <ValueRow label="Then" styles={styles}>
              <Text style={styles.body}>Nudge once, then pause and add to Needs you</Text>
            </ValueRow>
            <ValueRow label="Tell manager" styles={styles}>
              <View style={styles.chipRow}>
                {([true, false] as const).map((on) => (
                  <Chip
                    key={String(on)}
                    label={on ? "On" : "Off"}
                    active={loop.values.managerPush === on}
                    filled
                    styles={styles}
                    onPress={() => {
                      if (loop.values.managerPush !== on) void loop.save({ ...loop.values, managerPush: on }, loop.revision);
                    }}
                  />
                ))}
              </View>
            </ValueRow>
            {loop.saveError ? <Text style={[styles.muted, styles.danger]}>{loop.saveError}</Text> : null}
          </>
        )}
      </View>
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Story cost cap</Text>
        {budget.status !== "ready" ? (
          <Text style={styles.muted}>{budget.status === "loading" ? "Loading…" : budget.error}</Text>
        ) : (
          <>
            <ValueRow label="Limit" styles={styles}>
              <ValueStepper
                text={capLabel(budget.values.storyCapUsd)}
                suffix="per story"
                styles={styles}
                onStep={(d) => {
                  const storyCapUsd = stepCap(budget.values.storyCapUsd, d);
                  if (storyCapUsd !== budget.values.storyCapUsd) {
                    void budget.save({ ...budget.values, storyCapUsd }, budget.revision);
                  }
                }}
              />
            </ValueRow>
            <ValueRow label="When hit" styles={styles}>
              <Text style={styles.body}>Pause the agent and add it to Needs you</Text>
            </ValueRow>
            {budget.saveError ? <Text style={[styles.muted, styles.danger]}>{budget.saveError}</Text> : null}
          </>
        )}
      </View>
    </>
  );
}
