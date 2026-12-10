# Section (E-002) — Phase 1 control spec

**Status:** Den **split** (2026-12-10) — static matrix + proven QuickPress desktop capture shipped; Bricks/GreenShift runtime **PENDING** in `grid-001b-section-captures`. **No product code.**  
**Bricks:** Section element (section.php extends Container + Element base) — **96** control keys extracted from theme 2.4.3 PHP.  
**GreenShift:** 13.2.5 `greenshift-blocks/container` — **static plugin map only** (live inspector capture **PENDING** → `grid-001b-section-captures`). Editor label **Box Container**.  
**QuickPress:** core/group with tagName section — inspector via `inspectorBody.tsx` Style tab panels.

## Sign-off

| Role | Name | Date | Notes |
|------|------|------|-------|
| Product | Den Mercs | | Phase 1 gate before any grid build slice |

## Left rail UI (Den 2026-12-10 addendum; Structure correction)

**Everything on the left.** **Structure** stays its **own separate panel** on the left, **as today** — not on the icon rail, not in the drawer, **no split view**.

Slim always-visible **icon rail** (tooltips + accessible labels + keyboard-focus tooltips): **Elements** (add grid by section); **when an element is selected**, **Content**, Layout, Typography, Background, Border, Gradient, Shape dividers, Transform, CSS, Attributes — each opens the **drawer** beside the rail; **canvas** keeps the rest.

| Artifact | Path |
|----------|------|
| Wireframe mockup | `ui-left-rail-mockup.html` |
| Shell mapping (today → target) | `ui-shell-mapping.md` |

QuickPress-owned wireframe only — no Bricks assets.

**Mockup note:** rail buttons use native `title` tooltips only — those do not show on keyboard `:focus-visible`; Phase 2 should not copy `title`-only — use visible focus labels or CSS tooltips.

## Inspector code map (QuickPress → future groups)

| Future Style group | Current QuickPress modules |
|--------------------|----------------------------|
| **Layout** | `GroupElementLayoutPanel.tsx`, `GroupSpacingPanel.tsx`, `StyleSizingPanel.tsx`, `GroupPositionPanel.tsx`, `groupLayout.ts`, `groupStyleSpacing.ts`, `styleSizing.ts`, `groupStylePosition.ts`, `withGroupDesignInspector.tsx`, `inspectorBody.tsx` |
| **Typography** | `GroupTypographyPanel.tsx`, `StyleTypographyPanel.tsx`, `styleTypography.ts`, `StyleColorPanel.tsx` |
| **Background** | `GroupBackgroundPanel.tsx`, `groupStyleBackground.ts` |
| **Border** | `GroupBorderPanel.tsx`, `StyleBorderPanel.tsx`, `groupStyleBorder.ts`, `StyleShadowPanel.tsx`, `styleShadow.ts` |
| **Gradient** | Partial in `GroupBackgroundPanel` / deferred |
| **Shape dividers** | None (PAR-022 deferred) |
| **Transform** | Effects partial — ANIM/PAR-016 |
| **CSS** | `blockCustomCss.ts`, Code panel custom CSS |
| **Attributes** | `AdvancedBlockAttributesPanel.tsx`, `blockAdvanced.ts` — HTML tag, anchor, class |
| **Content** | `ContentSection` in `inspectorBody.tsx`, `GroupElementLayoutPanel.tsx` (layout type), block content panels |

## Per-control matrix

Columns: **Bricks** default/behavior (from theme PHP labels), **GreenShift** (13.2.5 static + REA), **QuickPress today**, **Canvas (ADR 0010)**, **Decision** (`match` / `improve` / `skip`).

### Content

| Control | Bricks (behavior / default) | GreenShift | QuickPress today | Canvas parity | Decision |
|---------|------------------------------|------------|------------------|---------------|----------|
| `_content` | **Content** · type `text` · tab `content` | GS 13.2.5 — Style panel `styleAttributes` keys (see GreenLight convert.js style key list); REA verify on :8888 | Group panels via `inspectorBody.tsx` Style tab (group + section tag) | ADR 0010 — inherit group contract when control ships | **improve** |
| `infoNoAccess` | type `info` | GS 13.2.5 — N/A (Bricks query loop controls) | `inspectorBody.tsx` — informational / query (section uses group shell) | ADR 0010 — inherit group contract when control ships | **match** |
| `link` | **Link** · type `link` | GS 13.2.5 — Container `containerLink` attr (init.php container enqueue path) (static plugin map; REA screenshot on :8888 when env up). | Advanced link — partial (PAR-007) | ADR 0010 — inherit group contract when control ships | **improve** |
| `linkInfo` | type `info` | GS 13.2.5 — N/A (Bricks UI chrome) | `inspectorBody.tsx` — informational / query (section uses group shell) | ADR 0010 — inherit group contract when control ships | **improve** |
| `loopSeparator` | type `separator` | GS 13.2.5 — N/A (Bricks query loop controls) | `inspectorBody.tsx` — informational / query (section uses group shell) | ADR 0010 — inherit group contract when control ships | **skip** |

### Layout

| Control | Bricks (behavior / default) | GreenShift | QuickPress today | Canvas parity | Decision |
|---------|------------------------------|------------|------------------|---------------|----------|
| `_alignItems` | Layout · **Align cross axis** · type `align-items` · tab `style` | GS 13.2.5 — `alignItems` (static plugin map; REA screenshot on :8888 when env up). | GroupElementLayoutPanel — align items | ADR 0010 — inherit group contract when control ships | **improve** |
| `_alignSelf` | Layout · **Align self** · type `align-items` · tab `style` | GS 13.2.5 — `alignSelf` (static plugin map; REA screenshot on :8888 when env up). | GroupElementLayoutPanel — align self | ADR 0010 — inherit group contract when control ships | **improve** |
| `_animation` | Layout · **Entry animation** · type `select` · tab `style` | GS 13.2.5 — Motion/animation addon panels (AOS, parallax attrs); verify on :8888 REA | No dedicated QP panel (motion deferred) | ADR 0010 — inherit group contract when control ships | **improve** |
| `_animationDelay` | Layout · **Animation delay** · type `text` · tab `style` | GS 13.2.5 — Motion/animation addon panels (AOS, parallax attrs); verify on :8888 REA | No dedicated QP panel (motion deferred) | ADR 0010 — inherit group contract when control ships | **improve** |
| `_animationDuration` | Layout · **Animation duration** · type `select` · tab `style` | GS 13.2.5 — Motion/animation addon panels (AOS, parallax attrs); verify on :8888 REA | No dedicated QP panel (motion deferred) | ADR 0010 — inherit group contract when control ships | **improve** |
| `_animationDurationCustom` | Layout · **Animation duration** · type `text` · tab `style` | GS 13.2.5 — Motion/animation addon panels (AOS, parallax attrs); verify on :8888 REA | No dedicated QP panel (motion deferred) | ADR 0010 — inherit group contract when control ships | **improve** |
| `_animationInfo` | Layout · type `info` · tab `style` | GS 13.2.5 — N/A (Bricks UI chrome) | No dedicated QP panel (motion deferred) | ADR 0010 — inherit group contract when control ships | **improve** |
| `_animationSeparator` | Layout · **Animation** · type `separator` · tab `style` | GS 13.2.5 — N/A (Bricks UI chrome) | Bricks separator only (no QP control) | ADR 0010 — inherit group contract when control ships | **match** |
| `_aspectRatio` | Layout · **Aspect ratio** · type `text` · tab `style` | GS 13.2.5 — `aspectRatio` in `styleAttributes` (static plugin map; REA screenshot on :8888 when env up). | StyleSizingPanel — aspect ratio (when exposed) | ADR 0010 — inherit group contract when control ships | **improve** |
| `_bottom` | Layout · **Bottom** · type `number` · tab `style` | GS 13.2.5 — `bottom` (static plugin map; REA screenshot on :8888 when env up). | GroupPositionPanel — offset bottom | ADR 0010 — inherit group contract when control ships | **improve** |
| `_cursor` | Layout · **Cursor** · type `select` · tab `style` | GS 13.2.5 — Layout panel `styleAttributes` keys (see GreenLight convert.js style key list); REA verify on :8888 | Advanced / style partial — no section-dedicated panel | ADR 0010 — inherit group contract when control ships | **improve** |
| `_direction` | **Direction** · type `direction` | GS 13.2.5 — Style panel `styleAttributes` keys (see GreenLight convert.js style key list); REA verify on :8888 | Advanced / style partial — no section-dedicated panel | ADR 0010 — inherit group contract when control ships | **improve** |
| `_display` | Layout · **Display** · type `select` · tab `style` | GS 13.2.5 — `display` in `styleAttributes` (static plugin map; REA screenshot on :8888 when env up). | GroupElementLayoutPanel / groupLayout.ts — display | ADR 0010 — inherit group contract when control ships | **improve** |
| `_flexBasis` | Layout · **Flex basis** · type `text` · tab `style` | GS 13.2.5 — Layout panel `styleAttributes` keys (see GreenLight convert.js style key list); REA verify on :8888 | Group panels via `inspectorBody.tsx` Style tab (group + section tag) | ADR 0010 — inherit group contract when control ships | **improve** |
| `_flexDirection` | Layout · **Direction** · type `direction` · tab `style` | GS 13.2.5 — `flexDirection` (static plugin map; REA screenshot on :8888 when env up). | GroupElementLayoutPanel — flex direction | ADR 0010 — inherit group contract when control ships | **improve** |
| `_flexGrow` | Layout · **Flex grow** · type `number` · tab `style` | GS 13.2.5 — Layout panel `styleAttributes` keys (see GreenLight convert.js style key list); REA verify on :8888 | Group panels via `inspectorBody.tsx` Style tab (group + section tag) | ADR 0010 — inherit group contract when control ships | **improve** |
| `_flexSeparator` | Layout · **Flex** · type `separator` · tab `style` | GS 13.2.5 — N/A (Bricks UI chrome) | Bricks separator only (no QP control) | ADR 0010 — inherit group contract when control ships | **match** |
| `_flexShrink` | Layout · **Flex shrink** · type `number` · tab `style` | GS 13.2.5 — Layout panel `styleAttributes` keys (see GreenLight convert.js style key list); REA verify on :8888 | Group panels via `inspectorBody.tsx` Style tab (group + section tag) | ADR 0010 — inherit group contract when control ships | **improve** |
| `_flexWrap` | **Flex wrap** · type `select` | GS 13.2.5 — `flexWrap` (static plugin map; REA screenshot on :8888 when env up). | GroupElementLayoutPanel — flex wrap | ADR 0010 — inherit group contract when control ships | **improve** |
| `_gap` | Layout · **Gap** · type `number` · tab `style` | GS 13.2.5 — `columnGap` + `rowGap` (static plugin map; REA screenshot on :8888 when env up). | GroupSpacingPanel — block gap | ADR 0010 — inherit group contract when control ships | **improve** |
| `_gridItemColumnSpan` | **Grid column** · type `text` | GS 13.2.5 — Style panel `styleAttributes` keys (see GreenLight convert.js style key list); REA verify on :8888 | Bricks layout-only — QP uses core columns/grid patterns | ADR 0010 — inherit group contract when control ships | **match** |
| `_gridItemJustifySelf` | Layout · **Justify self** · type `align-items` · tab `style` | GS 13.2.5 — Layout panel `styleAttributes` keys (see GreenLight convert.js style key list); REA verify on :8888 | Bricks layout-only — QP uses core columns/grid patterns | ADR 0010 — inherit group contract when control ships | **match** |
| `_gridItemRowSpan` | **Grid row** · type `text` | GS 13.2.5 — Style panel `styleAttributes` keys (see GreenLight convert.js style key list); REA verify on :8888 | Bricks layout-only — QP uses core columns/grid patterns | ADR 0010 — inherit group contract when control ships | **match** |
| `_gridItemSeparator` | Layout · **Grid item** · type `separator` · tab `style` | GS 13.2.5 — N/A (Bricks UI chrome) | Bricks separator only (no QP control) | ADR 0010 — inherit group contract when control ships | **match** |
| `_gridItemSeparatorAfter` | type `separator` | GS 13.2.5 — N/A (Bricks UI chrome) | Bricks separator only (no QP control) | ADR 0010 — inherit group contract when control ships | **match** |
| `_height` | Layout · **Height** · type `number` · tab `style` | GS 13.2.5 — `height` / `minHeight` / `maxHeight` in `styleAttributes` (static plugin map; REA screenshot on :8888 when env up). | StyleSizingPanel — height (PAR-003+) | ADR 0010 — verify edit/reload/front @ 3 breakpoints (PAR-003 sizing) | **improve** |
| `_heightMax` | Layout · **Max. height** · type `number` · tab `style` | GS 13.2.5 — Layout panel `styleAttributes` keys (see GreenLight convert.js style key list); REA verify on :8888 | StyleSizingPanel — max height (PAR-003+) | ADR 0010 — inherit group contract when control ships | **improve** |
| `_heightMin` | Layout · **Min. height** · type `number` · tab `style` | GS 13.2.5 — Layout panel `styleAttributes` keys (see GreenLight convert.js style key list); REA verify on :8888 | StyleSizingPanel — min height (PAR-003+) | ADR 0010 — inherit group contract when control ships | **improve** |
| `_innerContainerMargin` | Layout · **Margin** · type `spacing` · tab `style` | GS 13.2.5 — Layout panel `styleAttributes` keys (see GreenLight convert.js style key list); REA verify on :8888 | GroupSpacingPanel — inner container (import path) | ADR 0010 — inherit group contract when control ships | **improve** |
| `_innerContainerPadding` | Layout · **Padding** · type `spacing` · tab `style` | GS 13.2.5 — Layout panel `styleAttributes` keys (see GreenLight convert.js style key list); REA verify on :8888 | GroupSpacingPanel — inner container (import path) | ADR 0010 — inherit group contract when control ships | **improve** |
| `_innerContainerSeparator` | Layout · **Inner container** · type `separator` · tab `style` | GS 13.2.5 — N/A (Bricks UI chrome) | Bricks separator only (no QP control) | ADR 0010 — inherit group contract when control ships | **match** |
| `_isolation` | Layout · **Isolation** · type `select` · tab `style` | GS 13.2.5 — Layout panel `styleAttributes` keys (see GreenLight convert.js style key list); REA verify on :8888 | Advanced / style partial — no section-dedicated panel | ADR 0010 — inherit group contract when control ships | **improve** |
| `_justifyContent` | Layout · **Align main axis** · type `justify-content` · tab `style` | GS 13.2.5 — `justifyContent` (static plugin map; REA screenshot on :8888 when env up). | GroupElementLayoutPanel — justify | ADR 0010 — inherit group contract when control ships | **improve** |
| `_left` | Layout · **Left** · type `number` · tab `style` | GS 13.2.5 — `left` (static plugin map; REA screenshot on :8888 when env up). | GroupPositionPanel — offset left | ADR 0010 — inherit group contract when control ships | **improve** |
| `_margin` | Layout · **Margin** · type `spacing` · tab `style` | GS 13.2.5 — Style panel → spacing → `marginTop`…`marginRight` in `styleAttributes` → `gspb_render_style_attributes` (static plugin map; REA screenshot on :8888 when env up). | GroupSpacingPanel / groupStyleSpacing.ts | ADR 0010 — verify edit/reload/front @ 3 breakpoints (PAR-003 sizing) | **improve** |
| `_masonryColumn` | Layout · **Columns** · type `number` · tab `style` | GS 13.2.5 — masonry variation on container (`isVariation` marquee/masonry paths); no Bricks 1:1 | Bricks layout-only — QP uses core columns/grid patterns | ADR 0010 — inherit group contract when control ships | **improve** |
| `_masonryGutter` | Layout · **Spacing** · type `number` · tab `style` | GS 13.2.5 — masonry variation on container (`isVariation` marquee/masonry paths); no Bricks 1:1 | Bricks layout-only — QP uses core columns/grid patterns | ADR 0010 — inherit group contract when control ships | **improve** |
| `_masonryHorizontalOrder` | Layout · **Horizontal order** · type `checkbox` · tab `style` | GS 13.2.5 — masonry variation on container (`isVariation` marquee/masonry paths); no Bricks 1:1 | Bricks layout-only — QP uses core columns/grid patterns | ADR 0010 — inherit group contract when control ships | **improve** |
| `_masonrySep` | Layout · **Masonry** · type `separator` · tab `style` | GS 13.2.5 — masonry variation on container (`isVariation` marquee/masonry paths); no Bricks 1:1 | Bricks layout-only — QP uses core columns/grid patterns | ADR 0010 — inherit group contract when control ships | **improve** |
| `_masonryTransitionDuration` | Layout · **Transition** · type `number` · tab `style` | GS 13.2.5 — masonry variation on container (`isVariation` marquee/masonry paths); no Bricks 1:1 | Bricks layout-only — QP uses core columns/grid patterns | ADR 0010 — inherit group contract when control ships | **improve** |
| `_masonryTransitionMode` | Layout · **Reveal animation** · type `select` · tab `style` | GS 13.2.5 — masonry variation on container (`isVariation` marquee/masonry paths); no Bricks 1:1 | Bricks layout-only — QP uses core columns/grid patterns | ADR 0010 — inherit group contract when control ships | **improve** |
| `_miscSeparator` | Layout · **Misc** · type `separator` · tab `style` | GS 13.2.5 — N/A (Bricks UI chrome) | Bricks separator only (no QP control) | ADR 0010 — inherit group contract when control ships | **match** |
| `_mixBlendMode` | Layout · **Mix blend mode** · type `select` · tab `style` | GS 13.2.5 — Layout panel `styleAttributes` keys (see GreenLight convert.js style key list); REA verify on :8888 | Advanced / style partial — no section-dedicated panel | ADR 0010 — inherit group contract when control ships | **improve** |
| `_opacity` | Layout · **Opacity** · type `number` · tab `style` | GS 13.2.5 — `opacity` in `styleAttributes` (static plugin map; REA screenshot on :8888 when env up). | StyleColorPanel / style (partial) | ADR 0010 — inherit group contract when control ships | **improve** |
| `_order` | Layout · type `number` · tab `style` | GS 13.2.5 — Layout panel `styleAttributes` keys (see GreenLight convert.js style key list); REA verify on :8888 | Advanced / style partial — no section-dedicated panel | ADR 0010 — inherit group contract when control ships | **improve** |
| `_overflow` | Layout · **Overflow** · type `text` · tab `style` | GS 13.2.5 — `overflow` (static plugin map; REA screenshot on :8888 when env up). | GroupElementLayoutPanel — overflow | ADR 0010 — inherit group contract when control ships | **improve** |
| `_padding` | Layout · **Padding** · type `spacing` · tab `style` | GS 13.2.5 — `paddingTop`…`paddingLeft` in `styleAttributes` (static plugin map; REA screenshot on :8888 when env up). | GroupSpacingPanel / groupStyleSpacing.ts | ADR 0010 — verify edit/reload/front @ 3 breakpoints (PAR-003 sizing) | **improve** |
| `_perspective` | Layout · **Perspective** · type `number` · tab `style` | GS 13.2.5 — Layout panel `styleAttributes` keys (see GreenLight convert.js style key list); REA verify on :8888 | Advanced / style partial — no section-dedicated panel | ADR 0010 — inherit group contract when control ships | **improve** |
| `_perspectiveOrigin` | Layout · **Perspective origin** · type `text` · tab `style` | GS 13.2.5 — Layout panel `styleAttributes` keys (see GreenLight convert.js style key list); REA verify on :8888 | Advanced / style partial — no section-dedicated panel | ADR 0010 — inherit group contract when control ships | **improve** |
| `_pointerEvents` | Layout · **Pointer events** · type `text` · tab `style` | GS 13.2.5 — Layout panel `styleAttributes` keys (see GreenLight convert.js style key list); REA verify on :8888 | Advanced / style partial — no section-dedicated panel | ADR 0010 — inherit group contract when control ships | **improve** |
| `_position` | Layout · **Position** · type `select` · tab `style` | GS 13.2.5 — `position` (static plugin map; REA screenshot on :8888 when env up). | GroupPositionPanel / groupStylePosition.ts | ADR 0010 — inherit group contract when control ships | **improve** |
| `_positionInfo` | Layout · type `info` · tab `style` | GS 13.2.5 — N/A (Bricks UI chrome) | Group panels via `inspectorBody.tsx` Style tab (group + section tag) | ADR 0010 — inherit group contract when control ships | **improve** |
| `_positionSeparator` | Layout · **Positioning** · type `separator` · tab `style` | GS 13.2.5 — N/A (Bricks UI chrome) | Bricks separator only (no QP control) | ADR 0010 — inherit group contract when control ships | **match** |
| `_right` | Layout · **Right** · type `number` · tab `style` | GS 13.2.5 — `right` (static plugin map; REA screenshot on :8888 when env up). | GroupPositionPanel — offset right | ADR 0010 — inherit group contract when control ships | **improve** |
| `_sizingSeparator` | Layout · **Sizing** · type `separator` · tab `style` | GS 13.2.5 — N/A (Bricks UI chrome) | Bricks separator only (no QP control) | ADR 0010 — inherit group contract when control ships | **match** |
| `_spacingSeparator` | Layout · **Spacing** · type `separator` · tab `style` | GS 13.2.5 — N/A (Bricks UI chrome) | Bricks separator only (no QP control) | ADR 0010 — inherit group contract when control ships | **match** |
| `_top` | Layout · type `number` · tab `style` | GS 13.2.5 — `top` (static plugin map; REA screenshot on :8888 when env up). | GroupPositionPanel — offset top | ADR 0010 — inherit group contract when control ships | **improve** |
| `_useMasonry` | Layout · type `checkbox` · tab `style` | GS 13.2.5 — masonry variation on container (`isVariation` marquee/masonry paths); no Bricks 1:1 | Bricks layout-only — QP uses core columns/grid patterns | ADR 0010 — inherit group contract when control ships | **improve** |
| `_useMasonryInfo` | type `info` | GS 13.2.5 — masonry variation on container (`isVariation` marquee/masonry paths); no Bricks 1:1 | Bricks layout-only — QP uses core columns/grid patterns | ADR 0010 — inherit group contract when control ships | **improve** |
| `_useMasonryInfo2` | Layout · type `info` · tab `style` | GS 13.2.5 — masonry variation on container (`isVariation` marquee/masonry paths); no Bricks 1:1 | Bricks layout-only — QP uses core columns/grid patterns | ADR 0010 — inherit group contract when control ships | **improve** |
| `_visibility` | Layout · **Visibility** · type `select` · tab `style` | GS 13.2.5 — Layout panel `styleAttributes` keys (see GreenLight convert.js style key list); REA verify on :8888 | Advanced / style partial — no section-dedicated panel | ADR 0010 — inherit group contract when control ships | **improve** |
| `_width` | Layout · **Width** · type `number` · tab `style` | GS 13.2.5 — `width` in `styleAttributes`; align / content width via container attrs (static plugin map; REA screenshot on :8888 when env up). | StyleSizingPanel / styleSizing.ts — width (PAR-003+) | ADR 0010 — verify edit/reload/front @ 3 breakpoints (PAR-003 sizing) | **improve** |
| `_widthMax` | Layout · **Max. width** · type `number` · tab `style` | GS 13.2.5 — `maxWidth` in `styleAttributes` (static plugin map; REA screenshot on :8888 when env up). | StyleSizingPanel — max width (PAR-003+) | ADR 0010 — verify edit/reload/front @ 3 breakpoints (PAR-003 sizing) | **improve** |
| `_widthMin` | Layout · **Min. width** · type `number` · tab `style` | GS 13.2.5 — `minWidth` in `styleAttributes` (static plugin map; REA screenshot on :8888 when env up). | StyleSizingPanel — min width (PAR-003+) | ADR 0010 — verify edit/reload/front @ 3 breakpoints (PAR-003 sizing) | **improve** |
| `_zIndex` | Layout · **Z-index** · type `number` · tab `style` | GS 13.2.5 — `zIndex` (static plugin map; REA screenshot on :8888 when env up). | GroupPositionPanel — z-index | ADR 0010 — inherit group contract when control ships | **improve** |

### Typography

| Control | Bricks (behavior / default) | GreenShift | QuickPress today | Canvas parity | Decision |
|---------|------------------------------|------------|------------------|---------------|----------|
| `_typography` | Typography · type `typography` · tab `style` | GS 13.2.5 — Typography tab → fontSize, lineHeight, fontWeight, etc. in `styleAttributes` (static plugin map; REA screenshot on :8888 when env up). | GroupTypographyPanel + StyleTypographyPanel / styleTypography.ts | ADR 0010 — inherit group contract when control ships | **improve** |

### Background

| Control | Bricks (behavior / default) | GreenShift | QuickPress today | Canvas parity | Decision |
|---------|------------------------------|------------|------------------|---------------|----------|
| `_background` | Background · type `background` · tab `style` | GS 13.2.5 — Background object on container + `backgroundColor` / image in `styleAttributes` (static plugin map; REA screenshot on :8888 when env up). | GroupBackgroundPanel / groupStyleBackground.ts (partial) | ADR 0010 — background often drifts on reload; contract in Background group | **improve** |

### Border

| Control | Bricks (behavior / default) | GreenShift | QuickPress today | Canvas parity | Decision |
|---------|------------------------------|------------|------------------|---------------|----------|
| `_border` | Border / Box Shadow · **Border** · type `border` · tab `style` | GS 13.2.5 — Border width/style/color + radius keys in `styleAttributes` (static plugin map; REA screenshot on :8888 when env up). | GroupBorderPanel + StyleBorderPanel / groupStyleBorder.ts | ADR 0010 — inherit group contract when control ships | **improve** |
| `_boxShadow` | Border / Box Shadow · **Box shadow** · type `box-shadow` · tab `style` | GS 13.2.5 — `boxShadow` in `styleAttributes` (static plugin map; REA screenshot on :8888 when env up). | StyleShadowPanel / styleShadow.ts | ADR 0010 — inherit group contract when control ships | **improve** |

### Gradient / overlay

| Control | Bricks (behavior / default) | GreenShift | QuickPress today | Canvas parity | Decision |
|---------|------------------------------|------------|------------------|---------------|----------|
| `_gradient` | Gradient / Overlay · type `gradient` · tab `style` | GS 13.2.5 — Background gradient fields on container `background` attr (static plugin map; REA screenshot on :8888 when env up). | GroupBackgroundPanel — gradient overlay partial | ADR 0010 — background often drifts on reload; contract in Background group | **improve** |

### Shape dividers

| Control | Bricks (behavior / default) | GreenShift | QuickPress today | Canvas parity | Decision |
|---------|------------------------------|------------|------------------|---------------|----------|
| `_shapeDividers` | Shape dividers · **Custom shape** · type `repeater` · tab `style` | GS 13.2.5 — Container `shapeDivider` top/bottom shapes (init.php) (static plugin map; REA screenshot on :8888 when env up). | None (PAR-022 deferred) | ADR 0010 — inherit group contract when control ships | **skip** |

### Transform

| Control | Bricks (behavior / default) | GreenShift | QuickPress today | Canvas parity | Decision |
|---------|------------------------------|------------|------------------|---------------|----------|
| `_motionBackgroundParallax` | Transform · **Background parallax** · type `checkbox` · tab `style` | GS 13.2.5 — Motion/animation addon panels (AOS, parallax attrs); verify on :8888 REA | No dedicated QP panel (motion deferred) | ADR 0010 — inherit group contract when control ships | **improve** |
| `_motionBackgroundParallaxSpeed` | Transform · **Background speed** · type `number` · tab `style` | GS 13.2.5 — Motion/animation addon panels (AOS, parallax attrs); verify on :8888 REA | No dedicated QP panel (motion deferred) | ADR 0010 — inherit group contract when control ships | **improve** |
| `_motionElementParallax` | Transform · **Element parallax** · type `checkbox` · tab `style` | GS 13.2.5 — Motion/animation addon panels (AOS, parallax attrs); verify on :8888 REA | No dedicated QP panel (motion deferred) | ADR 0010 — inherit group contract when control ships | **improve** |
| `_motionElementParallaxSpeedX` | Transform · **Horizontal speed** · type `number` · tab `style` | GS 13.2.5 — Motion/animation addon panels (AOS, parallax attrs); verify on :8888 REA | No dedicated QP panel (motion deferred) | ADR 0010 — inherit group contract when control ships | **improve** |
| `_motionElementParallaxSpeedY` | Transform · **Vertical speed** · type `number` · tab `style` | GS 13.2.5 — Motion/animation addon panels (AOS, parallax attrs); verify on :8888 REA | No dedicated QP panel (motion deferred) | ADR 0010 — inherit group contract when control ships | **improve** |
| `_motionParallaxBuilderInfo` | Transform · type `info` · tab `style` | GS 13.2.5 — N/A (Bricks UI chrome) | No dedicated QP panel (motion deferred) | ADR 0010 — inherit group contract when control ships | **improve** |
| `_motionParallaxSeparator` | Transform · **Parallax** · type `separator` · tab `style` | GS 13.2.5 — N/A (Bricks UI chrome) | Bricks separator only (no QP control) | ADR 0010 — inherit group contract when control ships | **match** |
| `_motionStartVisiblePercent` | Transform · **Parallax start point** · type `number` · tab `style` | GS 13.2.5 — Motion/animation addon panels (AOS, parallax attrs); verify on :8888 REA | No dedicated QP panel (motion deferred) | ADR 0010 — inherit group contract when control ships | **improve** |
| `_transform` | Transform · **Transform** · type `transform` · tab `style` | GS 13.2.5 — Transform keys in `styleAttributes` (GS editor Transform section) (static plugin map; REA screenshot on :8888 when env up). | Deferred — ANIM/PAR-016 (no dedicated panel) | ADR 0010 — inherit group contract when control ships | **improve** |
| `_transformOrigin` | Transform · **Transform origin** · type `text` · tab `style` | GS 13.2.5 — Transform panel `styleAttributes` keys (see GreenLight convert.js style key list); REA verify on :8888 | Group panels via `inspectorBody.tsx` Style tab (group + section tag) | ADR 0010 — inherit group contract when control ships | **improve** |

### CSS

| Control | Bricks (behavior / default) | GreenShift | QuickPress today | Canvas parity | Decision |
|---------|------------------------------|------------|------------------|---------------|----------|
| `_cssClasses` | CSS · **CSS classes** · type `text` · tab `style` | GS 13.2.5 — Block `className` + dynamic classes (static plugin map; REA screenshot on :8888 when env up). | AdvancedBlockAttributesPanel / blockAdvanced.ts — className | ADR 0010 — inherit group contract when control ships | **improve** |
| `_cssCustom` | CSS · **Custom CSS** · type `code` · tab `style` | GS 13.2.5 — `inlineCssStyles` / custom CSS on block (static plugin map; REA screenshot on :8888 when env up). | blockCustomCss.ts — scoped custom CSS | ADR 0010 — inherit group contract when control ships | **improve** |
| `_cssFilters` | CSS · **CSS Filters** · type `filters` · tab `style` | GS 13.2.5 — `filter` in `styleAttributes` (static plugin map; REA screenshot on :8888 when env up). | Advanced / style partial — no section-dedicated panel | ADR 0010 — inherit group contract when control ships | **improve** |
| `_cssId` | CSS · **CSS ID** · type `text` · tab `style` | GS 13.2.5 — Root `id` on container (`gspb_container-id-*`) (static plugin map; REA screenshot on :8888 when env up). | AdvancedBlockAttributesPanel — HTML anchor/id | ADR 0010 — inherit group contract when control ships | **improve** |
| `_cssIdComponentInfo` | CSS · type `info` · tab `style` | GS 13.2.5 — N/A (Bricks UI chrome) | blockCustomCss.ts or AdvancedBlockAttributesPanel | ADR 0010 — inherit group contract when control ships | **improve** |
| `_cssTransition` | CSS · **Transition** · type `text` · tab `style` | GS 13.2.5 — `transition` in `styleAttributes` (static plugin map; REA screenshot on :8888 when env up). | blockCustomCss.ts or AdvancedBlockAttributesPanel | ADR 0010 — inherit group contract when control ships | **improve** |

### Attributes

| Control | Bricks (behavior / default) | GreenShift | QuickPress today | Canvas parity | Decision |
|---------|------------------------------|------------|------------------|---------------|----------|
| `_attributes` | Attributes · **Name** · type `repeater` · tab `style` | GS 13.2.5 — Custom attributes on element/container attrs (static plugin map; REA screenshot on :8888 when env up). | AdvancedBlockAttributesPanel — custom attributes | ADR 0010 — inherit group contract when control ships | **improve** |
| `customTag` | **Custom tag** · type `text` | GS 13.2.5 — Element `tag` attr — custom HTML tag (static plugin map; REA screenshot on :8888 when env up). | AdvancedBlockAttributesPanel — custom tag | ADR 0010 — inherit group contract when control ships | **improve** |
| `infoAttributes` | Attributes · type `info` · tab `style` | GS 13.2.5 — N/A (Bricks UI chrome) | `inspectorBody.tsx` — informational / query (section uses group shell) | ADR 0010 — inherit group contract when control ships | **match** |
| `tag` | **HTML tag** · type `select` | GS 13.2.5 — Container or Element block: `tag` / semantic **section** (`greenshift-blocks/container` or element attrs) (static plugin map; REA screenshot on :8888 when env up). | AdvancedBlockAttributesPanel — HTML tag (section) | ADR 0010 — inherit group contract when control ships | **improve** |

## Screenshots

| File | Surface |
|------|---------|
| `screenshots/bricks-section-layout-desktop.png` | Bricks Section — Style → Layout — **PENDING** (invalid r3 file retained; not proven) |
| `screenshots/greenshift-container-section-desktop.png` | GreenShift container inspector — **PENDING** (invalid r3 file retained; not proven) |
| `screenshots/qb-group-section-style-desktop.png` | QuickPress group + section tag — **proven** (desktop inspector) |

REA four-part contract: `contract.md`.

## Evidence index

- `bricks-section-control-keys.json` — machine extract from Bricks PHP (labels, groups, tabs)
- `contract.md` — REA four-part contract (a–d)
- `inspector-code-map.md` — QuickPress module map
- `ui-left-rail-mockup.html` — left rail wireframe
- `ui-shell-mapping.md` — shell mapping today → target
- `screenshots/` — Bricks / GreenShift / QuickPress inspector captures
