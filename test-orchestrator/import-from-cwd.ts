import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

// Imports a package's ES module entry from `cwd`, found through its own `exports`: the same file a spec's
// `import ... from "<name>"` gets, so they share state. The package's require entry throws under Vitest.
// Returns undefined when the package is not installed there. When it is installed without an ES module entry,
// throws if `required`, else returns undefined too.
export async function importFromCwd(name: string, cwd: string, required = true): Promise<Record<string, unknown> | undefined> {
  let packageJson: string;
  try {
    packageJson = createRequire(`${cwd}/`).resolve(`${name}/package.json`);
  } catch {
    return undefined;
  }
  const exported = (JSON.parse(readFileSync(packageJson, "utf8")) as { exports?: Record<string, unknown> }).exports?.["."] as Record<string, unknown> | undefined;
  const importEntry = exported?.import;
  const entry = typeof importEntry === "string" ? importEntry : (importEntry as { default?: string } | undefined)?.default;
  if (!entry) {
    if (required) throw new Error(`testorch: cannot find the ES module entry of ${name}`);
    return undefined;
  }
  return (await import(pathToFileURL(join(dirname(packageJson), entry)).href)) as Record<string, unknown>;
}
