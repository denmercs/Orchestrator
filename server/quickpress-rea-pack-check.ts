import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

// proof.md is never read: it is the seat's log, and pasted checker output there once fed back into the check.
export type ReaPackCheckInput = {
  packDir: string;
  specText?: string;
  stateText?: string;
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

export function checkReaEvidencePack({ packDir, specText = "", stateText = "" }: ReaPackCheckInput): ReaPackCheckResult {
  const waiver = reaWaiver([
    { label: "spec.md", text: specText },
    { label: "state.md", text: stateText },
  ]);
  const reasons = waiver ? [waiverReason(waiver)] : [];
  reasons.push(...packProblems(packDir));
  return { ok: reasons.length === 0, reasons, ...(waiver ? { waiver } : {}) };
}

function waiverReason({ source, reason }: ReaWaiver): string {
  const why = reason ? `(reason: ${reason.slice(0, 200)})` : "with no rea_waiver_reason";
  return `REA waiver: ${source} declares rea_waiver: yes ${why}; the gate holds until Den decides`;
}

function packProblems(packDir: string): string[] {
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
  return reasons;
}

// The pack agreeing with itself: what the Grok pack review kept sending back, caught here in seconds instead of a review round.
// - every sign-off check marked pass cites evidence (an `ev_` id);
// - every cited `unk_` id is a recorded unknown, and the "Open unknowns" count matches the ids on that row;
// - every cited facts file (`*.json`) exists in the pack;
// - every cited screenshot's real size matches `capture-viewports.json`, when the pack has one;
// - no unknown says a field was not written while a facts file in the pack stores a value for it.
export function consistencyProblems(packDir: string, contract: string, signed = contract): string[] {
  const reasons: string[] = [];
  const rows = signed.split(/\r?\n/);
  for (const check of ["A1", "B1", "C1", "D1"]) {
    const row = rows.find((line) => new RegExp(`\\b${check}\\b`).test(line) && /\|\s*pass\s*\|/i.test(line));
    if (row && !EV_RE_ONE.test(row)) reasons.push(`sign-off ${check} is marked pass but cites no ev_* evidence; cite it or mark it unknown with an unk_* id`);
  }

  const recorded = recordedUnknownIds(packDir);
  const cited = [...new Set(signed.match(UNK_RE) ?? [])];
  if (recorded) {
    for (const id of cited) if (!recorded.has(id)) reasons.push(`contract cites ${id} but it is not in unknowns.json or the bundle`);
  }
  const openRow = rows.find((line) => /open unknowns/i.test(line) && /\|/.test(line));
  const stated = openRow ? /count\s*(\d+)/i.exec(openRow)?.[1] : undefined;
  if (openRow && stated !== undefined) {
    const listed = new Set(openRow.match(/unk_[0-9a-fA-F]{6,}/g) ?? []).size;
    if (Number(stated) !== listed) reasons.push(`sign-off says ${stated} open unknown(s) but lists ${listed} unk_* id(s) on that row`);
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
    names = readdirSync(packDir).filter((name) => name.endsWith(".json") && name !== "rea-evidence-bundle.json" && name !== "unknowns.json");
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
