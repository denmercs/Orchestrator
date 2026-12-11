import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/react-native";
import { contextSettings } from "../shared/context";
import { initiativeLoopSettings } from "../shared/initiative-loop";
import { budgetSettings } from "../shared/settings";
import {
  DEFAULT_PHASES,
  KIT_SOURCE,
  MACHINE_SOURCE,
  THEN_CHOICES,
  addSkillSource,
  pipelineSettings,
  checkSkillSource,
  findRef,
  getSkillCatalog,
  matchesRef,
  phasePrompt,
  phaseSkills,
  removeSkillSource,
  searchSkillRegistry,
  type PipelineConfig,
  type CatalogSkill,
  type Phase,
  type PhaseId,
  type RegistryHit,
  type SkillRef,
  type SkillSource,
  type SourceStatus,
} from "../shared/pipeline";
import {
  capLabel,
  MODE_LABEL,
  POLICY_STEPS,
  stepAct,
  stepCap,
  stepStuckTurns,
  stepWarn,
} from "./context-tab-model";
import {
  ADD_MODES,
  DRAWER_TABS,
  draftKind,
  handoffChips,
  nextOpen,
  phaseSummary,
  repoHint,
  SCOPE_LABEL,
  sourceRows,
  THEN_OPTION_LABEL,
  type AddMode,
  type DrawerTab,
  type SourceIcon,
} from "./pipeline-drawer-model";
import { LoadingState } from "./loading-state";
import { installsLabel, rowState } from "./registry-search-model";
import { SkeletonRows } from "./skeleton";

type Theme = PluginSurfaceProps["theme"];
type Styles = ReturnType<typeof createStyles>;
type SourceKind = SkillSource["kind"];
type UpdateCheck = {
  head: string | null;
  commits: Array<{ sha: string; subject: string }>;
  changedSkills: string[];
  error: string | null;
};

const PREVIEW_TICKET = { key: "KEY-123", title: "Example story", url: null };

function sameRef(a: SkillRef, b: SkillRef) {
  return a.name === b.name && a.source === b.source;
}

function shortSha(sha: string | null) {
  return sha ? sha.slice(0, 7) : null;
}

function usePipeline(open: boolean) {
  const settings = useSettings(pipelineSettings);
  const loadCatalog = useRpc(getSkillCatalog);
  const [catalog, setCatalog] = useState<CatalogSkill[]>([]);
  const [statuses, setStatuses] = useState<SourceStatus[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const values: PipelineConfig | null = settings.status === "ready" ? settings.values : null;
  const settingsError = settings.status === "error" || settings.status === "invalid" ? settings.error : null;
  const sourcesKey = JSON.stringify(values?.sources ?? []);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const result = await loadCatalog({});
      setCatalog(result.skills);
      setStatuses(result.sources);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load skills.");
    } finally {
      setLoading(false);
    }
  }, [loadCatalog]);

  useEffect(() => {
    if (open) {
      void reload();
    }
    // Sources changing (connect, toggle, update) changes the catalog.
  }, [open, reload, sourcesKey]);

  async function save(patch: Partial<PipelineConfig>) {
    if (settings.status !== "ready") {
      return false;
    }
    setError(null);
    const saved = await settings.save({ ...settings.values, ...patch }, settings.revision);
    if (!saved) {
      setError(settings.saveError ?? "Could not save the pipeline settings.");
    }
    return saved;
  }

  return { values, settingsError, catalog, statuses, loading, error, setError, reload, save };
}
type Pipeline = ReturnType<typeof usePipeline>;

// Header trigger for the Skills drawer. The four dots stand for the belt's phases; all green for now.
export function StoryPipelineButton({
  theme,
  pipelineOn,
  open,
  onPress,
}: {
  theme: Theme;
  pipelineOn: boolean;
  open: boolean;
  onPress(): void;
}) {
  const styles = useMemo(() => createStyles(theme, false), [theme]);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      accessibilityLabel={`Story pipeline, belt ${pipelineOn ? "on" : "off"}`}
      onPress={onPress}
      style={[styles.pipeButton, open ? styles.pipeButtonOn : null]}
    >
      <View style={styles.pipeDots}>
        {[0, 1, 2, 3].map((i) => (
          <View key={i} style={styles.pipeDot} />
        ))}
      </View>
      <Text style={styles.pipeButtonText}>Story pipeline</Text>
    </Pressable>
  );
}

export function SkillsDrawer({
  theme,
  compact,
  open,
  tab,
  onTab,
  onClose,
}: {
  theme: Theme;
  compact: boolean;
  open: boolean;
  tab: DrawerTab;
  onTab(tab: DrawerTab): void;
  onClose(): void;
}) {
  const styles = useMemo(() => createStyles(theme, compact), [theme, compact]);
  const pipeline = usePipeline(open);

  if (!open) {
    return null;
  }
  const values = pipeline.values;
  const enabled = values?.enabled ?? false;

  return (
    <View style={styles.overlay}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Close skills"
        onPress={onClose}
        style={styles.backdrop}
      />
      <View style={styles.drawer} accessibilityViewIsModal>
        <View style={styles.header}>
          <Text style={styles.title}>Story pipeline</Text>
          <View style={styles.headerActions}>
            <Pressable accessibilityRole="button" disabled={pipeline.loading} onPress={() => void pipeline.reload()}>
              <Text style={styles.headerButtonText}>{pipeline.loading ? "Loading…" : "Reload"}</Text>
            </Pressable>
            <Pressable accessibilityRole="button" accessibilityLabel="Close" onPress={onClose}>
              <Text style={styles.headerButtonText}>×</Text>
            </Pressable>
          </View>
        </View>
        <Text style={styles.hint}>
          {enabled ? (
            <>
              Starting a story runs <Text style={styles.hintStrong}>Plan</Text> in a fresh agent; each phase hands off
              when it writes <Text style={styles.hintMono}>{"<phase>-done"}</Text> to{" "}
              <Text style={styles.hintMono}>.harness/state.md</Text>
            </>
          ) : (
            "Pipeline off: Start keeps the single-agent session. Changes here are still saved."
          )}
        </Text>
        {pipeline.error ? <Text style={[styles.hint, styles.danger]}>{pipeline.error}</Text> : null}
        <View style={styles.tabRow}>
          <View style={styles.segmented}>
            {DRAWER_TABS.map((t) => (
              <Pressable
                key={t.id}
                accessibilityRole="tab"
                accessibilityState={{ selected: tab === t.id }}
                onPress={() => onTab(t.id)}
                style={[styles.segment, tab === t.id ? styles.segmentActive : null]}
              >
                <Text style={tab === t.id ? styles.chipTextActive : styles.headerButtonText}>{t.label}</Text>
              </Pressable>
            ))}
          </View>
          <Pressable
            accessibilityRole="switch"
            accessibilityState={{ checked: enabled }}
            accessibilityLabel="Use the Story pipeline when starting stories"
            disabled={!values}
            onPress={() => void pipeline.save({ enabled: !enabled })}
            style={[styles.switchTrack, enabled ? styles.switchTrackOn : null]}
          >
            <View style={[styles.switchThumb, enabled ? styles.switchThumbOn : null]} />
          </Pressable>
        </View>
        <ScrollView style={styles.flex1} contentContainerStyle={styles.bodyContent}>
          {tab === "context" ? (
            <ContextTab styles={styles} />
          ) : !values ? (
            pipeline.settingsError ? (
              <Text style={[styles.muted, styles.danger]}>{pipeline.settingsError}</Text>
            ) : (
              <LoadingState theme={theme} compact={compact}>
                <SkeletonRows theme={theme} rows={5} />
              </LoadingState>
            )
          ) : tab === "phases" ? (
            <PhasesTab pipeline={pipeline} values={values} styles={styles} />
          ) : (
            <SourcesTab pipeline={pipeline} values={values} styles={styles} />
          )}
        </ScrollView>
      </View>
    </View>
  );
}

// ---------- Context ----------

// Edits three host settings directly; every press saves. It reads its own settings, so it works even
// when the pipeline settings fail to load.
function ContextTab({ styles }: { styles: Styles }) {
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
              const next = { ...policy, ...patch };
              if (next.warn === policy.warn && next.act === policy.act && next.mode === policy.mode) {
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

function ValueRow({ label, styles, children }: { label: string; styles: Styles; children: ReactNode }) {
  return (
    <View style={styles.gridRow}>
      <Text style={styles.label}>{label}</Text>
      <View style={styles.flex1}>{children}</View>
    </View>
  );
}

// − value + with an optional trailing unit and value colour; `onStep` gets +1 or −1.
function ValueStepper({
  text,
  suffix,
  tone,
  styles,
  onStep,
}: {
  text: string;
  suffix?: string;
  tone?: Styles["danger"];
  styles: Styles;
  onStep(direction: 1 | -1): void;
}) {
  return (
    <View style={styles.rowWrap}>
      <Chip label="−" styles={styles} onPress={() => onStep(-1)} />
      <Text style={[styles.body, styles.stepValue, tone]}>{text}</Text>
      <Chip label="+" styles={styles} onPress={() => onStep(1)} />
      {suffix ? <Text style={styles.muted}>{suffix}</Text> : null}
    </View>
  );
}

// ---------- Phases ----------

function PhasesTab({ pipeline, values, styles }: { pipeline: Pipeline; values: PipelineConfig; styles: Styles }) {
  const [open, setOpen] = useState<PhaseId | null>(null);
  const chips = handoffChips(values.phases);
  function updatePhase(id: PhaseId, change: (phase: Phase) => Phase) {
    void pipeline.save({ phases: values.phases.map((phase) => (phase.id === id ? change(phase) : phase)) });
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
  const known = (ref: SkillRef) => pipeline.loading || pipeline.catalog.some((s) => matchesRef(s, ref));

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
                      label={
                        phase.runs
                          ? `${phase.runs.name} · ${sourceLabel(values, phase.runs.source)} ▾`
                          : "built-in step ▾"
                      }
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
                        onChange((p) => ({ ...p, runs: ref, extras: p.extras.filter((e) => !sameRef(e, ref)) }));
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
                        onPress={() => onChange((p) => ({ ...p, extras: p.extras.filter((e) => !sameRef(e, extra)) }))}
                        style={styles.chip}
                      >
                        <Text style={styles.chipText}>
                          {extra.name} · {sourceLabel(values, extra.source)}
                          {known(extra) ? "" : " · not found"}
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
                        onChange((p) =>
                          (p.runs !== null && sameRef(p.runs, ref)) || p.extras.some((e) => sameRef(e, ref))
                            ? p
                            : { ...p, extras: [...p.extras, ref] },
                        );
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
  const needle = query.trim().toLowerCase();
  const list = pipeline.catalog.filter((skill) => skill.name.toLowerCase().includes(needle)).slice(0, 60);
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

// ---------- Sources ----------

function SourcesTab({ pipeline, values, styles }: { pipeline: Pipeline; values: PipelineConfig; styles: Styles }) {
  const machineCount = pipeline.catalog.filter((s) => s.source === MACHINE_SOURCE).length;
  const connector = useConnectSource(pipeline, values);
  const rows = sourceRows(values.sources, pipeline.statuses, machineCount);

  function updateSource(id: string, change: (source: SkillSource) => SkillSource) {
    return pipeline.save({ sources: values.sources.map((s) => (s.id === id ? change(s) : s)) });
  }

  return (
    <>
      <Text style={styles.sectionLabel}>Connected · {pipeline.catalog.length} skills</Text>
      <View style={styles.list}>
        {rows.map((row, index) => {
          const source = values.sources.find((s) => s.id === row.id);
          return (
            <SourceRow
              key={row.id}
              row={row}
              source={source}
              first={index === 0}
              values={values}
              pipeline={pipeline}
              styles={styles}
              onChange={(change) => updateSource(row.id, change)}
            />
          );
        })}
      </View>
      <AddSource connector={connector} sources={values.sources} styles={styles} />
    </>
  );
}

const ICON_NAME: Record<SourceIcon, string> = { machine: "Monitor", github: "Github", folder: "Folder" };

function SourceRow({
  row,
  source,
  first,
  values,
  pipeline,
  styles,
  onChange,
}: {
  row: ReturnType<typeof sourceRows>[number];
  // Undefined for the fixed machine row, which has nothing to configure.
  source: SkillSource | undefined;
  first: boolean;
  values: PipelineConfig;
  pipeline: Pipeline;
  styles: Styles;
  onChange(change: (source: SkillSource) => SkillSource): Promise<boolean>;
}) {
  const check = useRpc(checkSkillSource);
  const remove = useRpc(removeSkillSource);
  const [open, setOpen] = useState(false);
  const [checking, setChecking] = useState(false);
  const [update, setUpdate] = useState<UpdateCheck | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const usedBy = values.phases
    .filter((p) => [p.runs, ...p.extras].some((ref) => ref?.source === row.id))
    .map((p) => p.label);

  async function runCheck() {
    setChecking(true);
    try {
      const result = await check({ id: row.id });
      setUpdate({ head: result.head, commits: result.commits, changedSkills: result.changedSkills, error: result.error });
    } catch (cause) {
      setUpdate({ head: null, commits: [], changedSkills: [], error: cause instanceof Error ? cause.message : "Check failed." });
    } finally {
      setChecking(false);
    }
  }

  async function removeSource() {
    const saved = await pipeline.save({ sources: values.sources.filter((s) => s.id !== row.id) });
    if (saved) {
      await remove({ id: row.id }).catch(() => undefined);
    }
  }

  return (
    <View style={[styles.sourceRow, first ? null : styles.sourceRowRule]}>
      <View style={styles.rowWrap}>
        <Pressable
          accessibilityRole="button"
          disabled={row.fixed}
          onPress={() => setOpen((v) => !v)}
          style={[styles.rowWrap, styles.flex1, styles.noWrap]}
        >
          <View style={styles.iconTile}>
            <Icon name={ICON_NAME[row.icon]} size={16} color={styles.iconMuted.color} />
          </View>
          <View style={styles.flex1}>
            <View style={styles.rowWrap}>
              <Text style={styles.cardTitle}>{row.name}</Text>
              <View style={styles.pill}>
                <Text style={styles.pillText}>{row.scope}</Text>
              </View>
            </View>
            <Text style={styles.mono} numberOfLines={1}>
              {row.detail}
            </Text>
            <Text style={[styles.muted, row.error ? styles.danger : null]}>{row.meta}</Text>
          </View>
        </Pressable>
        {row.fixed ? (
          <Text style={styles.muted}>always on</Text>
        ) : (
          <Pressable accessibilityRole="button" accessibilityLabel={`Disconnect ${row.name}`} onPress={() => setConfirmRemove(true)}>
            <Icon name="X" size={16} color={styles.iconMuted.color} />
          </Pressable>
        )}
      </View>

      {confirmRemove ? (
        <View style={styles.rowWrap}>
          <Text style={styles.warn}>
            Disconnect {row.name}?{usedBy.length > 0 ? ` Used by ${usedBy.join(", ")}; they will show "not found".` : ""}
          </Text>
          <Chip label="Disconnect" styles={styles} onPress={() => void removeSource()} />
          <Chip label="Keep" styles={styles} onPress={() => setConfirmRemove(false)} />
        </View>
      ) : null}

      {open && source ? (
        <View style={styles.cardBody}>
          {usedBy.length > 0 ? <Text style={styles.muted}>used by {usedBy.join(", ")}</Text> : null}
          <View style={styles.chipRow}>
            <Chip
              label={source.enabled ? "On" : "Off"}
              active={source.enabled}
              styles={styles}
              onPress={() => void onChange((s) => ({ ...s, enabled: !s.enabled }))}
            />
            {(["team", "personal", "imported"] as const).map((kind) => (
              <Chip
                key={kind}
                label={SCOPE_LABEL[kind]}
                active={source.kind === kind}
                styles={styles}
                onPress={() => void onChange((s) => ({ ...s, kind }))}
              />
            ))}
            {source.pin ? (
              <Chip label={checking ? "Checking…" : "Check for updates"} styles={styles} onPress={checking ? undefined : () => void runCheck()} />
            ) : null}
          </View>

          {update ? (
            <View style={styles.picker}>
              {update.error ? (
                <Text style={[styles.muted, styles.danger]}>{update.error}</Text>
              ) : update.commits.length === 0 ? (
                <Text style={styles.muted}>Up to date.</Text>
              ) : (
                <>
                  <Text style={styles.body}>
                    {update.commits.length} new commit{update.commits.length === 1 ? "" : "s"}
                    {update.changedSkills.length > 0 ? ` · changes ${update.changedSkills.join(", ")}` : ""}
                  </Text>
                  {update.commits.slice(0, 10).map((commit) => (
                    <Text key={commit.sha} style={styles.muted}>
                      {shortSha(commit.sha)} {commit.subject}
                    </Text>
                  ))}
                  <Text style={styles.muted}>
                    Skills are instructions agents follow, often with auto-accept. Read the changes before updating.
                  </Text>
                  <Chip
                    label={`Update to ${shortSha(update.head)}`}
                    styles={styles}
                    onPress={() => {
                      const head = update.head;
                      void onChange((s) => ({ ...s, pin: head })).then((saved) => {
                        if (saved) {
                          setUpdate(null);
                        }
                      });
                    }}
                  />
                </>
              )}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

// Which card started a connect, so each card shows its own progress and error.
type ConnectFrom = "search" | "field";
type Connector = ReturnType<typeof useConnectSource>;

// Clones (or checks) a location and saves it as a pinned source. One per Sources tab, shared by the
// search card and the connect field: each connect saves the whole sources list, so only one runs
// at a time.
function useConnectSource(pipeline: Pipeline, values: PipelineConfig) {
  const add = useRpc(addSkillSource);
  const running = useRef(false);
  const [connecting, setConnecting] = useState<{ location: string; from: ConnectFrom } | null>(null);
  const [error, setError] = useState<{ message: string; from: ConnectFrom } | null>(null);

  async function connect(location: string, kind: SourceKind, from: ConnectFrom) {
    if (!location || running.current) {
      return false;
    }
    running.current = true;
    setConnecting({ location, from });
    setError(null);
    try {
      const result = await add({ location });
      if (!result.ok) {
        setError({ message: result.error ?? "Could not connect that source.", from });
        return false;
      }
      const next: SkillSource = {
        id: result.id,
        label: result.label,
        location: result.location,
        kind,
        enabled: true,
        pin: result.pin,
      };
      return await pipeline.save({
        sources: [...values.sources.filter((s) => s.id !== next.id), next],
      });
    } catch (cause) {
      setError({ message: cause instanceof Error ? cause.message : "Could not connect that source.", from });
      return false;
    } finally {
      running.current = false;
      setConnecting(null);
    }
  }

  return { connect, connecting, error };
}

const SEARCH_DEBOUNCE_MS = 300;

// skills.sh search. Connect adds the hit's repo as an imported source; whether a row shows as
// connected comes from the server, so the search re-runs when the sources change.
function RegistrySearch({
  connector,
  sources,
  styles,
}: {
  connector: Connector;
  sources: SkillSource[];
  styles: Styles;
}) {
  const search = useRpc(searchSkillRegistry);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<RegistryHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sourcesKey = JSON.stringify(sources);
  // Any connect in progress, from either card, holds every row back.
  const connecting = connector.connecting ? connector.connecting.location : null;
  const connectError = connector.error?.from === "search" ? connector.error.message : null;

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setHits([]);
      setError(null);
      setSearching(false);
      return;
    }
    let stale = false;
    const timer = setTimeout(() => {
      setSearching(true);
      search({ query: trimmed })
        .then((result) => {
          if (!stale) {
            setHits(result.results);
            setError(result.error);
          }
        })
        .catch((cause: unknown) => {
          if (!stale) {
            setError(cause instanceof Error ? cause.message : "Could not search skills.sh.");
          }
        })
        .finally(() => {
          if (!stale) {
            setSearching(false);
          }
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [query, search, sourcesKey]);

  return (
    <View style={styles.cardBody}>
      <Text style={styles.muted}>Find a skill, then connect the repo that holds it. Nothing is installed.</Text>
      <TextInput
        accessibilityLabel="Search skills.sh"
        placeholder="Search skills.sh"
        value={query}
        onChangeText={setQuery}
        autoCapitalize="none"
        autoCorrect={false}
        style={styles.input}
      />
      {searching ? <Text style={styles.muted}>Searching…</Text> : null}
      {error ? <Text style={[styles.muted, styles.danger]}>{error}</Text> : null}
      {connectError ? <Text style={[styles.muted, styles.danger]}>{connectError}</Text> : null}
      {hits.map((hit) => {
        const row = rowState(hit, connecting);
        return (
          <View key={`${hit.source}/${hit.skillId}`} style={styles.rowWrap}>
            <View style={styles.flex1}>
              <Text style={styles.body}>{hit.name}</Text>
              <Text style={styles.muted}>
                {hit.source} · {installsLabel(hit.installs)}
              </Text>
            </View>
            <Chip
              label={row.label}
              active={hit.connected}
              styles={styles}
              onPress={row.canConnect ? () => void connector.connect(hit.source, "imported", "search") : undefined}
            />
          </View>
        );
      })}
    </View>
  );
}

// The "Add a source" card: a switch between connecting a repo or folder and searching skills.sh.
function AddSource({
  connector,
  sources,
  styles,
}: {
  connector: Connector;
  sources: SkillSource[];
  styles: Styles;
}) {
  const [mode, setMode] = useState<AddMode>("repo");
  return (
    <View style={styles.card}>
      <Text style={styles.cardTitle}>Add a source</Text>
      <View style={[styles.segmented, styles.selfStart]}>
        {ADD_MODES.map((m) => (
          <Pressable
            key={m.id}
            accessibilityRole="tab"
            accessibilityState={{ selected: mode === m.id }}
            onPress={() => setMode(m.id)}
            style={[styles.segment, mode === m.id ? styles.segmentActive : null]}
          >
            <Text style={mode === m.id ? styles.chipTextActive : styles.headerButtonText}>{m.label}</Text>
          </Pressable>
        ))}
      </View>
      {mode === "repo" ? (
        <ConnectSource connector={connector} styles={styles} />
      ) : (
        <RegistrySearch connector={connector} sources={sources} styles={styles} />
      )}
    </View>
  );
}

function ConnectSource({ connector, styles }: { connector: Connector; styles: Styles }) {
  const busy = connector.connecting !== null;
  const error = connector.error?.from === "field" ? connector.error.message : null;
  const [draft, setDraft] = useState("");
  const [kind, setKind] = useState<SourceKind>("personal");

  async function connect() {
    if (await connector.connect(draft.trim(), kind, "field")) {
      setDraft("");
    }
  }

  return (
    <View style={styles.cardBody}>
      <View style={styles.rowWrap}>
        <View style={[styles.inputWrap, styles.flex1]}>
          <Icon name={draftKind(draft) === "folder" ? "Folder" : "Github"} size={16} color={styles.iconMuted.color} />
          <TextInput
            accessibilityLabel="Skill repo to connect"
            placeholder="owner/repo, git URL, or /path/to/folder"
            value={draft}
            onChangeText={setDraft}
            onSubmitEditing={() => void connect()}
            autoCapitalize="none"
            autoCorrect={false}
            style={[styles.inputBare, styles.flex1]}
          />
        </View>
        <Chip
          label={connector.connecting?.from === "field" ? "Connecting…" : "Connect"}
          styles={styles}
          onPress={busy ? undefined : () => void connect()}
        />
      </View>
      <View style={styles.rowWrap}>
        <Text style={styles.muted}>Label as</Text>
        {(["team", "personal", "imported"] as const).map((k) => (
          <Chip key={k} label={SCOPE_LABEL[k]} active={kind === k} styles={styles} onPress={() => setKind(k)} />
        ))}
      </View>
      <Text style={styles.muted}>{repoHint(draft)}</Text>
      {error ? <Text style={[styles.muted, styles.danger]}>{error}</Text> : null}
    </View>
  );
}

// ---------- small bits ----------

function sourceLabel(values: PipelineConfig, id: string) {
  if (id === MACHINE_SOURCE) {
    return "This machine";
  }
  if (id === KIT_SOURCE) {
    return "Kit";
  }
  return values.sources.find((s) => s.id === id)?.label ?? `${id} (removed)`;
}

// `filled` makes the active chip solid (foreground fill, inverted text) instead of outlined.
function Chip({
  label,
  active,
  filled,
  styles,
  onPress,
}: {
  label: string;
  active?: boolean;
  filled?: boolean;
  styles: Styles;
  onPress?(): void;
}) {
  const on = active ? (filled ? styles.chipFilled : styles.chipActive) : null;
  const onText = active ? (filled ? styles.chipTextFilled : styles.chipTextActive) : null;
  return (
    <Pressable
      accessibilityRole="button"
      disabled={!onPress}
      onPress={onPress}
      style={[styles.chip, on]}
    >
      <Text style={[styles.chipText, onText]}>{label}</Text>
    </Pressable>
  );
}

function Stepper({
  label,
  value,
  styles,
  onChange,
}: {
  label: string;
  value: number;
  styles: Styles;
  onChange(value: number): void;
}) {
  return (
    <View style={styles.rowWrap}>
      <Chip label="−" styles={styles} onPress={() => onChange(Math.max(1, value - 1))} />
      <Text style={styles.body}>
        {value} {label}
      </Text>
      <Chip label="+" styles={styles} onPress={() => onChange(Math.min(20, value + 1))} />
    </View>
  );
}

function createStyles(theme: Theme, compact: boolean) {
  const c = theme.colors;
  const pad = compact ? 16 : 20;
  return {
    pipeButton: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 8,
      height: 30,
      paddingHorizontal: 12,
      borderWidth: 1,
      borderColor: c.border,
      borderRadius: 7,
      backgroundColor: "transparent",
    },
    pipeButtonOn: { borderColor: c.accent, backgroundColor: c.surface2 },
    pipeDots: { flexDirection: "row" as const, gap: 3 },
    pipeDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: c.statusSuccess },
    pipeButtonText: { color: c.foreground, fontSize: 12.5 },
    overlay: {
      // Above the dashboard header, which sits at zIndex 10 so its menus clear the tab body.
      zIndex: 20,
      position: "absolute" as const,
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      flexDirection: "row" as const,
      justifyContent: "flex-end" as const,
    },
    backdrop: {
      position: "absolute" as const,
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      backgroundColor: "rgba(0, 0, 0, 0.32)",
    },
    drawer: {
      width: compact ? ("100%" as const) : 380,
      maxWidth: "100%" as const,
      height: "100%" as const,
      backgroundColor: c.surface0,
      borderLeftWidth: compact ? 0 : 1,
      borderLeftColor: c.border,
      paddingTop: compact ? 16 : 20,
      gap: 8,
    },
    header: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      flexWrap: "wrap" as const,
      gap: 10,
      paddingHorizontal: pad,
    },
    title: { color: c.foreground, fontSize: 18, fontWeight: "600" as const },
    headerActions: { flexDirection: "row" as const, gap: 8, marginLeft: "auto" as const },
    headerButtonText: { color: c.foregroundMuted, fontSize: 13 },
    hint: { color: c.foregroundMuted, fontSize: 12, paddingHorizontal: pad },
    danger: { color: c.statusDanger },
    warning: { color: c.statusWarning },
    hintStrong: { color: c.foreground, fontWeight: "600" as const },
    hintMono: { fontFamily: "monospace" },
    tabRow: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      justifyContent: "space-between" as const,
      paddingHorizontal: pad,
    },
    segmented: {
      flexDirection: "row" as const,
      borderWidth: 1,
      borderColor: c.border,
      borderRadius: 8,
      backgroundColor: c.surface1,
      padding: 2,
      gap: 2,
    },
    segment: { borderRadius: 6, paddingHorizontal: 10, paddingVertical: 4 },
    segmentActive: { backgroundColor: c.surface2 },
    switchTrack: {
      width: 30,
      height: 18,
      borderRadius: 9,
      borderWidth: 1,
      borderColor: c.border,
      backgroundColor: c.surface2,
      justifyContent: "center" as const,
      paddingHorizontal: 2,
    },
    switchTrackOn: { backgroundColor: c.statusSuccess, borderColor: c.statusSuccess },
    switchThumb: { width: 12, height: 12, borderRadius: 6, backgroundColor: c.foregroundMuted },
    switchThumbOn: { backgroundColor: c.surface0, alignSelf: "flex-end" as const },
    flex1: { flex: 1 },
    bodyContent: { padding: pad, gap: 12, paddingBottom: 40 },
    card: {
      borderWidth: 1,
      borderColor: c.border,
      borderRadius: 12,
      backgroundColor: c.surface1,
      padding: 14,
      gap: 10,
    },
    cardTitle: { color: c.foreground, fontSize: 15, fontWeight: "600" as const },
    cardHeader: { flexDirection: "row" as const, alignItems: "center" as const, gap: 10 },
    cardBody: { gap: 10, paddingTop: 4 },
    badge: {
      width: 22,
      height: 22,
      borderRadius: 11,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      backgroundColor: c.surface2,
    },
    badgeText: { color: c.foreground, fontSize: 12, fontWeight: "600" as const },
    chevron: { color: c.foregroundMuted, fontSize: 18 },
    chevronOpen: { transform: [{ rotate: "90deg" }] },
    gridRow: { flexDirection: "row" as const, alignItems: "flex-start" as const, gap: 8 },
    gridCell: { flex: 1, gap: 6 },
    requiredTag: { color: c.statusWarning, fontSize: 10, fontWeight: "600" as const },
    chipDashed: { borderStyle: "dashed" as const },
    handoff: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8, paddingLeft: 21 },
    handoffRule: { width: 1, height: 24, backgroundColor: c.border },
    handoffChip: {
      borderWidth: 1,
      borderColor: c.border,
      borderRadius: 999,
      paddingHorizontal: 8,
      paddingVertical: 2,
    },
    handoffText: { color: c.foregroundMuted, fontSize: 11 },
    handoffTextAuto: { color: c.statusSuccess, fontSize: 11 },
    closedCircle: {
      width: 22,
      height: 22,
      borderRadius: 11,
      borderWidth: 1,
      borderStyle: "dashed" as const,
      borderColor: c.foregroundMuted,
    },
    linkSmall: { color: c.accent, fontSize: 11 },
    label: { width: 64, color: c.foregroundMuted, fontSize: 11.5, paddingTop: 4 },
    body: { color: c.foreground, fontSize: 13 },
    muted: { color: c.foregroundMuted, fontSize: 12 },
    stepValue: { minWidth: 44, textAlign: "center" as const },
    warn: { color: c.foregroundMuted, fontSize: 12, fontStyle: "italic" as const },
    link: { color: c.accent, fontSize: 13 },
    rowWrap: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      flexWrap: "wrap" as const,
      gap: 8,
    },
    pushRight: { marginLeft: "auto" as const },
    noWrap: { flexWrap: "nowrap" as const },
    selfStart: { alignSelf: "flex-start" as const },
    iconMuted: { color: c.foregroundMuted },
    sectionLabel: { color: c.foregroundMuted, fontSize: 12, fontWeight: "600" as const },
    list: {
      borderWidth: 1,
      borderColor: c.border,
      borderRadius: 12,
      backgroundColor: c.surface1,
      overflow: "hidden" as const,
    },
    sourceRow: { padding: 12, gap: 8 },
    sourceRowRule: { borderTopWidth: 1, borderTopColor: c.border },
    iconTile: {
      width: 32,
      height: 32,
      borderRadius: 8,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      backgroundColor: c.surface2,
    },
    pill: {
      borderWidth: 1,
      borderColor: c.border,
      borderRadius: 999,
      paddingHorizontal: 8,
      paddingVertical: 1,
    },
    pillText: { color: c.foregroundMuted, fontSize: 11 },
    mono: { fontFamily: "monospace", fontSize: 11.5, color: c.foregroundMuted },
    inputWrap: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 8,
      borderWidth: 1,
      borderColor: c.border,
      borderRadius: 8,
      paddingHorizontal: 10,
      backgroundColor: c.surface0,
    },
    inputBare: { paddingVertical: 6, color: c.foreground },
    gap6: { gap: 6 },
    chipRow: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 6 },
    chip: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 6,
      borderWidth: 1,
      borderColor: c.border,
      borderRadius: 999,
      paddingHorizontal: 10,
      paddingVertical: 4,
      backgroundColor: c.surface0,
    },
    chipActive: { backgroundColor: c.surface2, borderColor: c.foregroundMuted },
    chipText: { color: c.foreground, fontSize: 12 },
    chipTextActive: { color: c.foreground, fontSize: 12, fontWeight: "600" as const },
    chipFilled: { backgroundColor: c.foreground, borderColor: c.foreground },
    chipTextFilled: { color: c.surface0, fontSize: 12, fontWeight: "600" as const },
    input: {
      borderWidth: 1,
      borderColor: c.border,
      borderRadius: 8,
      paddingHorizontal: 10,
      paddingVertical: 6,
      color: c.foreground,
      backgroundColor: c.surface0,
    },
    picker: {
      borderWidth: 1,
      borderColor: c.border,
      borderRadius: 10,
      padding: 10,
      gap: 6,
      backgroundColor: c.surface2,
    },
    pickerRow: {
      flexDirection: "row" as const,
      justifyContent: "space-between" as const,
      paddingVertical: 4,
    },
    code: {
      fontFamily: "monospace",
      fontSize: 12,
      color: c.foreground,
      backgroundColor: c.surface2,
      borderRadius: 8,
      padding: 10,
    },
  };
}
