#!/usr/bin/env node
// Checks how a repo fares on a clean install of the loop, without touching it:
//   node scripts/clean-install-check.mjs <target> [--pipeline <file>] [--keep]
// Exits 0 with or without needed changes; 1 only when the check itself cannot run.
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
register(pathToFileURL(join(root, "test-support", "resolve-ts.mjs")));
const { CLEAN_INSTALL_USAGE, cleanInstallCheck, formatCleanInstall, parseCleanInstallArgs } = await import(
  pathToFileURL(join(root, "server", "clean-install-check.ts")).href
);

let args;
try {
  args = parseCleanInstallArgs(process.argv.slice(2));
} catch (error) {
  console.error(`${error instanceof Error ? error.message : String(error)}\n${CLEAN_INSTALL_USAGE}`);
  process.exitCode = 1;
}
if (args) {
  try {
    const result = await cleanInstallCheck(args.target, { pipeline: args.pipeline, keep: args.keep });
    console.log(formatCleanInstall(result, args.keep));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
