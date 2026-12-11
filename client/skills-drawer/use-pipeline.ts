import { useCallback, useEffect, useState } from "react";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  getRepoPipelineErrors,
  getSkillCatalog,
  pipelineSettings,
  type CatalogSkill,
  type PipelineConfig,
  type SourceStatus,
  type RepoPipelineErrorEntry,
} from "../../shared/pipeline";

export function usePipeline(open: boolean) {
  const settings = useSettings(pipelineSettings);
  const loadCatalog = useRpc(getSkillCatalog);
  const loadRepoErrors = useRpc(getRepoPipelineErrors);
  const [catalog, setCatalog] = useState<CatalogSkill[]>([]);
  const [statuses, setStatuses] = useState<SourceStatus[]>([]);
  const [repoErrors, setRepoErrors] = useState<RepoPipelineErrorEntry[]>([]);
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
      // Best effort: a failure here must not hide the catalog.
      setRepoErrors(await loadRepoErrors({}).then((r) => r.repos, () => []));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load skills.");
    } finally {
      setLoading(false);
    }
  }, [loadCatalog, loadRepoErrors]);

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

  return { values, settingsError, catalog, statuses, repoErrors, loading, error, setError, reload, save };
}
export type Pipeline = ReturnType<typeof usePipeline>;
