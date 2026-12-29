import type { VerifyDriver } from "../server/verify-gate";

// A fake Verify runner that passes whatever commit it is started on.
export function passingVerifyDriver(): VerifyDriver {
  let sha = "";
  return {
    start: async (job) => {
      sha = job.sha;
      return { jobId: "j1" };
    },
    read: () => ({ state: "done", result: { sha, tree: "t", ok: true, commands: [], reason: null, scope: "off" } }),
    finish: async () => {},
    snapshot: async () => null,
  };
}
