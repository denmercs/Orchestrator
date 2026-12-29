import { useCallback, useEffect, useState } from "react";
import { usePaseo } from "@getpaseo/plugin/client";
import { profilesFromConfigGet, type AgentProfile } from "../shared/agent-runner";

// The host's agent profiles, read once from Paseo's config; empty when it can't be read.
export function useAgentProfiles(): AgentProfile[] {
  const paseo = usePaseo();
  const [profiles, setProfiles] = useState<AgentProfile[]>([]);

  const reload = useCallback(async () => {
    try {
      setProfiles(profilesFromConfigGet(await paseo.config.get()));
    } catch {
      setProfiles([]);
    }
  }, [paseo]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return profiles;
}
