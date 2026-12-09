#!/usr/bin/env node
// Stand-in for the vitest bin. `run` writes the recorded report (report.json, copied in beside this file by the test)
// to --outputFile with {{ROOT}} pointed at the cwd; `list` writes the repo's one spec file.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const [command, ...args] = process.argv.slice(2);
const flag = (name) => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const root = process.cwd().replaceAll("\\", "/");

if (command === "list") {
  writeFileSync(flag("json"), JSON.stringify([{ file: `${root}/cart.spec.js` }]));
} else {
  const recorded = readFileSync(join(fileURLToPath(new URL(".", import.meta.url)), "report.json"), "utf8");
  writeFileSync(flag("outputFile"), recorded.replaceAll("{{ROOT}}", root));
  // Like Vitest, exit non-zero when the report holds a failure.
  process.exitCode = JSON.parse(recorded).numFailedTests > 0 ? 1 : 0;
}
