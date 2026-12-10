# GRID-001b — Section runtime captures & witnesses (E-002)

**Follow-up** to `grid-001-section-spec` (Den **split** 2026-12-10). Parent shipped static matrix, scripts, and **proven** QuickPress `qb-group-section-style-desktop.png`. This slice finishes runtime evidence.

## In scope

1. **Bricks 2.4.3** (`:9444` CDP): Section element **actually selected** → **Style → Layout** accordion visible; replace `bricks-section-layout-desktop.png`.
2. **GreenShift 13.2.5** (`:8888`): `greenshift-blocks/container` with **valid** block (no validation error) + **Block inspector** open; replace `greenshift-container-section-desktop.png`.
3. **Scripted capture** only — facts via `rea-capture` / `write-facts.mjs`; **`capture-manifest.json`** with sha256 for every facts file and PNG cited.
4. **Live witnesses:** tablet/mobile inspector behavior; breakpoint edit/reload/front comparison for pilot numerics; G3 side-by-side HTML diff (`contract.md`).
5. **Script label fixes** (non-blocking from review): `extract-bricks-section-controls.mjs` (`_attributes`, `_shapeDividers`, `_top`, PHP defaults); `build-section-spec-md.mjs` (`_heightMin`/`_heightMax`, `_content` GS map; `_shapeDividers` skip).

**Out of scope:** QuickPress product code PRs; grid **build** slices (still gated on Den sign-off of **completed** spec after this slice).

## Pack location

Same evidence dir as parent: `.harness/factory/missions/quickpress-rea/slices/grid-001-section-spec/evidence/E-002-section/` (or submodule path documented in `proof.md`).

## Env

Path A: `:8888` wp-env (QB + GS); Brave scout `:9444` for Bricks. See `path-a-scout-runbook.md`.