// Writes a facts JSON file into an evidence pack and stamps it in the pack's capture-manifest.json.
// The stamp is {file, sha256, script, written_at}. The pack checker compares the file's sha256 with its stamp, so a
// facts file typed or edited by hand after the capture is caught.
//
// From a capture script:
//   import { writeFacts } from "./write-facts.mjs";
//   writeFacts({ packDir, file: "settings-after.json", data: facts, script: "capture-settings.mjs" });
//
// From a shell:  node write-facts.mjs <packDir> <file> <script-name> < facts.json
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const MANIFEST = "capture-manifest.json";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function readManifest(path) {
  if (!existsSync(path)) return [];
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  const list = Array.isArray(parsed) ? parsed : parsed?.entries;
  if (!Array.isArray(list)) throw new Error(`${path} is not a list of stamps`);
  return list;
}

// Writes `data` (an object, or text that is already JSON) to <packDir>/<file> and records its stamp.
// Writing the same file again replaces its earlier stamp. Returns the stamp.
export function writeFacts({ packDir, file, data, script }) {
  if (!packDir || !file) throw new Error("writeFacts needs packDir and file");
  if (!script) throw new Error("writeFacts needs script: the capture script's name, so the stamp says what produced the file");
  if (/[\\/]/.test(file) || !file.endsWith(".json")) throw new Error(`file must be a plain *.json name inside the pack, got ${file}`);
  if (file === MANIFEST) throw new Error(`${MANIFEST} is written by this helper, not through it`);
  const text = typeof data === "string" ? JSON.stringify(JSON.parse(data), null, 2) : JSON.stringify(data, null, 2);
  if (text === undefined) throw new Error("data is not JSON");
  const bytes = Buffer.from(`${text}\n`, "utf8");
  mkdirSync(packDir, { recursive: true });
  writeFileSync(join(packDir, file), bytes);
  const stamp = { file, sha256: sha256(bytes), script: basename(script), written_at: new Date().toISOString() };
  const manifestPath = join(packDir, MANIFEST);
  const entries = readManifest(manifestPath).filter((entry) => entry?.file !== file);
  entries.push(stamp);
  const tmp = `${manifestPath}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(entries, null, 2)}\n`, "utf8");
  renameSync(tmp, manifestPath);
  return stamp;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [packDir, file, script] = process.argv.slice(2);
  if (!packDir || !file || !script) {
    console.error("usage: node write-facts.mjs <packDir> <file.json> <script-name> < facts.json");
    process.exit(2);
  }
  try {
    const stamp = writeFacts({ packDir, file, script, data: readFileSync(0, "utf8") });
    console.log(`${stamp.file} ${stamp.sha256}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
