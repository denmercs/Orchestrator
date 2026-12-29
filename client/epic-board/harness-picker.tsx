import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/react-native";
import {
  createHarnessEpicRpc,
  listHarnessInitiatives,
  phaseLabel,
  planHarnessPhaseRpc,
  type HarnessRepo,
  type HarnessTracker,
} from "../../shared/orchestration";
import { fileInitiativeRpc } from "../../shared/factory-file";
import { stopInitiativeLoop } from "../../shared/initiative-loop";
import type { Theme } from "../epic-board-model";
import { ActionMenu, Button, IconButton, type MenuEntry } from "./controls";
import type { Styles } from "./styles";

// Every initiative in the repos Paseo knows, in the layout the plugin creates (see
// server/harness-layout.ts). Opening a phase shows it on the board; "New initiative" and
// "New phase" scaffold the folders so every repo's .harness looks the same.
type Draft = { repo: string; initiative: string; initiativeTitle: string; epicTitle: string; tracker: HarnessTracker };

export function HarnessPicker({
  styles,
  theme,
  active,
  onPicked,
  onOpenAgent,
  onCancel,
}: {
  styles: Styles;
  theme: Theme;
  active: { repo: string; epic: string } | null;
  onPicked(next: { repo?: string; epic?: string }): void;
  onOpenAgent: ((agentId: string) => void) | null;
  onCancel(): void;
}) {
  const paseo = usePaseo();
  const list = useRpc(listHarnessInitiatives);
  const create = useRpc(createHarnessEpicRpc);
  const plan = useRpc(planHarnessPhaseRpc);
  const fileInitiative = useRpc(fileInitiativeRpc);
  const stopLoop = useRpc(stopInitiativeLoop);
  const toast = useToast();
  const [repos, setRepos] = useState<HarnessRepo[] | null>(null);
  const [reload, setReload] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [menu, setMenu] = useState<{ title: string; items: MenuEntry[] } | null>(null);
  // One repo's initiatives, or every repo's when null.
  const [repoFilter, setRepoFilter] = useState<string | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `reload` is the trigger: bumping it refetches the initiative list, though the body never reads it
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const { projects } = await paseo.projects.list();
        const result = await list({ repos: projects.map((project) => project.projectRootPath) });
        if (!cancelled) setRepos(result.repos);
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : "Could not list initiatives");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [paseo, list, reload]);

  // Start files the initiative's not-yet-started stories for the manager; Stop stops new work.
  async function toggleLoop(repo: string, initiative: string, on: boolean) {
    if (busy) return;
    setBusy(true);
    try {
      if (on) {
        const result = await stopLoop({ repo, initiative });
        if (!result.ok) toast.error(result.error ?? "Could not stop the loop.");
        else toast.show("Loop stopped. Running agents keep going; nothing new starts.");
        return;
      }
      const result = await fileInitiative({ repo, initiative });
      if (!result.ok) {
        toast.error(result.error ?? "Could not file the stories.");
        return;
      }
      if (result.warning) toast.error(`Filed, but the manager wasn't told: ${result.warning}`);
      toast.show(result.slices.length ? `Filed ${result.slices.length} for the manager: ${result.slices.join(", ")}.` : "Nothing new to file: every story is already started or filed.", { variant: "success" });
    } finally {
      setBusy(false);
      setReload((n) => n + 1);
    }
  }

  async function submit() {
    if (!draft || busy) return;
    if (!draft.repo) {
      toast.error("Pick a repo for the initiative.");
      return;
    }
    setBusy(true);
    try {
      const result = await create(draft);
      if (!result.ok) {
        toast.error(result.error ?? "Could not create the phase.");
        return;
      }
      if (result.warning) toast.error(`Created ${result.epic}, but the architecture session didn't start: ${result.warning}`);
      else toast.show(`Created ${result.epic}. Architecture session started.`, { variant: "success" });
      if (result.epic) onPicked({ repo: draft.repo, epic: result.epic });
      if (result.agentId) onOpenAgent?.(result.agentId);
    } finally {
      setBusy(false);
    }
  }

  // Re-runs (or resumes) a phase's architecture session; the agent picks up the existing files.
  async function planPhase(repo: string, epic: string) {
    if (busy) return;
    setBusy(true);
    try {
      const result = await plan({ repo, epic });
      if (!result.ok) {
        toast.error(result.error ?? "Could not start the architecture session.");
        return;
      }
      toast.show("Architecture session started.", { variant: "success" });
      if (result.agentId) onOpenAgent?.(result.agentId);
    } finally {
      setBusy(false);
    }
  }

  const input = (value: string, placeholder: string, onChange: (text: string) => void) => (
    <TextInput
      value={value}
      onChangeText={onChange}
      placeholder={placeholder}
      placeholderTextColor={theme.colors.foregroundMuted}
      autoCorrect={false}
      style={styles.input}
      onSubmitEditing={() => void submit()}
    />
  );

  const form = (repo: string, initiative: string) =>
    draft && draft.repo === repo && draft.initiative === initiative ? (
      <View style={styles.repoRow}>
        {input(draft.epicTitle, "Phase name", (text) => setDraft({ ...draft, epicTitle: text }))}
        <Button label={busy ? "Creating…" : "Create"} primary disabled={busy} styles={styles} onPress={() => void submit()} />
        <Button label="Cancel" styles={styles} onPress={() => setDraft(null)} />
      </View>
    ) : null;

  // New initiative: pick the repo here instead of from a button on every repo.
  const newInitiative =
    draft && !draft.initiative ? (
      <View style={[styles.previewBox, styles.repoForm]}>
        <Text style={styles.sectionLabel}>NEW INITIATIVE</Text>
        <View style={styles.actions}>
          {(repos ?? []).map((repo) => (
            <Button
              key={repo.repo}
              label={draft.repo === repo.repo ? `✓ ${repo.name}` : repo.name}
              primary={draft.repo === repo.repo}
              styles={styles}
              onPress={() => setDraft({ ...draft, repo: repo.repo })}
            />
          ))}
        </View>
        {input(draft.initiativeTitle, "Initiative name", (text) => setDraft({ ...draft, initiativeTitle: text }))}
        {input(draft.epicTitle, "First phase name", (text) => setDraft({ ...draft, epicTitle: text }))}
        <View style={styles.actions}>
          {/* Work initiatives stay local (stories in .harness); personal ones can publish to Jira. */}
          <Button
            label={draft.tracker === "jira" ? "✓ Publish to Jira" : "Publish to Jira"}
            styles={styles}
            onPress={() => setDraft({ ...draft, tracker: draft.tracker === "jira" ? "local" : "jira" })}
          />
          <View style={styles.flex} />
          <Button label="Cancel" styles={styles} onPress={() => setDraft(null)} />
          <Button label={busy ? "Creating…" : "Create"} primary disabled={busy} styles={styles} onPress={() => void submit()} />
        </View>
      </View>
    ) : null;

  const filtered = repos?.find((repo) => repo.repo === repoFilter) ?? null;
  const shown = filtered ? [filtered] : (repos ?? []);
  const repoChoices: MenuEntry[] = [
    { label: "All repos", icon: filtered ? "Folder" : "Check", onPress: () => setRepoFilter(null) },
    ...(repos ?? []).map((repo) => ({
      label: repo.name,
      icon: filtered?.repo === repo.repo ? "Check" : "Folder",
      onPress: () => setRepoFilter(repo.repo),
    })),
  ];

  return (
    <View style={styles.repoForm}>
      <View style={styles.headRow}>
        <Text style={[styles.panelTitle, styles.flex]} numberOfLines={1}>
          Initiatives
        </Text>
        {(repos?.length ?? 0) > 1 ? (
          <Button
            label={`${filtered ? filtered.name : "All repos"} ▾`}
            styles={styles}
            onPress={() => setMenu({ title: "Show initiatives from", items: repoChoices })}
          />
        ) : null}
        <Button
          label="New initiative"
          primary
          disabled={!repos?.length}
          styles={styles}
          onPress={() =>
            setDraft({
              repo: repos?.length === 1 ? repos[0].repo : "",
              initiative: "",
              initiativeTitle: "",
              epicTitle: "",
              tracker: "local",
            })
          }
        />
        <IconButton icon="X" label="Close" theme={theme} styles={styles} onPress={onCancel} />
      </View>
      <Text style={styles.hint}>Each repo keeps them in .harness/initiatives. Open a phase to see it on the board.</Text>
      {newInitiative}
      {error ? <Text style={styles.danger}>{error}</Text> : null}
      {!repos && !error ? <Text style={styles.muted}>Looking through your repos…</Text> : null}
      {repos?.length === 0 ? <Text style={styles.muted}>No git repos in Paseo yet. Add one as a project first.</Text> : null}
      {shown.map((repo) => (
        <View key={repo.repo} style={styles.step}>
          <Text style={styles.stepLabel}>{repo.name.toUpperCase()}</Text>
          {repo.initiatives.length === 0 ? <Text style={styles.hint}>No initiatives yet.</Text> : null}
          {repo.initiatives.map((initiative) => {
            const on = initiative.loop === "on";
            const items: MenuEntry[] = [
              ...(initiative.loop !== "done" && initiative.epics.length > 0
                ? [
                    {
                      label: on ? "Stop loop" : "Start loop",
                      icon: on ? "Square" : "Play",
                      onPress: () => void toggleLoop(repo.repo, initiative.slug, on),
                    },
                  ]
                : []),
              {
                label: "New phase",
                icon: "Plus",
                onPress: () =>
                  setDraft({ repo: repo.repo, initiative: initiative.slug, initiativeTitle: "", epicTitle: "", tracker: initiative.tracker }),
              },
            ];
            return (
              <View key={initiative.slug} style={styles.listGroup}>
                <View style={styles.listRow}>
                  <View style={styles.listRowText}>
                    <View style={styles.listRowTop}>
                      <Text style={[styles.nodeTitle, styles.shrink]} numberOfLines={1}>
                        {initiative.title}
                      </Text>
                      {on ? <Text style={[styles.chip, { color: theme.colors.accent, borderColor: theme.colors.accent }]}>Running</Text> : null}
                      {initiative.loop === "done" ? (
                        <Text style={[styles.chip, { color: theme.colors.statusSuccess, borderColor: theme.colors.statusSuccess }]}>Done</Text>
                      ) : null}
                    </View>
                    <Text style={styles.hint} numberOfLines={1}>
                      {initiative.slug}  ·  {initiative.tracker === "jira" ? "Jira" : "local"}
                    </Text>
                  </View>
                  <IconButton
                    icon="MoreHorizontal"
                    label={`${initiative.title} actions`}
                    theme={theme}
                    styles={styles}
                    onPress={() => setMenu({ title: initiative.title, items })}
                  />
                </View>
                {form(repo.repo, initiative.slug) ? (
                  <View style={[styles.listRowDivider, styles.listRowPad]}>{form(repo.repo, initiative.slug)}</View>
                ) : null}
                {initiative.epics.length === 0 ? (
                  <Text style={[styles.hint, styles.listRowDivider, styles.listRowPad]}>No phases yet.</Text>
                ) : null}
                {initiative.epics.map((epic) => {
                  const current = active?.repo === repo.repo && active.epic === epic.path;
                  return (
                    <Pressable
                      key={epic.path}
                      accessibilityRole="button"
                      accessibilityLabel={`Open ${phaseLabel(epic.id)}, ${epic.title}`}
                      disabled={busy}
                      onPress={() => onPicked({ repo: repo.repo, epic: epic.path })}
                      style={[styles.listRow, styles.listRowDivider]}
                    >
                      <View style={styles.listRowText}>
                        <View style={styles.listRowTop}>
                          <Text style={styles.nodeId}>{phaseLabel(epic.id)}</Text>
                          <Text style={[styles.nodeTitle, styles.shrink]} numberOfLines={1}>
                            {epic.title}
                          </Text>
                        </View>
                        <Text style={styles.hint} numberOfLines={1}>
                          {epic.merged}/{epic.stories} merged{current ? "  ·  on the board" : ""}
                        </Text>
                      </View>
                      <IconButton
                        icon="MoreHorizontal"
                        label={`${phaseLabel(epic.id)} actions`}
                        theme={theme}
                        styles={styles}
                        onPress={() =>
                          setMenu({
                            title: `${phaseLabel(epic.id)}: ${epic.title}`,
                            items: [{ label: "Plan architecture", icon: "Network", onPress: () => void planPhase(repo.repo, epic.path) }],
                          })
                        }
                      />
                      <Icon name="ChevronRight" size={16} color={theme.colors.foregroundMuted} />
                    </Pressable>
                  );
                })}
              </View>
            );
          })}
        </View>
      ))}
      <ActionMenu
        title={menu?.title ?? ""}
        open={menu !== null}
        onOpenChange={(open) => !open && setMenu(null)}
        items={menu?.items ?? []}
        theme={theme}
        styles={styles}
      />
    </View>
  );
}
