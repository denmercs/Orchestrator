import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import {
  MACHINE_SOURCE,
  checkSkillSource,
  removeSkillSource,
  type PipelineConfig,
  type SkillSource,
} from "../../shared/pipeline";
import { SCOPE_LABEL, sourceRows, type SourceIcon } from "../pipeline-drawer-model";
import {
  disconnectPrompt,
  replaceSource,
  shortSha,
  updateFromError,
  updateFromResult,
  updateView,
  usedByLabels,
  withoutSource,
  type UpdateCheck,
} from "../skills-drawer-model";
import { AddSource } from "./add-source";
import { Chip } from "./controls";
import type { Styles } from "./styles";
import { useConnectSource } from "./use-connect-source";
import type { Pipeline } from "./use-pipeline";

export function SourcesTab({ pipeline, values, styles }: { pipeline: Pipeline; values: PipelineConfig; styles: Styles }) {
  const machineCount = pipeline.catalog.filter((s) => s.source === MACHINE_SOURCE).length;
  const connector = useConnectSource(pipeline, values);
  const rows = sourceRows(values.sources, pipeline.statuses, machineCount);

  function updateSource(id: string, change: (source: SkillSource) => SkillSource) {
    return pipeline.save({ sources: replaceSource(values.sources, id, change) });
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
  const usedBy = usedByLabels(values.phases, row.id);
  const view = update ? updateView(update) : null;

  async function runCheck() {
    setChecking(true);
    try {
      const result = await check({ id: row.id });
      setUpdate(updateFromResult(result));
    } catch (cause) {
      setUpdate(updateFromError(cause));
    } finally {
      setChecking(false);
    }
  }

  async function removeSource() {
    const saved = await pipeline.save({ sources: withoutSource(values.sources, row.id) });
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
            {disconnectPrompt(row.name, usedBy)}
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

          {update && view ? (
            <View style={styles.picker}>
              {view.kind === "error" ? (
                <Text style={[styles.muted, styles.danger]}>{view.summary}</Text>
              ) : view.kind === "current" ? (
                <Text style={styles.muted}>Up to date.</Text>
              ) : (
                <>
                  <Text style={styles.body}>{view.summary}</Text>
                  {view.commits.map((commit) => (
                    <Text key={commit.sha} style={styles.muted}>
                      {shortSha(commit.sha)} {commit.subject}
                    </Text>
                  ))}
                  <Text style={styles.muted}>
                    Skills are instructions agents follow, often with auto-accept. Read the changes before updating.
                  </Text>
                  <Chip
                    label={view.updateLabel}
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
