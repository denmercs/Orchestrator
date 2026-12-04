import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

// proof.md is never read: it is the seat's log, and pasted checker output there once fed back into the check.
export type ReaPackCheckInput = {
  packDir: string;
  specText?: string;
  stateText?: string;
  // Capture stamps: every cited facts file must match its entry in capture-manifest.json. Opt-in (the mission sets
  // `capture_stamps: on`); a pack that already has a capture-manifest.json is checked either way.
  captureStamps?: boolean;
};

export type ReaWaiver = { source: string; reason: string };

export type ReaPackCheckResult = {
  ok: boolean;
  reasons: string[];
  waiver?: ReaWaiver;
};

const EV_RE = /ev_[0-9a-fA-F]{16,}/g;
const WAIVER_LINE_RE = /^\s*rea_waiver:\s*(\S+)\s*$/im;
const WAIVER_REASON_RE = /^\s*rea_waiver_reason:\s*(.*?)\s*$/im;

const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");

export function citedEvidenceIds(text: string): string[] {
  return [...new Set(text.match(EV_RE) ?? [])];
}

export function bundleEvidenceIds(bundle: unknown): Set<string> {
  const ids = new Set<string>();
  const walk = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        if ((key === "evidence_id" || key === "id" || key === "evidenceId") && typeof child === "string" && child.startsWith("ev_")) {
          ids.add(child);
        }
        walk(child);
      }
    }
  };
  walk(bundle);
  return ids;
}

export function citedScreenshotRefs(text: string): string[] {
  const refs = new Set<string>();
  const patterns = [
    /(?:\(|`|(?:^|[\s]))((?:\.\/)?(?:[\w./-]*\/)?screenshots\/[A-Za-z0-9_.-]+\.(?:png|jpe?g|webp))/gi,
    /((?:[\w./-]+\/)?ev_[0-9a-fA-F]{16,}(?:__[A-Za-z0-9_.-]+)?\.(?:png|jpe?g|webp))/gi,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const path = match[1]?.replace(/[)`]+$/, "");
      if (path && !path.includes("<") && !path.includes("*")) refs.add(path);
    }
  }
  return [...refs];
}

function resolveExisting(packDir: string, rel: string): string | null {
  const candidates = [rel, join(packDir, rel), join(dirname(packDir), rel), join(packDir, "screenshots", rel)];
  for (const candidate of candidates) {
    const path = isAbsolute(candidate) ? candidate : resolve(packDir, candidate);
    if (existsSync(path) && statSync(path).isFile()) return path;
  }
  return null;
}

function signOffProblems(text: string): string[] {
  const reasons: string[] = [];
  if (!/^##\s*REA sign-off\b/im.test(text)) {
    reasons.push("missing '## REA sign-off' heading in contract.md (or sign-off.md)");
    return reasons;
  }
  for (const check of ["A1", "B1", "C1", "D1"]) {
    const line = text.split(/\n/).find((row) => new RegExp(`\\b${check}\\b`).test(row) && /\|\s*(pass|fail|unknown)\s*\|/i.test(row));
    if (!line) reasons.push(`sign-off check ${check} is missing or has no pass/fail/unknown result`);
  }
  if (!/open unknowns/i.test(text)) reasons.push("sign-off is missing an 'Open unknowns' row");
  if (!/\*?\*?Reviewer:?\*?\*?/i.test(text)) reasons.push("sign-off is missing a Reviewer line");
  return reasons;
}

// The only REA waiver is the structured line `rea_waiver: yes` (with `rea_waiver_reason:`) in the slice spec or state.md.
// Prose that mentions waiving REA is not one. A waiver is reported, never passed: the scout-before-Plan gate stays.
export function reaWaiver(sources: { label: string; text: string }[]): ReaWaiver | null {
  for (const { label, text } of sources) {
    if (WAIVER_LINE_RE.exec(text)?.[1]?.toLowerCase() !== "yes") continue;
    return { source: label, reason: WAIVER_REASON_RE.exec(text)?.[1] ?? "" };
  }
  return null;
}

export function checkReaEvidencePack({ packDir, specText = "", stateText = "", captureStamps = false }: ReaPackCheckInput): ReaPackCheckResult {
  const waiver = reaWaiver([
    { label: "spec.md", text: specText },
    { label: "state.md", text: stateText },
  ]);
  const reasons = waiver ? [waiverReason(waiver)] : [];
  reasons.push(...packProblems(packDir, captureStamps));
  if (packDir && existsSync(packDir)) reasons.push(...acceptanceProblems(packDir, specText));
  return { ok: reasons.length === 0, reasons, ...(waiver ? { waiver } : {}) };
}

function waiverReason({ source, reason }: ReaWaiver): string {
  const why = reason ? `(reason: ${reason.slice(0, 200)})` : "with no rea_waiver_reason";
  return `REA waiver: ${source} declares rea_waiver: yes ${why}; the gate holds until Den decides`;
}

function packProblems(packDir: string, captureStamps = false): string[] {
  const reasons: string[] = [];
  if (!packDir || !existsSync(packDir) || !statSync(packDir).isDirectory()) {
    return [`evidence pack directory does not exist: ${packDir || "(empty)"}`];
  }
  const contractPath = join(packDir, "contract.md");
  const signOffPath = join(packDir, "sign-off.md");
  const bundlePath = join(packDir, "rea-evidence-bundle.json");
  if (!existsSync(contractPath)) reasons.push(`missing contract.md in ${packDir}`);
  if (!existsSync(bundlePath)) reasons.push(`missing rea-evidence-bundle.json in ${packDir}`);
  const contract = read(contractPath);
  const signed = `${contract}\n${read(signOffPath)}`;
  if (contract) reasons.push(...signOffProblems(signed));

  let bundleIds = new Set<string>();
  if (existsSync(bundlePath)) {
    try {
      bundleIds = bundleEvidenceIds(JSON.parse(readFileSync(bundlePath, "utf8")) as unknown);
      if (bundleIds.size === 0) reasons.push("rea-evidence-bundle.json contains no ev_* evidence_id values");
    } catch (error) {
      reasons.push(`rea-evidence-bundle.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const cited = citedEvidenceIds(contract);
  if (contract && cited.length === 0) reasons.push("contract.md cites no ev_* evidence ids");
  for (const id of cited) {
    if (!bundleIds.has(id)) reasons.push(`contract.md cites ${id} but it is not in rea-evidence-bundle.json`);
  }
  for (const ref of citedScreenshotRefs(contract)) {
    if (!resolveExisting(packDir, ref)) reasons.push(`cited screenshot does not exist: ${ref}`);
  }
  if (contract) reasons.push(...consistencyProblems(packDir, contract, signed));
  if (contract && (captureStamps || existsSync(join(packDir, MANIFEST)))) reasons.push(...stampProblems(packDir, contract));
  return reasons;
}

export const MANIFEST = "capture-manifest.json";
// Pack bookkeeping: written by the pack's own tooling, not captured from the page, so it needs no stamp.
const UNSTAMPED = new Set(["unknowns.json", "rea-evidence-bundle.json", "capture-viewports.json", MANIFEST]);

// Every facts file the contract cites was written by the capture helper and not edited since: it is listed in
// capture-manifest.json with the sha256 of its current bytes. A missing or changed stamp means the file was typed or hand-edited.
export function stampProblems(packDir: string, contract: string): string[] {
  const cited = citedFactsFiles(contract).filter((file) => !UNSTAMPED.has(baseName(file)));
  if (!cited.length) return [];
  const manifestPath = join(packDir, MANIFEST);
  const stamps = new Map<string, string>();
  if (existsSync(manifestPath)) {
    const parsed = readJson(manifestPath);
    const list = Array.isArray(parsed) ? parsed : (parsed as { entries?: unknown } | undefined)?.entries;
    if (!Array.isArray(list)) return [`${MANIFEST} is not valid JSON or not a list of stamps; re-run the capture so the helper rewrites it`];
    // The last stamp for a file wins, the way the helper replaces an earlier one.
    for (const entry of list as { file?: unknown; sha256?: unknown }[]) {
      if (typeof entry?.file === "string" && typeof entry.sha256 === "string") stamps.set(baseName(entry.file), entry.sha256.toLowerCase());
    }
  }
  const reasons: string[] = [];
  for (const file of cited) {
    const path = resolveExisting(packDir, file) ?? resolveExisting(packDir, baseName(file));
    if (!path) continue; // a cited file that is not in the pack is already reported
    const stamp = stamps.get(baseName(file));
    if (!stamp) {
      reasons.push(`${file} has no stamp in ${MANIFEST}, so it was typed, not captured; write it from the capture script through the capture helper (write-facts.mjs)`);
      continue;
    }
    const actual = createHash("sha256").update(readFileSync(path)).digest("hex");
    if (actual !== stamp) reasons.push(`${file} no longer matches its stamp in ${MANIFEST} (edited after capture); re-run the capture instead of editing the file by hand`);
  }
  return reasons;
}

// What the story says its pack must show, checked the same way for every story instead of a hand-written pack spec per
// story. The spec's `## Pack must show` section lists one item per line:
//   - `front-render.html`                          the file exists in the pack
//   - `container-settings.json: _cssId, _cssClasses`  the file exists and each key holds a non-empty value somewhere in it
// No section: nothing to check.
export function packMustShow(specText: string): { file: string; keys: string[] }[] {
  const section = /^##\s+Pack must show\s*$([\s\S]*?)(?=^##\s|(?![\s\S]))/im.exec(specText.replace(/\r\n/g, "\n"))?.[1] ?? "";
  const items: { file: string; keys: string[] }[] = [];
  for (const line of section.split("\n")) {
    const match = /^\s*[-*]\s+`?([^`:\s]+)`?\s*(?::\s*(.+))?$/.exec(line);
    if (!match?.[1]) continue;
    const keys = (match[2] ?? "").split(",").map((key) => key.replace(/`/g, "").trim()).filter(Boolean);
    items.push({ file: match[1], keys });
  }
  return items;
}

const filled = (value: unknown) =>
  (typeof value === "string" && value.trim() !== "") ||
  typeof value === "number" ||
  typeof value === "boolean" ||
  (Array.isArray(value) && value.length > 0) ||
  (!!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0);

// Whether `key` holds a non-empty value anywhere in the JSON.
function holds(value: unknown, key: string): boolean {
  if (Array.isArray(value)) return value.some((item) => holds(item, key));
  if (!value || typeof value !== "object") return false;
  return Object.entries(value as Record<string, unknown>).some(([name, child]) => (name === key && filled(child)) || holds(child, key));
}

export function acceptanceProblems(packDir: string, specText: string): string[] {
  const reasons: string[] = [];
  for (const { file, keys } of packMustShow(specText)) {
    const path = resolveExisting(packDir, file);
    if (!path) {
      reasons.push(`the spec's Pack must show lists ${file}, but it is not in the pack`);
      continue;
    }
    if (!keys.length) continue;
    const parsed = readJson(path);
    if (parsed === undefined) {
      reasons.push(`the spec's Pack must show lists keys in ${file}, but it is not valid JSON`);
      continue;
    }
    // A key the reference never stores is answered by an unknown that names it, not by a made-up value.
    const unknowns = unknownTexts(packDir).join("\n");
    for (const key of keys) {
      if (!holds(parsed, key) && !unknowns.includes(key)) {
        reasons.push(`${file} has no non-empty ${key}, which the spec's Pack must show requires; capture it, or record an unknown in unknowns.json that names ${key}`);
      }
    }
  }
  return reasons;
}

// The pack agreeing with itself: what the Grok pack review kept sending back, caught here in seconds instead of a review round.
// - every sign-off check marked pass cites evidence (an `ev_` id) and no unknown still on the Open unknowns row;
// - every cited `unk_` id is a recorded unknown, and the "Open unknowns" count matches the ids on that row;
// - every cited facts file (`*.json`) exists in the pack;
// - every cited screenshot's real size matches `capture-viewports.json`, when the pack has one;
// - no unknown says a field was not written while a facts file in the pack stores a value for it.
export function consistencyProblems(packDir: string, contract: string, signed = contract): string[] {
  const reasons: string[] = [];
  const rows = signed.split(/\r?\n/);
  const openIds = new Set(rows.find((line) => /open unknowns/i.test(line) && /\|/.test(line))?.match(UNK_RE) ?? []);
  for (const check of ["A1", "B1", "C1", "D1"]) {
    const row = rows.find((line) => new RegExp(`\\b${check}\\b`).test(line) && /\|\s*pass\s*\|/i.test(line));
    if (row && !EV_RE_ONE.test(row)) reasons.push(`sign-off ${check} is marked pass but cites no ev_* evidence; cite it or mark it unknown with an unk_* id`);
    const stillOpen = [...new Set(row?.match(UNK_RE) ?? [])].filter((id) => openIds.has(id));
    if (stillOpen.length) {
      reasons.push(`sign-off ${check} is marked pass but cites ${stillOpen.join(", ")}, still listed as open; mark it unknown until that is captured, or close the unknown`);
    }
  }

  const recorded = recordedUnknownIds(packDir);
  const cited = [...new Set(signed.match(UNK_RE) ?? [])];
  if (recorded) {
    for (const id of cited) if (!recorded.has(id)) reasons.push(`contract cites ${id} but it is not in unknowns.json or the bundle`);
  }
  const openRow = rows.find((line) => /open unknowns/i.test(line) && /\|/.test(line));
  // The count is the first number in the row's cells after the label (`| Open unknowns | count 2 | … |` or `| 0 |`).
  const stated = openRow ? /open unknowns[^|]*\|\s*(?:count\s*)?(\d+)\b/i.exec(openRow)?.[1] : undefined;
  if (openRow && stated === undefined) reasons.push("the sign-off's Open unknowns row states no count; write how many (`count 0` when there are none)");
  if (openRow && stated !== undefined) {
    const listed = new Set(openRow.match(/unk_[0-9a-fA-F]{6,}/g) ?? []).size;
    if (Number(stated) !== listed) reasons.push(`sign-off says ${stated} open unknown(s) but lists ${listed} unk_* id(s) on that row`);
  }
  // The files the checks above read are required, so a pack can't pass a check by leaving its file out.
  if (!existsSync(join(packDir, "unknowns.json"))) reasons.push("missing unknowns.json in the pack (write `[]` when there are none)");
  if (citedScreenshotRefs(contract).some((ref) => /\.png$/i.test(ref)) && !existsSync(join(packDir, "capture-viewports.json"))) {
    reasons.push("the contract cites PNG screenshots but the pack has no capture-viewports.json listing each one's width and height");
  }

  for (const file of citedFactsFiles(contract)) {
    if (!resolveExisting(packDir, file) && !resolveExisting(packDir, baseName(file))) reasons.push(`contract cites ${file} but it is not in the pack`);
  }

  reasons.push(...screenshotSizeProblems(packDir, contract));
  reasons.push(...contradictionProblems(packDir));
  return reasons;
}

const EV_RE_ONE = /ev_[0-9a-fA-F]{16,}/;
const UNK_RE = /unk_[0-9a-fA-F]{16,}/g;

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

// The unknown ids the pack records (unknowns.json, plus any in the bundle), or null when it has neither to check against.
function recordedUnknownIds(packDir: string): Set<string> | null {
  const sources = ["unknowns.json", "rea-evidence-bundle.json"].map((name) => join(packDir, name)).filter((file) => existsSync(file));
  if (!sources.length) return null;
  const ids = new Set<string>();
  for (const file of sources) for (const id of readFileSync(file, "utf8").match(UNK_RE) ?? []) ids.add(id);
  return ids;
}

export function citedFactsFiles(text: string): string[] {
  const refs = new Set<string>();
  // A name starting with "-" is shorthand for a sibling (`run1.json` / `-run2.json`), not a file name.
  for (const match of text.matchAll(/`(\w[\w./-]*\.json)`/g)) {
    const ref = match[1];
    if (ref && !ref.includes("*") && !ref.includes("<") && !/^(package|tsconfig|theme)\.json$/.test(ref)) refs.add(ref);
  }
  return [...refs];
}

// A PNG's width and height from its header, or null when the file is not a PNG.
export function pngSize(file: string): { width: number; height: number } | null {
  try {
    const head = readFileSync(file).subarray(0, 24);
    if (head.length < 24 || head.readUInt32BE(0) !== 0x89504e47) return null;
    return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
  } catch {
    return null;
  }
}

// Every `{ file, width, height }` entry in capture-viewports.json, keyed by the file's base name.
function recordedSizes(viewports: unknown): Map<string, { width: number; height: number }> {
  const sizes = new Map<string, { width: number; height: number }>();
  const walk = (value: unknown) => {
    if (Array.isArray(value)) return value.forEach(walk);
    if (!value || typeof value !== "object") return;
    const entry = value as Record<string, unknown>;
    if (typeof entry.file === "string" && typeof entry.width === "number" && typeof entry.height === "number") {
      sizes.set(baseName(entry.file), { width: entry.width, height: entry.height });
    }
    for (const child of Object.values(entry)) walk(child);
  };
  walk(viewports);
  return sizes;
}

const baseName = (path: string) => path.replace(/\\/g, "/").split("/").pop() ?? path;

function screenshotSizeProblems(packDir: string, contract: string): string[] {
  const viewportsFile = join(packDir, "capture-viewports.json");
  if (!existsSync(viewportsFile)) return [];
  const sizes = recordedSizes(readJson(viewportsFile));
  const reasons: string[] = [];
  for (const ref of citedScreenshotRefs(contract)) {
    if (!/\.png$/i.test(ref)) continue;
    const path = resolveExisting(packDir, ref);
    const real = path ? pngSize(path) : null;
    if (!real) continue;
    const recorded = sizes.get(baseName(ref));
    if (!recorded) reasons.push(`screenshot ${baseName(ref)} (${real.width}x${real.height}) is not listed in capture-viewports.json`);
    else if (recorded.width !== real.width || recorded.height !== real.height) {
      reasons.push(`capture-viewports.json says ${baseName(ref)} is ${recorded.width}x${recorded.height} but the file is ${real.width}x${real.height}`);
    }
  }
  return reasons;
}

// The unknowns' text (question/summary fields) from unknowns.json.
function unknownTexts(packDir: string): string[] {
  const texts: string[] = [];
  const walk = (value: unknown) => {
    if (Array.isArray(value)) return value.forEach(walk);
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (typeof child === "string" && /^(question|summary|description|title|text)$/.test(key)) texts.push(child);
      else walk(child);
    }
  };
  walk(readJson(join(packDir, "unknowns.json")));
  return texts;
}

// Stored settings keys (`_cssId`, `_attributes`) with a non-empty value anywhere in the pack's facts files.
function storedKeys(packDir: string): Map<string, string> {
  const stored = new Map<string, string>();
  let names: string[] = [];
  try {
    names = readdirSync(packDir).filter((name) => name.endsWith(".json") && name !== "rea-evidence-bundle.json" && name !== "unknowns.json" && name !== MANIFEST);
  } catch {
    return stored;
  }
  for (const name of names) {
    const walk = (value: unknown) => {
      if (Array.isArray(value)) return value.forEach(walk);
      if (!value || typeof value !== "object") return;
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        const filled = (typeof child === "string" && child.trim() !== "") || (Array.isArray(child) && child.length > 0) || typeof child === "number";
        if (/^_[A-Za-z]\w*$/.test(key) && filled && !stored.has(key)) stored.set(key, name);
        walk(child);
      }
    };
    walk(readJson(join(packDir, name)));
  }
  return stored;
}

const NEGATED = /\b(not|never|no|missing|absent|without|didn't|did not|wasn't|was not)\b/i;

function contradictionProblems(packDir: string): string[] {
  const texts = unknownTexts(packDir);
  if (!texts.length) return [];
  const stored = storedKeys(packDir);
  const reasons: string[] = [];
  for (const text of texts) {
    if (!NEGATED.test(text)) continue;
    for (const key of new Set(text.match(/\b_[A-Za-z]\w*\b/g) ?? [])) {
      const file = stored.get(key);
      if (file) reasons.push(`an unknown says ${key} was not written, but ${file} stores a value for ${key}; make the unknown, the contract and the facts files describe the same save`);
    }
  }
  return reasons;
}

export const DEFAULT_REA_EVIDENCE_REL = join(".harness", "initiatives", "bricks-parity-rea-rework", "evidence");

export function locateReaEvidencePack(worktree: string, ticket: string, evidenceField = ""): string {
  if (evidenceField && existsSync(evidenceField)) return evidenceField;
  if (!ticket) return evidenceField;
  const named = join(worktree, DEFAULT_REA_EVIDENCE_REL, ticket);
  if (existsSync(named)) return named;
  return named;
}
