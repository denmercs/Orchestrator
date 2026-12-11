import { readSultiId } from "../voice/sulti-session";
import type { PaseoHandle } from "../rpc/deps";

// The tick's Paseo handle for manager steers, except that it refuses to send to the Sulti session: a manager.md that
// names Sulti must not make the manager steer land there. Status lines reach Sulti through `steerSulti` only.
export const neverSulti = (paseo: PaseoHandle, sultiHome?: string): PaseoHandle => ({
  ...paseo,
  agents: {
    ...paseo.agents,
    ref: (id: string) => {
      if (id === readSultiId(sultiHome)) throw new Error("The tick never steers the Sulti session.");
      return paseo.agents.ref(id);
    },
  },
});
