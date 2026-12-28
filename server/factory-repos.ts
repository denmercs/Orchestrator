import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { factoryDir } from "./factory-layout";

// `repos.json` in the harness repo's factory folder: an array of repo roots whose own factories the tick also drives.
export const factoryReposFile = (harnessRepo: string) => join(factoryDir(harnessRepo), "repos.json");

// The repos the factory tick runs for: the harness repo first, then each root listed in its `repos.json` that has a
// factory folder of its own. A missing or broken file means the harness repo alone.
export function factoryRepos(harnessRepo: string): string[] {
  const file = factoryReposFile(harnessRepo);
  let listed: unknown = [];
  if (existsSync(file)) {
    try {
      listed = JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, ""));
    } catch {
      listed = [];
    }
  }
  const extra = Array.isArray(listed)
    ? listed.filter((root): root is string => typeof root === "string" && root.trim() !== "" && existsSync(factoryDir(root.trim())))
    : [];
  return [...new Set([harnessRepo, ...extra.map((root) => root.trim())])];
}
