import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const sliceDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const data = JSON.parse(
  readFileSync(join(sliceDir, "evidence/E-002-section/bricks-section-control-keys.json"), "utf8"),
);

const INSPECTOR_CODE_MAP = `## Inspector code map (QuickPress → future groups)

| Future Style group | Current QuickPress modules |
|--------------------|----------------------------|
| **Layout** | \`GroupElementLayoutPanel.tsx\`, \`GroupSpacingPanel.tsx\`, \`StyleSizingPanel.tsx\`, \`GroupPositionPanel.tsx\`, \`groupLayout.ts\`, \`groupStyleSpacing.ts\`, \`styleSizing.ts\`, \`groupStylePosition.ts\`, \`withGroupDesignInspector.tsx\`, \`inspectorBody.tsx\` |
| **Typography** | \`GroupTypographyPanel.tsx\`, \`StyleTypographyPanel.tsx\`, \`styleTypography.ts\`, \`StyleColorPanel.tsx\` |
| **Background** | \`GroupBackgroundPanel.tsx\`, \`groupStyleBackground.ts\` |
| **Border** | \`GroupBorderPanel.tsx\`, \`StyleBorderPanel.tsx\`, \`groupStyleBorder.ts\`, \`StyleShadowPanel.tsx\`, \`styleShadow.ts\` |
| **Gradient** | Partial in \`GroupBackgroundPanel\` / deferred |
| **Shape dividers** | None (PAR-022 deferred) |
| **Transform** | Effects partial — ANIM/PAR-016 |
| **CSS** | \`blockCustomCss.ts\`, Code panel custom CSS |
| **Attributes** | \`AdvancedBlockAttributesPanel.tsx\`, \`blockAdvanced.ts\` — HTML tag, anchor, class |
| **Content** | \`ContentSection\` in \`inspectorBody.tsx\`, \`GroupElementLayoutPanel.tsx\` (layout type), block content panels |
`;

const LEFT_RAIL = `## Left rail UI (Den 2026-12-10 addendum; Structure correction)

**Everything on the left.** **Structure** stays its **own separate panel** on the left, **as today** — not on the icon rail, not in the drawer, **no split view**.

Slim always-visible **icon rail** (tooltips + accessible labels + keyboard-focus tooltips): **Elements** (add grid by section); **when an element is selected**, **Content**, Layout, Typography, Background, Border, Gradient, Shape dividers, Transform, CSS, Attributes — each opens the **drawer** beside the rail; **canvas** keeps the rest.

| Artifact | Path |
|----------|------|
| Wireframe mockup | \`ui-left-rail-mockup.html\` |
| Shell mapping (today → target) | \`ui-shell-mapping.md\` |

QuickPress-owned wireframe only — no Bricks assets.

**Mockup note:** rail buttons use native \`title\` tooltips only — those do not show on keyboard \`:focus-visible\`; Phase 2 should not copy \`title\`-only — use visible focus labels or CSS tooltips.
`;

const qpExplicit = {
  _width: "StyleSizingPanel / styleSizing.ts — width (PAR-003+)",
  _widthMax: "StyleSizingPanel — max width (PAR-003+)",
  _widthMin: "StyleSizingPanel — min width (PAR-003+)",
  _height: "StyleSizingPanel — height (PAR-003+)",
  _heightMin: "StyleSizingPanel — min height (PAR-003+)",
  _heightMax: "StyleSizingPanel — max height (PAR-003+)",
  _padding: "GroupSpacingPanel / groupStyleSpacing.ts",
  _margin: "GroupSpacingPanel / groupStyleSpacing.ts",
  _innerContainerPadding: "GroupSpacingPanel — inner container (import path)",
  _innerContainerMargin: "GroupSpacingPanel — inner container (import path)",
  _position: "GroupPositionPanel / groupStylePosition.ts",
  _top: "GroupPositionPanel — offset top",
  _right: "GroupPositionPanel — offset right",
  _bottom: "GroupPositionPanel — offset bottom",
  _left: "GroupPositionPanel — offset left",
  _zIndex: "GroupPositionPanel — z-index",
  _typography: "GroupTypographyPanel + StyleTypographyPanel / styleTypography.ts",
  _background: "GroupBackgroundPanel / groupStyleBackground.ts (partial)",
  _border: "GroupBorderPanel + StyleBorderPanel / groupStyleBorder.ts",
  _boxShadow: "StyleShadowPanel / styleShadow.ts",
  link: "Advanced link — partial (PAR-007)",
  _cssCustom: "blockCustomCss.ts — scoped custom CSS",
  _cssClasses: "AdvancedBlockAttributesPanel / blockAdvanced.ts — className",
  _cssId: "AdvancedBlockAttributesPanel — HTML anchor/id",
  _attributes: "AdvancedBlockAttributesPanel — custom attributes",
  tag: "AdvancedBlockAttributesPanel — HTML tag (section)",
  customTag: "AdvancedBlockAttributesPanel — custom tag",
  _display: "GroupElementLayoutPanel / groupLayout.ts — display",
  _flexDirection: "GroupElementLayoutPanel — flex direction",
  _flexWrap: "GroupElementLayoutPanel — flex wrap",
  _justifyContent: "GroupElementLayoutPanel — justify",
  _alignItems: "GroupElementLayoutPanel — align items",
  _alignSelf: "GroupElementLayoutPanel — align self",
  _gap: "GroupSpacingPanel — block gap",
  _aspectRatio: "StyleSizingPanel — aspect ratio (when exposed)",
  _opacity: "StyleColorPanel / style (partial)",
  _overflow: "GroupElementLayoutPanel — overflow",
  _transform: "Deferred — ANIM/PAR-016 (no dedicated panel)",
  _shapeDividers: "None (PAR-022 deferred)",
};

function quickpressForKey(key) {
  if (qpExplicit[key]) return qpExplicit[key];
  if (/^info|linkInfo|loop|query/i.test(key)) return "`inspectorBody.tsx` — informational / query (section uses group shell)";
  if (/separator/i.test(key)) return "Bricks separator only (no QP control)";
  if (/masonry|gridItem/i.test(key)) return "Bricks layout-only — QP uses core columns/grid patterns";
  if (/motion|animation|parallax/i.test(key)) return "No dedicated QP panel (motion deferred)";
  if (/gradient|overlay/i.test(key)) return "GroupBackgroundPanel — gradient overlay partial";
  if (/filter|blend|isolation|perspective|cursor|pointer|visibility|direction|order/i.test(key))
    return "Advanced / style partial — no section-dedicated panel";
  if (/^_css/i.test(key)) return "blockCustomCss.ts or AdvancedBlockAttributesPanel";
  return "Group panels via `inspectorBody.tsx` Style tab (group + section tag)";
}

const splitShip = process.env.GRID001_SPLIT_SHIP === "1";
const reaLive = !splitShip && process.env.SCREENSHOTS_CAPTURED === "1";
const gsReaSuffix = reaLive
  ? "live REA :8888 build r3 (`greenshift-container-section-desktop.png`)"
  : "static plugin map; REA screenshot on :8888 when env up";

/** Runtime witnesses from Path A capture (2026-12-10 r3). */
const gsLiveNotes = reaLive
  ? {
      tag: "Live — Block inspector titles block **Box Container** (`greenshift-blocks/container`); section semantics via tag attrs (expand Style/Attributes for full tag witness)",
      _padding:
        "Live — Block tab open on GS container; spacing keys live under GS Style panels (screenshot shows Block chrome only)",
      _margin:
        "Live — same as `_padding`; GS sidebar Page/Block tabs observed on :8888",
      _width:
        "Live — GS width/align live under container `styleAttributes` panels (not expanded in r3 crop)",
      _display:
        "Live — Layout controls map to GS `styleAttributes`; Bricks Layout accordion visible on :9444 for parity compare",
      _flexDirection: "Live — see `_display`",
      _justifyContent: "Live — see `_display`",
      _alignItems: "Live — see `_display`",
      _gap: "Live — see `_display`",
    }
  : {};

function greenshiftForKey(key, entry) {
  const gs = {
    tag: "Container or Element block: `tag` / semantic **section** (`greenshift-blocks/container` or element attrs)",
    customTag: "Element `tag` attr — custom HTML tag",
    link: "Container `containerLink` attr (init.php container enqueue path)",
    _margin: "Style panel → spacing → `marginTop`…`marginRight` in `styleAttributes` → `gspb_render_style_attributes`",
    _padding: "`paddingTop`…`paddingLeft` in `styleAttributes`",
    _width: "`width` in `styleAttributes`; align / content width via container attrs",
    _widthMin: "`minWidth` in `styleAttributes`",
    _widthMax: "`maxWidth` in `styleAttributes`",
    _height: "`height` / `minHeight` / `maxHeight` in `styleAttributes`",
    _display: "`display` in `styleAttributes`",
    _flexDirection: "`flexDirection`",
    _flexWrap: "`flexWrap`",
    _justifyContent: "`justifyContent`",
    _alignItems: "`alignItems`",
    _alignSelf: "`alignSelf`",
    _gap: "`columnGap` + `rowGap`",
    _position: "`position`",
    _top: "`top`",
    _right: "`right`",
    _bottom: "`bottom`",
    _left: "`left`",
    _zIndex: "`zIndex`",
    _overflow: "`overflow`",
    _typography: "Typography tab → fontSize, lineHeight, fontWeight, etc. in `styleAttributes`",
    _background: "Background object on container + `backgroundColor` / image in `styleAttributes`",
    _gradient: "Background gradient fields on container `background` attr",
    _border: "Border width/style/color + radius keys in `styleAttributes`",
    _boxShadow: "`boxShadow` in `styleAttributes`",
    _transform: "Transform keys in `styleAttributes` (GS editor Transform section)",
    _cssCustom: "`inlineCssStyles` / custom CSS on block",
    _cssClasses: "Block `className` + dynamic classes",
    _cssId: "Root `id` on container (`gspb_container-id-*`)",
    _cssFilters: "`filter` in `styleAttributes`",
    _cssTransition: "`transition` in `styleAttributes`",
    _shapeDividers: "Container `shapeDivider` top/bottom shapes (init.php)",
    _opacity: "`opacity` in `styleAttributes`",
    _attributes: "Custom attributes on element/container attrs",
    _aspectRatio: "`aspectRatio` in `styleAttributes`",
  };
  if (gs[key]) {
    const live = gsLiveNotes[key] ? ` ${gsLiveNotes[key]}.` : "";
    return `GS 13.2.5 — ${gs[key]} (${gsReaSuffix}).${live}`;
  }
  if (/masonry/i.test(key)) return "GS 13.2.5 — masonry variation on container (`isVariation` marquee/masonry paths); no Bricks 1:1";
  if (/loop|query|infoNoAccess/i.test(key)) return "GS 13.2.5 — N/A (Bricks query loop controls)";
  if (/separator|Info/i.test(key)) return "GS 13.2.5 — N/A (Bricks UI chrome)";
  if (/motion|animation|parallax/i.test(key))
    return "GS 13.2.5 — Motion/animation addon panels (AOS, parallax attrs); verify on :8888 REA";
  return `GS 13.2.5 — ${entry?.groupTitle ?? "Style"} panel \`styleAttributes\` keys (see GreenLight convert.js style key list); REA verify on :8888`;
}

function bricksSummary(entry) {
  const parts = [];
  if (entry.groupTitle) parts.push(entry.groupTitle);
  if (entry.label) parts.push(`**${entry.label}**`);
  if (entry.type) parts.push(`type \`${entry.type}\``);
  if (entry.tab) parts.push(`tab \`${entry.tab}\``);
  return parts.length ? parts.join(" · ") : entry.key;
}

const decision = (key) => {
  if (/shape|divider/i.test(key) && key === "_shapeDividers") return "skip";
  if (qpExplicit[key]) return "improve";
  if (/loop|query/i.test(key)) return "skip";
  if (/^info/i.test(key)) return "match";
  if (/gridItem/i.test(key)) return "match";
  if (/separator/i.test(key)) return "match";
  return "improve";
};

const canvasNote = (key) => {
  if (["_width", "_widthMax", "_widthMin", "_padding", "_margin", "_height"].includes(key))
    return "ADR 0010 — verify edit/reload/front @ 3 breakpoints (PAR-003 sizing)";
  if (/_background|gradient/i.test(key))
    return "ADR 0010 — background often drifts on reload; contract in Background group";
  return "ADR 0010 — inherit group contract when control ships";
};

const groups = [
  ["content", "Content"],
  ["layout", "Layout"],
  ["typography", "Typography"],
  ["background", "Background"],
  ["border", "Border"],
  ["gradient", "Gradient / overlay"],
  ["shape", "Shape dividers"],
  ["transform", "Transform"],
  ["css", "CSS"],
  ["attributes", "Attributes"],
];

let allRows = [];
for (const [id] of groups) {
  for (const entry of data.byGroup[id] ?? []) allRows.push(entry);
}
if (data.other?.length) allRows.push(...data.other);

const gsIntro = splitShip
  ? "13.2.5 `greenshift-blocks/container` — **static plugin map only** (live inspector capture **PENDING** → `grid-001b-section-captures`). Editor label **Box Container**."
  : reaLive
    ? "13.2.5 `greenshift-blocks/container` — static map + **live Block inspector REA on :8888** (build r3; plugin activated from `.wp-env-import` for scout only). Editor label **Box Container**."
    : "13.2.5 `greenshift-blocks/container` — static plugin map; live REA screenshot on :8888 when env up. Editor label **Box Container**.";

let md = `# Section (E-002) — Phase 1 control spec

**Status:** ${splitShip ? "Den **split** (2026-12-10) — static matrix + proven QuickPress desktop capture shipped; Bricks/GreenShift runtime **PENDING** in `grid-001b-section-captures`." : "Ready for Den review (2026-12-10)."} **No product code.**  
**Bricks:** Section element (section.php extends Container + Element base) — **${data.total}** control keys extracted from theme 2.4.3 PHP.  
**GreenShift:** ${gsIntro}  
**QuickPress:** core/group with tagName section — inspector via \`inspectorBody.tsx\` Style tab panels.

## Sign-off

| Role | Name | Date | Notes |
|------|------|------|-------|
| Product | Den Mercs | | Phase 1 gate before any grid build slice |

${LEFT_RAIL}
${INSPECTOR_CODE_MAP}
## Per-control matrix

Columns: **Bricks** default/behavior (from theme PHP labels), **GreenShift** (13.2.5 static + REA), **QuickPress today**, **Canvas (ADR 0010)**, **Decision** (\`match\` / \`improve\` / \`skip\`).

`;

for (const [id, title] of groups) {
  const rows = data.byGroup[id] ?? [];
  md += `### ${title}\n\n`;
  if (!rows.length) {
    md += "_No keys in this group._\n\n";
    continue;
  }
  md += `| Control | Bricks (behavior / default) | GreenShift | QuickPress today | Canvas parity | Decision |\n|---------|------------------------------|------------|------------------|---------------|----------|\n`;
  for (const entry of rows.sort((a, b) => a.key.localeCompare(b.key))) {
    const { key } = entry;
    md += `| \`${key}\` | ${bricksSummary(entry)} | ${greenshiftForKey(key, entry)} | ${quickpressForKey(key)} | ${canvasNote(key)} | **${decision(key)}** |\n`;
  }
  md += "\n";
}

if (data.other?.length) {
  md += `### Ungrouped Bricks keys (${data.other.length})\n\n`;
  for (const entry of data.other) {
    md += `- \`${entry.key}\` → **${decision(entry.key)}** — ${canvasNote(entry.key)}\n`;
  }
  md += "\n";
}

const screenshotRows = splitShip
  ? [
      ["bricks-section-layout-desktop.png", "Bricks Section — Style → Layout — **PENDING** (invalid r3 file retained; not proven)"],
      ["greenshift-container-section-desktop.png", "GreenShift container inspector — **PENDING** (invalid r3 file retained; not proven)"],
      ["qb-group-section-style-desktop.png", "QuickPress group + section tag — **proven** (desktop inspector)"],
    ]
  : [
      [
        "bricks-section-layout-desktop.png",
        `Bricks Section — Layout group — ${process.env.SCREENSHOTS_CAPTURED === "1" ? "captured" : "*pending — factory :9444 / :8888 unreachable at build time (see proof.md)*"}`,
      ],
      [
        "greenshift-container-section-desktop.png",
        `GreenShift container (section) — ${process.env.SCREENSHOTS_CAPTURED === "1" ? "captured" : "*pending*"}`,
      ],
      [
        "qb-group-section-style-desktop.png",
        `QuickPress group + section tag — ${process.env.SCREENSHOTS_CAPTURED === "1" ? "captured" : "*pending*"}`,
      ],
    ];

md += `## Screenshots

| File | Surface |
|------|---------|
${screenshotRows.map(([f, s]) => `| \`screenshots/${f}\` | ${s} |`).join("\n")}

REA four-part contract: \`contract.md\`.

## Evidence index

- \`bricks-section-control-keys.json\` — machine extract from Bricks PHP (labels, groups, tabs)
- \`contract.md\` — REA four-part contract (a–d)
- \`inspector-code-map.md\` — QuickPress module map
- \`ui-left-rail-mockup.html\` — left rail wireframe
- \`ui-shell-mapping.md\` — shell mapping today → target
- \`screenshots/\` — Bricks / GreenShift / QuickPress inspector captures
`;

writeFileSync(join(sliceDir, "evidence/E-002-section/section-spec.md"), md);

const inspectorMd = `# Section (E-002) — inspector code map

${INSPECTOR_CODE_MAP}
## Evidence

See \`section-spec.md\` and \`contract.md\`.
`;
writeFileSync(join(sliceDir, "evidence/E-002-section/inspector-code-map.md"), inspectorMd);

console.log(`wrote section-spec.md (${allRows.length} matrix rows, ${data.other?.length ?? 0} ungrouped)`);