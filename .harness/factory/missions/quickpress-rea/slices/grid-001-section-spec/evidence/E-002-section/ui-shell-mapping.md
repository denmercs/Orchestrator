# Left rail UI — Den 2026-12-10 addendum (Structure correction)

**Mockup:** `ui-left-rail-mockup.html` (open in browser; QuickPress-owned wireframe only).

## Target layout (parity grid)

| Zone | Behavior |
|------|----------|
| **Structure panel** | **Separate** left column, **unchanged** from today (`StructurePanel/` tree, rename, hide, etc.). **Not** on the icon rail. **Not** inside the drawer. **No** split or pin mode. |
| **Icon rail** (always visible, ~52px) | To the right of Structure (same left chrome region as today). Every icon: **tooltip on hover + focus**, **accessible name** (WCAG: not hover-only). |
| **Rail — Elements** | Opens drawer with add-element grid, grouped by catalog **sections**. |
| **Rail — when a block is selected** | **Content**, **Layout**, **Typography**, **Background**, **Border**, **Gradient**, **Shape dividers**, **Transform**, **CSS**, **Attributes** — each opens the drawer beside the rail with that group’s controls only. |
| **Drawer** | Sits **between rail and canvas**; one panel at a time (Elements or one group). Canvas uses **remaining width**. |

No Bricks icons, CSS, or assets — new QuickPress components only.

## Current shell → target (today @ main / PAR-003 branch)

| Target | Today in `quickpress-builder` | Gap |
|--------|-------------------------------|-----|
| Structure on left | `StructurePanel/` in center-left column — **keep as-is** | Do **not** move to rail or merge into drawer |
| Left icon rail | Partial: left column stacks Structure + **DockedInspector**; tab row is **Content / Style / Advanced** text tabs inside `DockedInspector.tsx`, not icon rail groups | Add **icon rail** beside Structure; replace inspector tabs with group icons |
| Elements on left | Block library / inserter often in **bottom chrome** or overlay | **Elements** rail icon + drawer grid by section |
| Group panels | `inspectorBody.tsx` — `ContentSection`, Style stacks, `AdvancedSection` | **Content** + split **Style** into group panels per grid; **Advanced** → **CSS** + **Attributes** |
| Drawer | Inspector shares column with Structure | Drawer adjacent to **rail** only; Structure column independent |

## Section spec note

Phase 1 control matrix assumes controls live in the **group panels** opened from the rail drawer. Den sign-off on **layout** (mockup) is part of Phase 1 before Phase 2 builds shared groups on Section.