import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { LoopHost } from "../shared/loop-host";
import { paseoLoopHost } from "./loop-host-paseo";

type PaseoApi = PluginHandlerContext["paseo"];

const PROBE_EVERY_MS = 30_000;
const PROBE_TIMEOUT_MS = 5_000;

export type ControlRoomConnection = ReturnType<typeof createControlRoomConnection>;

// The last Paseo handle any handler was given, and whether it still answers.
export function createControlRoomConnection(options: {
  loop: { rememberHost(host: LoopHost): void };
  now?: () => number;
  probeEveryMs?: number;
  probeTimeoutMs?: number;
}) {
  const now = options.now ?? Date.now;
  const probeEveryMs = options.probeEveryMs ?? PROBE_EVERY_MS;
  const probeTimeoutMs = options.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
  let handle: PaseoApi | null = null;
  let probed: { at: number; result: Promise<boolean> } | null = null;

  const probe = async (paseo: PaseoApi): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("probe timed out")), probeTimeoutMs);
      });
      await Promise.race([paseo.projects.list(), timeout]);
      return true;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    rememberPaseo(paseo: PaseoApi) {
      if (handle !== paseo) probed = null;
      handle = paseo;
      options.loop.rememberHost(paseoLoopHost(paseo));
    },
    paseo: (): PaseoApi | null => handle,
    async connected(): Promise<boolean> {
      if (!handle) return false;
      if (!probed || now() - probed.at >= probeEveryMs) probed = { at: now(), result: probe(handle) };
      return probed.result;
    },
  };
}
