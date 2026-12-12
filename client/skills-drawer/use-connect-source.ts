import { useRef, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import { addSkillSource, type PipelineConfig, type SkillSource } from "../../shared/pipeline";
import { connectErrorFor, connectThrownFor, connectedSource, upsertSource } from "../skills-drawer-model";
import type { Pipeline } from "./use-pipeline";

type SourceKind = SkillSource["kind"];

// Which card started a connect, so each card shows its own progress and error.
export type ConnectFrom = "search" | "field";
export type Connector = ReturnType<typeof useConnectSource>;

// Clones (or checks) a location and saves it as a pinned source. One per Sources tab, shared by the
// search card and the connect field: each connect saves the whole sources list, so only one runs
// at a time.
export function useConnectSource(pipeline: Pipeline, values: PipelineConfig) {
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
        setError(connectErrorFor(result.error, from));
        return false;
      }
      return await pipeline.save({
        sources: upsertSource(values.sources, connectedSource(result, kind)),
      });
    } catch (cause) {
      setError(connectThrownFor(cause, from));
      return false;
    } finally {
      running.current = false;
      setConnecting(null);
    }
  }

  return { connect, connecting, error };
}
