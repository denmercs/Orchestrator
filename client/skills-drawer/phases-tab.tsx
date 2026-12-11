import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { TextInput } from "@getpaseo/plugin/client/react-native";
import {
  DEFAULT_PHASES,
  THEN_CHOICES,
  findRef,
  phasePrompt,
  phaseSkills,
  type PipelineConfig,
  type Phase,
  type PhaseId,
  type SkillRef,
} from "../../shared/pipeline";
import { handoffChips, nextOpen, phaseSummary, THEN_OPTION_LABEL } from "../pipeline-drawer-model";
import {
  PREVIEW_TICKET,
  addExtra,
  extraChipText,
  filterSkills,
  isKnownRef,
  pickRuns,
  removeExtra,
  replacePhase,
  runsChipLabel,
  sourceLabel,
} from "../skills-drawer-model";
import { Chip, Stepper } from "./controls";
import type { Styles } from "./styles";
import type { Pipeline } from "./use-pipeline";

export function PhasesTab({ pipeline, values, styles }: { pipeline: Pipeline; values: PipelineConfig; styles: Styles }) {
  const [open, setOpen] = useState<PhaseId | null>(null);
  const chips = handoffChips(values.phases);
  function updatePhase(id: PhaseId, change: (phase: Phase) => Phase) {
    void pipeline.save({ phases: replacePhase(values.phases, id, change) });
  }
  return (
    <>
      {values.phases.map((phase, index) => {
        const chip = chips[index];
        return (
          <View key={phase.id}>
            <PhaseCard
              index={index}
              phase={phase}
              expanded={open === phase.id}
              onToggle={() => setOpen((current) => nextOpen(current, phase.id))}
              pipeline={pipeline}
              values={values}
              styles={styles}
              onChange={(change) => updatePhase(phase.id, change)}
            />
            <View style={styles.handoff}>
              <View style={styles.handoffRule} />
              <View style={styles.handoffChip}>
                <Text style={chip.auto ? styles.handoffTextAuto : styles.handoffText}>{chip.label}</Text>
              </View>
            </View>
          </View>
        );
      })}
      <View style={styles.rowWrap}>
        <View style={styles.closedCircle} />
        <View style={styles.gap6}>
          <Text style={styles.body}>Story closed</Text>
          <Pressable accessibilityRole="button" onPress={() => void pipeline.save({ phases: DEFAULT_PHASES })}>
            <Text style={styles.linkSmall}>Reset phases to defaults</Text>
          </Pressable>
        </View>
      </View>
    </>
  );
}

function PhaseCard({
  phase,
  index,
  expanded,
  onToggle,
  pipeline,
  values,
  styles,
  onChange,
}: {
  phase: Phase;
  index: number;
  expanded: boolean;
  onToggle(): void;
  pipeline: Pipeline;
  values: PipelineConfig;
  styles: Styles;
  onChange(change: (phase: Phase) => Phase): void;
}) {
  const [picking, setPicking] = useState<"runs" | "extra" | null>(null);
  const [preview, setPreview] = useState(false);
  const skills = phaseSkills(phase);
  const summary = phaseSummary(phase);
  const known = (ref: SkillRef) => isKnownRef(ref, pipeline.catalog, pipeline.loading);

  return (
    <View style={styles.card}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={onToggle}
        style={styles.cardHeader}
      >
        <View style={styles.badge}>
          <Text style={styles.badgeText}>{index + 1}</Text>
        </View>
        <View style={styles.flex1}>
          <Text style={styles.cardTitle}>{phase.label}</Text>
          <Text style={styles.muted} numberOfLines={1}>
            <Text style={styles.hintMono}>{summary.runs}</Text>
            {summary.extras}
          </Text>
        </View>
        <Text style={[styles.chevron, expanded ? styles.chevronOpen : null]}>›</Text>
      </Pressable>

      {expanded ? (
        <View style={styles.cardBody}>
          {phase.id === "done" ? null : (
            <>
              <View style={styles.gridRow}>
                <Text style={styles.label}>Runs</Text>
                <View style={styles.gridCell}>
                  <View style={styles.chipRow}>
                    <Chip
                      label={runsChipLabel(phase, values)}
                      active
                      styles={styles}
                      onPress={() => setPicking(picking === "runs" ? null : "runs")}
                    />
                    {phase.runs && !known(phase.runs) ? <Text style={styles.warn}>not found</Text> : null}
                    {phase.runs ? (
                      <Pressable accessibilityRole="button" onPress={() => onChange((p) => ({ ...p, runs: null }))}>
                        <Text style={styles.link}>use built-in</Text>
                      </Pressable>
                    ) : null}
                  </View>
                  {picking === "runs" ? (
                    <SkillPicker
                      pipeline={pipeline}
                      values={values}
                      styles={styles}
                      current={phase.runs ?? undefined}
                      onPick={(ref) => {
                        onChange((p) => pickRuns(p, ref));
                        setPicking(null);
                      }}
                      onCancel={() => setPicking(null)}
                    />
                  ) : null}
                </View>
              </View>

              <View style={styles.gridRow}>
                <Text style={styles.label}>Also loads</Text>
                <View style={styles.gridCell}>
                  <View style={styles.chipRow}>
                    {skills.extras.map((extra) => (
                      <Pressable
                        key={`${extra.source}:${extra.name}`}
                        accessibilityRole="button"
                        accessibilityLabel={extra.required ? `${extra.name}, required` : `Remove ${extra.name}`}
                        disabled={extra.required}
                        onPress={() => onChange((p) => removeExtra(p, extra))}
                        style={styles.chip}
                      >
                        <Text style={styles.chipText}>
                          {extraChipText(extra, values, known(extra))}
                        </Text>
                        {extra.required ? <Text style={styles.requiredTag}>required</Text> : <Text style={styles.muted}>×</Text>}
                      </Pressable>
                    ))}
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => setPicking(picking === "extra" ? null : "extra")}
                      style={[styles.chip, styles.chipDashed]}
                    >
                      <Text style={styles.chipText}>+ Add skill</Text>
                    </Pressable>
                  </View>
                  {picking === "extra" ? (
                    <SkillPicker
                      pipeline={pipeline}
                      values={values}
                      styles={styles}
                      onPick={(ref) => {
                        onChange((p) => addExtra(p, ref));
                        setPicking(null);
                      }}
                      onCancel={() => setPicking(null)}
                    />
                  ) : null}
                </View>
              </View>
            </>
          )}

          <PhaseSettings phase={phase} pipeline={pipeline} values={values} styles={styles} />

          {THEN_CHOICES[phase.id].length > 1 ? (
            <View style={styles.gridRow}>
              <Text style={styles.label}>Then</Text>
              <View style={[styles.gridCell, styles.chipRow]}>
                {THEN_CHOICES[phase.id].map((then) => (
                  <Chip
                    key={then}
                    label={THEN_OPTION_LABEL[then]}
                    active={phase.then === then}
                    styles={styles}
                    onPress={() => onChange((p) => ({ ...p, then }))}
                  />
                ))}
              </View>
            </View>
          ) : null}

          <Pressable accessibilityRole="button" onPress={() => setPreview((v) => !v)}>
            <Text style={styles.link}>{preview ? "Hide prompt" : "Preview prompt"}</Text>
          </Pressable>
          {preview ? <Text style={styles.code}>{phasePrompt(phase, PREVIEW_TICKET)}</Text> : null}
        </View>
      ) : null}
    </View>
  );
}

function PhaseSettings({
  phase,
  pipeline,
  values,
  styles,
}: {
  phase: Phase;
  pipeline: Pipeline;
  values: PipelineConfig;
  styles: Styles;
}) {
  if (phase.id === "implement") {
    return <Text style={styles.muted}>One fresh agent per cycle in ## Cycles; the plugin commits each one</Text>;
  }
  if (phase.id === "review") {
    return (
      <View style={styles.gridRow}>
        <Text style={styles.label}>Findings</Text>
        <View style={[styles.gridCell, styles.rowWrap]}>
          <Text style={styles.muted}>→ fresh Implement agent</Text>
          <Stepper label="max rounds" value={values.reviewRounds} styles={styles} onChange={(v) => void pipeline.save({ reviewRounds: v })} />
        </View>
      </View>
    );
  }
  if (phase.id === "done") {
    return (
      <>
        <View style={styles.gridRow}>
          <Text style={styles.label}>After merge</Text>
          <View style={styles.gridCell}>
            <View style={styles.chipRow}>
              <Chip
                label={values.closeOnMerge ? "✓ close the Jira story" : "leave Jira alone"}
                active={values.closeOnMerge}
                styles={styles}
                onPress={() => void pipeline.save({ closeOnMerge: !values.closeOnMerge })}
              />
            </View>
          </View>
        </View>
        <View style={styles.gridRow}>
          <Text style={styles.label}>Fix CI</Text>
          <View style={[styles.gridCell, styles.rowWrap]}>
            <Text style={styles.muted}>Red CI → fresh Fix CI agent</Text>
            <Stepper label="max fixes" value={values.maxFixes} styles={styles} onChange={(v) => void pipeline.save({ maxFixes: v })} />
          </View>
        </View>
      </>
    );
  }
  return null;
}

function SkillPicker({
  pipeline,
  values,
  styles,
  current,
  onPick,
  onCancel,
}: {
  pipeline: Pipeline;
  values: PipelineConfig;
  styles: Styles;
  current?: SkillRef;
  onPick(ref: SkillRef): void;
  onCancel(): void;
}) {
  const [query, setQuery] = useState("");
  const list = filterSkills(pipeline.catalog, query);
  const selected = current ? findRef(pipeline.catalog, current) : undefined;
  return (
    <View style={styles.picker}>
      <TextInput
        accessibilityLabel="Search skills"
        placeholder="Search skills"
        value={query}
        onChangeText={setQuery}
        autoCapitalize="none"
        autoCorrect={false}
        style={styles.input}
      />
      {list.map((skill) => (
        <Pressable
          key={`${skill.source}:${skill.name}`}
          accessibilityRole="button"
          onPress={() => onPick({ name: skill.name, source: skill.source })}
          style={styles.pickerRow}
        >
          <Text style={styles.body}>
            {skill === selected ? "● " : "○ "}
            {skill.name}
          </Text>
          <Text style={styles.muted}>
            {sourceLabel(values, skill.source)}
            {skill.kind === "command" ? " · command" : ""}
          </Text>
        </Pressable>
      ))}
      {list.length === 0 ? <Text style={styles.muted}>No skills match. Connect a repo under Sources?</Text> : null}
      <Pressable accessibilityRole="button" onPress={onCancel}>
        <Text style={styles.link}>Cancel</Text>
      </Pressable>
    </View>
  );
}
