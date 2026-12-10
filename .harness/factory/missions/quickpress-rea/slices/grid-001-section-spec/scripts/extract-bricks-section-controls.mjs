import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root =
	process.argv[2] ??
	process.env.QUICKPRESS_REPO ??
	process.env.QUICKPRESS_CHECKOUT ??
	".";
const bricks = join(root, ".wp-env-data/themes/bricks/includes/elements");
const files = ["base.php", "container.php", "section.php"];

const GROUP_TITLES = {
  _layout: "Layout",
  _typography: "Typography",
  _background: "Background",
  _border: "Border / Box Shadow",
  _gradient: "Gradient / Overlay",
  _shapes: "Shape dividers",
  _transform: "Transform",
  _css: "CSS",
  _attributes: "Attributes",
};

const BUCKET_FOR_GROUP = {
  _layout: "layout",
  _typography: "typography",
  _background: "background",
  _border: "border",
  _gradient: "gradient",
  _shapes: "shape",
  _transform: "transform",
  _css: "css",
  _attributes: "attributes",
};

function fieldFromBlock(block, name) {
  const escLabel = new RegExp(`'${name}'\\s*=>\\s*esc_html__\\(\\s*'([^']*)'`, "m");
  const plain = new RegExp(`'${name}'\\s*=>\\s*'([^']*)'`, "m");
  const m = block.match(escLabel) ?? block.match(plain);
  return m?.[1] ?? null;
}

function parseControlBlocks(text, sourceName) {
  const out = [];
  const re = /\$this->controls\['([^']+)'\]\s*=\s*\[/g;
  let m;
  while ((m = re.exec(text))) {
    const key = m[1];
    let i = m.index + m[0].length - 1;
    let depth = 0;
    const start = i;
    for (; i < text.length; i++) {
      const ch = text[i];
      if (ch === "[") depth++;
      else if (ch === "]") {
        depth--;
        if (depth === 0) {
          i++;
          break;
        }
      }
    }
    const block = text.slice(start, i);
    const tab = fieldFromBlock(block, "tab");
    const group = fieldFromBlock(block, "group");
    const label = fieldFromBlock(block, "label");
    const type = fieldFromBlock(block, "type");
    let bucket = group ? BUCKET_FOR_GROUP[group] : null;
    if (!bucket && tab === "content") bucket = "content";
    if (!bucket && /^(link|query|loop|info)/i.test(key)) bucket = "content";
    if (!bucket && /^_css/i.test(key)) bucket = "css";
    if (!bucket && (key === "tag" || key === "customTag")) bucket = "attributes";
    if (!bucket && /typography/i.test(key)) bucket = "typography";
    if (!bucket && /shape|divider/i.test(key)) bucket = "shape";
    if (!bucket && /masonry/i.test(key)) bucket = "layout";
    if (!bucket && /animation|motion|parallax/i.test(key)) bucket = "transform";
    if (!bucket) bucket = "layout";

    out.push({
      key,
      sources: [sourceName],
      tab,
      group,
      groupTitle: group ? (GROUP_TITLES[group] ?? group) : null,
      label,
      type,
      bucket,
    });
  }
  return out;
}

const keys = new Map();
for (const name of files) {
  const path = join(bricks, name);
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    console.error(`skip missing ${path}`);
    continue;
  }
  for (const entry of parseControlBlocks(text, name)) {
    if (!keys.has(entry.key)) keys.set(entry.key, entry);
    else {
      const prev = keys.get(entry.key);
      if (!prev.sources.includes(name)) prev.sources.push(name);
      for (const field of ["tab", "group", "groupTitle", "label", "type", "bucket"]) {
        if (!prev[field] && entry[field]) prev[field] = entry[field];
      }
    }
  }
}

const buckets = [
  "content",
  "layout",
  "typography",
  "background",
  "border",
  "gradient",
  "shape",
  "transform",
  "css",
  "attributes",
];
const byGroup = Object.fromEntries(buckets.map((id) => [id, []]));
const other = [];

for (const entry of keys.values()) {
  entry.sources.sort();
  if (buckets.includes(entry.bucket)) byGroup[entry.bucket].push(entry);
  else other.push(entry);
}

for (const id of buckets) {
  byGroup[id].sort((a, b) => a.key.localeCompare(b.key));
}
other.sort((a, b) => a.key.localeCompare(b.key));

const sliceDir = join(dirname(fileURLToPath(import.meta.url)), "..");
mkdirSync(join(sliceDir, "evidence", "E-002-section"), { recursive: true });
const out = join(sliceDir, "evidence", "E-002-section", "bricks-section-control-keys.json");
writeFileSync(
  out,
  JSON.stringify(
    {
      theme: "bricks-2.4.3",
      element: "section (base.php + container.php + section.php)",
      sectionTag: "section",
      total: keys.size,
      byGroup,
      other,
    },
    null,
    2,
  ),
);
console.log(`wrote ${out} (${keys.size} keys, ${other.length} ungrouped)`);