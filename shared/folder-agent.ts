// No node:path here: shared/ is bundled into the client too.
const folder = (path: string) => path.replace(/[\\/]+$/, "");

type FolderWorkspace = { id: string; workspaceDirectory?: string; archivingAt?: string | null };

// The slice of a Paseo handle (client or server) `createAgentInFolder` uses, so a fake can stand in for it in tests.
export type FolderAgentPaseo<O> = {
  agents: { create(options: O & { cwd: string }): Promise<{ id: string }> };
  workspaces: {
    // Optional: a handle that cannot list workspaces creates by folder.
    list?(): Promise<{ entries: readonly FolderWorkspace[] }>;
    ref(id: string): { agents: { create(options: O): Promise<{ id: string }> } };
  };
};

// The open workspace already on `cwd`, or null. A listing that fails answers null.
export async function workspaceForFolder<O>(paseo: FolderAgentPaseo<O>, cwd: string): Promise<string | null> {
  // `?.`: some handles (and test fakes) carry no workspaces API at all.
  if (!paseo.workspaces?.list) return null;
  const want = folder(cwd);
  try {
    const { entries } = await paseo.workspaces.list();
    const match = entries.find((w) => !w.archivingAt && w.workspaceDirectory && folder(w.workspaceDirectory) === want);
    return match?.id ?? null;
  } catch {
    return null;
  }
}

// Starts an agent in `cwd` inside the workspace already open on it. `agents.create({ cwd })` alone registers a new
// untitled workspace on every call, and each one stays in the sidebar after its agent is archived.
export async function createAgentInFolder<O>(paseo: FolderAgentPaseo<O>, cwd: string, options: O): Promise<{ id: string }> {
  const workspaceId = await workspaceForFolder(paseo, cwd);
  return workspaceId ? paseo.workspaces.ref(workspaceId).agents.create(options) : paseo.agents.create({ ...options, cwd });
}
