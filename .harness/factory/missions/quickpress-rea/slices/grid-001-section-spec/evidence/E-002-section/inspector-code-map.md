# Section (E-002) — inspector code map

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

## Evidence

See `section-spec.md` and `contract.md`.
