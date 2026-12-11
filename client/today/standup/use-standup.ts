import { useCallback, useEffect, useMemo, useState } from "react";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/react-native";
import {
  detectOrchestrationObsidian,
  listOrchestrationFolders,
  listOrchestrationMergedPrs,
  listOrchestrationStandupTodos,
  listOrchestrationStandupWork,
  listOrchestrationTemplates,
  saveOrchestrationStandupTodos,
  upsertOrchestrationStandupNote,
  type StandupTodo,
  type StandupTodoKind,
} from "../../../shared/orchestration";
import { standupSettings } from "../../../shared/settings";
import { PR_POLL_MS } from "../../../shared/timing";
import {
  errorMessage,
  personalPreview,
  splitMergedPrs,
  splitTodos,
  withAddedTodo,
  withRemovedTodo,
  withToggledTodo,
  type FolderListing,
  type MergedListing,
  type TemplateListing,
  type WorkListing,
} from "../standup-model";

export function useStandup() {
  const settings = useSettings(standupSettings);
  const listFolders = useRpc(listOrchestrationFolders);
  const listTemplates = useRpc(listOrchestrationTemplates);
  const listMerged = useRpc(listOrchestrationMergedPrs);
  const listWork = useRpc(listOrchestrationStandupWork);
  const upsertNote = useRpc(upsertOrchestrationStandupNote);
  const listTodos = useRpc(listOrchestrationStandupTodos);
  const saveTodos = useRpc(saveOrchestrationStandupTodos);
  const detectObsidian = useRpc(detectOrchestrationObsidian);
  const toast = useToast();
  const [browseOpen, setBrowseOpen] = useState(false);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [completedOpen, setCompletedOpen] = useState(false);
  const [listing, setListing] = useState<FolderListing | null>(null);
  const [templates, setTemplates] = useState<TemplateListing>({
    templates: [],
    suggestedPath: null,
  });
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notePath, setNotePath] = useState<string | null>(null);
  const [vaultPath, setVaultPath] = useState<string | null>(null);
  const [detectedLabel, setDetectedLabel] = useState<string | null>(null);
  const [merged, setMerged] = useState<MergedListing>({ date: "", prs: [], error: null });
  const [work, setWork] = useState<WorkListing>({ items: [], error: null });
  const [todos, setTodos] = useState<StandupTodo[]>([]);
  const [today, setToday] = useState("");
  const [todoKind, setTodoKind] = useState<StandupTodoKind>("todo");
  const [todoDraft, setTodoDraft] = useState("");
  const [todoBusy, setTodoBusy] = useState(false);
  const [personalExpanded, setPersonalExpanded] = useState(false);
  // First-load flags: true once a source's first fetch settles (success or error), never reset,
  // so later polls and refreshes keep content on screen.
  const [mergedSettled, setMergedSettled] = useState(false);
  const [workSettled, setWorkSettled] = useState(false);
  const [todosLoaded, setTodosLoaded] = useState(false);
  const folderPath = settings.status === "ready" ? settings.values.standupFolder : "";
  const templatePath = settings.status === "ready" ? settings.values.templatePath : "";
  // Todos settle with no folder set, but not while settings are still loading the folder.
  const todosSettled = todosLoaded || (settings.status !== "loading" && !folderPath);
  const prsSettled = mergedSettled && workSettled;
  const { workPrs, personalPrs } = useMemo(
    () => splitMergedPrs(merged.prs, work.items),
    [merged.prs, work.items],
  );
  const { openGroups, completedGroups, completedCount } = useMemo(() => splitTodos(todos), [todos]);
  const preview = personalPreview(personalPrs.length, personalExpanded);

  const refreshTemplates = useCallback(
    async (nextFolder: string | null) => {
      try {
        setTemplates(await listTemplates({ folderPath: nextFolder }));
      } catch {
        setTemplates({ templates: [], suggestedPath: null });
      }
    },
    [listTemplates],
  );

  useEffect(() => {
    void detectObsidian({})
      .then((detected) => {
        setVaultPath(detected.vaultPath);
        setDetectedLabel(detected.label);
      })
      .catch(() => {
        setVaultPath(null);
        setDetectedLabel(null);
      });
  }, [detectObsidian]);

  useEffect(() => {
    void refreshTemplates(folderPath || vaultPath);
  }, [folderPath, refreshTemplates, vaultPath]);

  useEffect(() => {
    let cancelled = false;
    async function refreshMerged() {
      try {
        const listing = await listMerged({});
        if (!cancelled) {
          setMerged(listing);
        }
      } catch (error) {
        if (!cancelled) {
          setMerged({
            date: "",
            prs: [],
            error: errorMessage(error, "Unable to list merged pull requests."),
          });
        }
      } finally {
        if (!cancelled) {
          setMergedSettled(true);
        }
      }
    }
    void refreshMerged();
    const timer = setInterval(() => {
      void refreshMerged();
    }, PR_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [listMerged]);

  useEffect(() => {
    let cancelled = false;
    async function refreshWork() {
      try {
        const listing = await listWork({});
        if (!cancelled) {
          setWork(listing);
        }
      } catch (error) {
        if (!cancelled) {
          setWork({
            items: [],
            error: errorMessage(error, "Unable to list DCE stories."),
          });
        }
      } finally {
        if (!cancelled) {
          setWorkSettled(true);
        }
      }
    }
    void refreshWork();
    const timer = setInterval(() => {
      void refreshWork();
    }, PR_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [listWork]);

  const refreshTodos = useCallback(
    async (nextFolder: string) => {
      try {
        const listing = await listTodos({ folderPath: nextFolder });
        setTodos(listing.items);
        setToday(listing.today);
        setNotePath(listing.notePath);
      } catch {
        setTodos([]);
      } finally {
        setTodosLoaded(true);
      }
    },
    [listTodos],
  );

  useEffect(() => {
    if (!folderPath) {
      setTodos([]);
      return;
    }
    void refreshTodos(folderPath);
  }, [folderPath, refreshTodos]);

  const loadFolder = useCallback(
    async (nextPath: string | null) => {
      setBusy(true);
      setBrowseError(null);
      try {
        setListing(await listFolders({ path: nextPath }));
      } catch (error) {
        setBrowseError(errorMessage(error, "Unable to list folders."));
      } finally {
        setBusy(false);
      }
    },
    [listFolders],
  );

  async function openBrowser() {
    setBrowseOpen(true);
    await loadFolder(vaultPath || folderPath || null);
  }

  async function saveValues(next: { standupFolder?: string; templatePath?: string }) {
    if (settings.status !== "ready") {
      return;
    }
    const saved = await settings.save({ ...settings.values, ...next }, settings.revision);
    if (!saved) {
      throw new Error(settings.saveError ?? "Could not save standup settings.");
    }
  }

  async function saveFolderAndUpdate(selectedPath: string) {
    setBusy(true);
    setBrowseError(null);
    try {
      const templateListing = await listTemplates({ folderPath: selectedPath });
      setTemplates(templateListing);
      const nextTemplate = templatePath || templateListing.suggestedPath || "";
      await saveValues({ standupFolder: selectedPath, templatePath: nextTemplate });
      const result = await upsertNote({
        folderPath: selectedPath,
        templatePath: nextTemplate || null,
      });
      setNotePath(result.notePath);
      setMerged((current) => ({ ...current, prs: result.prs, error: null }));
      if (!result.workError) {
        setWork({ items: result.work, error: null });
      }
      await refreshTodos(selectedPath);
      setBrowseOpen(false);
      toast.show(
        result.created
          ? `Created today’s note from ${result.templateName ?? "the template"}.`
          : "Updated today’s standup note.",
        { variant: "success" },
      );
    } catch (error) {
      const message = errorMessage(error, "Unable to update the standup note.");
      setBrowseError(message);
      toast.error(message);
    } finally {
      setBusy(false);
    }
  }

  async function updateExistingFolder() {
    if (!folderPath) {
      await openBrowser();
      return;
    }
    await saveFolderAndUpdate(folderPath);
  }

  /** Rewrites one daily note's items; `date` null targets today's note. */
  async function persistTodos(
    date: string | null,
    nextItems: Pick<StandupTodo, "kind" | "text" | "done">[],
  ) {
    if (!folderPath) {
      throw new Error("Select a standup folder first.");
    }
    setTodoBusy(true);
    try {
      const result = await saveTodos({
        folderPath,
        templatePath: templatePath || null,
        date,
        items: nextItems.map((item) => ({
          kind: item.kind,
          text: item.text,
          done: item.done,
        })),
      });
      setTodos(result.items);
      setToday(result.today);
      return result;
    } finally {
      setTodoBusy(false);
    }
  }

  async function addTodo() {
    const text = todoDraft.trim();
    if (!text || !folderPath) {
      return;
    }
    try {
      await persistTodos(null, withAddedTodo(todos, today, todoKind, text));
      setTodoDraft("");
      toast.show(`Added ${todoKind} to today’s note.`, { variant: "success" });
    } catch (error) {
      toast.error(errorMessage(error, "Unable to save the todo note."));
    }
  }

  async function toggleTodo(target: StandupTodo) {
    try {
      await persistTodos(target.date, withToggledTodo(todos, target));
    } catch (error) {
      toast.error(errorMessage(error, "Unable to update the todo note."));
    }
  }

  async function removeTodo(target: StandupTodo) {
    try {
      await persistTodos(target.date, withRemovedTodo(todos, target));
    } catch (error) {
      toast.error(errorMessage(error, "Unable to remove the todo note."));
    }
  }

  async function chooseTemplate(nextPath: string) {
    try {
      await saveValues({ templatePath: nextPath });
      setTemplateOpen(false);
      toast.show(nextPath ? "Template saved." : "Using the built-in standup template.", {
        variant: "success",
      });
    } catch (error) {
      toast.error(errorMessage(error, "Could not save the template."));
    }
  }

  return {
    browseOpen,
    setBrowseOpen,
    templateOpen,
    setTemplateOpen,
    completedOpen,
    setCompletedOpen,
    listing,
    templates,
    browseError,
    busy,
    notePath,
    vaultPath,
    detectedLabel,
    merged,
    work,
    today,
    todoKind,
    setTodoKind,
    todoDraft,
    setTodoDraft,
    todoBusy,
    personalExpanded,
    setPersonalExpanded,
    folderPath,
    templatePath,
    todosSettled,
    prsSettled,
    workPrs,
    personalPrs,
    openGroups,
    completedGroups,
    completedCount,
    preview,
    refreshTemplates,
    loadFolder,
    openBrowser,
    saveFolderAndUpdate,
    updateExistingFolder,
    addTodo,
    toggleTodo,
    removeTodo,
    chooseTemplate,
  };
}

export type Standup = ReturnType<typeof useStandup>;
