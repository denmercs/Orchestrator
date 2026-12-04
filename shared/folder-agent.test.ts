import assert from "node:assert/strict";
import { test } from "node:test";
import { createAgentInFolder, type FolderAgentPaseo } from "./folder-agent";

type Opts = { title: string };
type Entry = { id: string; workspaceDirectory?: string; archivingAt?: string | null };

function fake(entries: Entry[] | Error) {
  const calls: string[] = [];
  const paseo: FolderAgentPaseo<Opts> = {
    agents: {
      create: async (o) => {
        calls.push(`new-workspace ${o.cwd} ${o.title}`);
        return { id: "a_new" };
      },
    },
    workspaces: {
      list: async () => {
        if (entries instanceof Error) throw entries;
        return { entries };
      },
      ref: (id) => ({
        agents: {
          create: async (o) => {
            calls.push(`in ${id} ${o.title}`);
            return { id: "a_in" };
          },
        },
      }),
    },
  };
  return { paseo, calls };
}

test("an agent for a folder with an open workspace starts in that workspace", async () => {
  const { paseo, calls } = fake([
    { id: "wks_other", workspaceDirectory: "/repo/other" },
    { id: "wks_repo", workspaceDirectory: "/repo" },
  ]);
  assert.deepEqual(await createAgentInFolder(paseo, "/repo/", { title: "t" }), { id: "a_in" });
  assert.deepEqual(calls, ["in wks_repo t"]);
});

test("a folder with no open workspace falls back to creating by folder", async () => {
  const { paseo, calls } = fake([{ id: "wks_other", workspaceDirectory: "/repo/other" }]);
  await createAgentInFolder(paseo, "/repo", { title: "t" });
  assert.deepEqual(calls, ["new-workspace /repo t"]);
});

test("a workspace being archived is not reused", async () => {
  const { paseo, calls } = fake([{ id: "wks_repo", workspaceDirectory: "/repo", archivingAt: "2026-12-04T00:00:00Z" }]);
  await createAgentInFolder(paseo, "/repo", { title: "t" });
  assert.deepEqual(calls, ["new-workspace /repo t"]);
});

test("a listing that fails still starts the agent by folder", async () => {
  const { paseo, calls } = fake(new Error("offline"));
  await createAgentInFolder(paseo, "/repo", { title: "t" });
  assert.deepEqual(calls, ["new-workspace /repo t"]);
});

test("a handle with no workspace listing creates by folder", async () => {
  const { paseo, calls } = fake([]);
  delete paseo.workspaces.list;
  await createAgentInFolder(paseo, "/repo", { title: "t" });
  assert.deepEqual(calls, ["new-workspace /repo t"]);
});
