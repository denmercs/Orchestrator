# Section (E-002) — REA four-part contract

**Scope:** Bricks 2.4.3 **Section** (`section.php` → `Container` + `Element` base), GreenShift **13.2.5** section-like **Container** / semantic **section**, QuickPress `core/group` with `tagName: section`. **Reference only** — no Bricks/GS code copy.

**Sources:** Bricks theme PHP under `wiscodes-QuickPress/.wp-env-data/themes/bricks` (machine extract in `bricks-section-control-keys.json`); GreenShift 13.2.5 plugin (`greenshift-blocks/container`, `styleAttributes`, `gspb_render_style_attributes` in `includes/helper.php`); QuickPress `quickpress-builder/src` inspector modules in `inspector-code-map.md`.

**Den split (2026-12-10):** Static matrix + Bricks PHP extract + QuickPress **proven** desktop inspector witness ship in this pack. Bricks (`:9444`) and GreenShift (`:8888`) desktop captures, live breakpoint/front witnesses, HTML diff, and stamped `capture-manifest.json` → follow-up slice **`grid-001b-section-captures`**. No `capture-facts.json` (removed; prior file was unverified).

---

## (a) Observed behavior — controls, defaults, HTML/CSS output

| Surface | Section affordance | Primary style storage | Root HTML (section pilot) |
|---------|-------------------|------------------------|---------------------------|
| **Bricks** | Native **Section** element; auto-nests **container** child (`section.php` `get_nestable_children`) | Per-control settings keys (96 in matrix); CSS via Bricks control `css` metadata | `<section>` (`$tag = 'section'`) + inner container markup |
| **GreenShift 13.2.5** | **Container** block; editor chrome labels **Box Container**; section semantics via tag / align / full-width patterns | `styleAttributes` → inline CSS; container `background`, `shapeDivider`, `containerLink` attrs | `wp-block-greenshift-blocks-container` + `gspb_container` classes; section tag when configured on element/container |
| **QuickPress** | **Group** block; **section** via Advanced HTML tag | `style`, `layout`, `quickpressResponsive`; bindings in `groupStyle*.ts` | `<section class="wp-block-group …">` when tag set |

**Pilot task (from `spec.md`):** root section, 80% width, 1200px max-width, 40px padding, `#f3f4f6` background, inner heading — **numeric front/CSS witnesses pending** (`grid-001b`).

**Matrix:** All **96** Bricks control keys mapped in `section-spec.md` with Bricks label/group/type, GreenShift 13.2.5 column (**static map only** in split ship), and QuickPress panel bindings.

**Runtime inspector witnesses (desktop):**

| Screenshot | Status | Notes |
|------------|--------|-------|
| `qb-group-section-style-desktop.png` | **Proven** | Quick Builder post **2**; root **Group** + section tag; **Style → Content Layout** rail visible. |
| `greenshift-container-section-desktop.png` | **PENDING** | r3 file invalid (block validation error; no inspector). Not evidence. |
| `bricks-section-layout-desktop.png` | **PENDING** | r3 file invalid (`#brxe-undefined`, empty panel). Not evidence. |

---

## (b) Responsive / breakpoint behavior

| Topic | Bricks | GreenShift 13.2.5 | QuickPress |
|-------|--------|-------------------|------------|
| Breakpoint chrome | Style tab device icons (desktop/tablet/mobile) | GS responsive style tabs on `styleAttributes` | `quickpressResponsive` markers + Style tab (PAR-006 on main for full parity) |
| Per-control overrides | Most layout/spacing/typography controls support breakpoint-specific values | GS per-breakpoint keys in `styleAttributes` | Group sizing/spacing responsive partial (PAR-003/006) |
| Front `@media` | Emitted Bricks element CSS per breakpoint | `gspb_render_style_attributes` with breakpoint slices | Theme + block CSS from `style` / layout |

**Status:** Breakpoint **edit/reload/front** comparison for pilot numerics — *pending* (`grid-001b`).

---

## (c) Editor UX

| Topic | Bricks | GreenShift 13.2.5 | QuickPress |
|-------|--------|-------------------|------------|
| Structure label | “Section” | “**Box Container**” in block inspector (+ tag path for section) | “Group” (section only with tag discipline) |
| Inspector chrome | Left **Content \| Style**; Style groups Layout, Typography, Background, … | GS sidebar **Page \| Block** panels | Docked inspector **Content / Style / Advanced**; Style sections in `inspectorBody.tsx` |
| Target left rail | Bricks quick-access groups | GS panel tabs | **Planned:** `ui-left-rail-mockup.html` — Structure panel separate; icon rail opens drawer |

**QuickPress module map:** corrected filenames (`GroupElementLayoutPanel.tsx`, `groupStyleSpacing.ts`, wired `GroupPositionPanel`, `GroupTypographyPanel`, `GroupBorderPanel`, `StyleShadowPanel`, `blockCustomCss.ts`, `blockAdvanced.ts`).

---

## (d) Gaps / unknowns

| ID | Gap | Severity | Notes |
|----|-----|----------|-------|
| G1 | No QuickPress catalog entry **named Section** | UX | Group + section tag vs Bricks/GS mental model |
| G2 | Sizing/spacing front parity vs Bricks section defaults | PAR-003 | Re-score after PAR-003 on :8888 |
| G3 | GS align/full-width HTML differs from Bricks section + QP constrained group | Output | Side-by-side HTML diff on pilot — *pending* (`grid-001b`) |
| G4 | Bricks background video / gradient stack vs QP group panel depth | Control | Import maps some; editor parity open |
| G5 | Motion / shape dividers / masonry | Control | Bricks-native; GS partial; QP deferred (PAR-022, ANIM) |
| G6 | Runtime screenshots + REA `ev_*` bundle | Evidence | **PENDING** — QB desktop proven; Bricks/GS PNGs + manifest + correlate bundle → `grid-001b` |

**Open unknowns count:** 6 gap items above; G6 partial (QB only). No fabricated `ev_*` IDs.

---

## Phase 1c sign-off (placeholder)

| Role | Name | Date | Result |
|------|------|------|--------|
| Product | Den Mercs | | Awaiting **completed** spec after `grid-001b` (grid **build** slices gated) |

Reviewer: factory review r3 failed → Den **split** ship static + QB witness, 2026-12-10.