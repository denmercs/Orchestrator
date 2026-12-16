# E-002 Section — Phase 2 control-group checklist

**QuickPress `main`:** merge commit **`ebde9c45`** (attributes runtime FU **#1189** @ `a749e634`)  
**Sign-off:** Quick Builder supervisor under Den delegation · **2026-12-15**  
**Evidence index:** `sign-off-report.md` in this folder · Factory slice `logs/ci-local-*.log` per story

Legend: **pass** = merged PR on `main` + factory local CI parity logged · **partial** = shipped with known env/skip debt · **fail** = not done

## Phase 2 Section control groups (product)

| Group | Factory slice | PR | Merged head | Local CI log (slice) | Result |
|-------|---------------|-----|-------------|----------------------|--------|
| **Layout** | `grid-002-section-layout` | **#1168** | `3eccbeb1` | `logs/local-ci-gate-3eccbeb1-summary.md` | **pass** |
| **Typography** | `grid-002-section-typography` | **#1171** | `15c75389` | `logs/ci-local-pr1171-15c75389.log` | **pass** |
| **Background** | `grid-002-section-background` | **#1173** | `e8634dad` | `logs/ci-local-pr1173-e8634dad.log` | **pass** |
| **Border** | `grid-002-section-border` | **#1174** | `a43d993f` | `logs/ci-local-retry6.log` | **pass** |
| **Gradient** | `grid-002-section-gradient` + FU | **#1182**, **#1187** | `4eb48c93`, `803576c4` | `logs/ci-local-4eb48c93.log`, FU `logs/ci-local-68468923-manager.log` | **pass** (parent env hold superseded — see `grid-002-section-gradient/state.md`) |
| **Shape dividers** | `grid-002-section-shape-dividers` | **#1184** | `d8db7174` | `logs/ci-local-d8db7174.log` | **pass** |
| **Transform** | `grid-002-section-transform` | **#1185** | `1797e247` | `logs/ci-local-1797e247.log` | **pass** |
| **CSS** | `grid-002-section-css` | **#1186** | `aba7b2f3` | `logs/ci-local-aba7b2f3.log` | **pass** |
| **Attributes** | `grid-002-section-attributes` + FU | **#1188**, **#1189** | `10f1fda0`, `a749e634` | `logs/ci-local-3118fe88.log`, FU `logs/ci-local-ship-a749e634.log` | **pass** |
| **Left icon rail** | `grid-shell-left-icon-rail` | **#1170** | `3034a7af` | supervisor smoke @ head (7 pass / 2 env fail on PC) | **partial** — smoke debt → `grid-shell-smoke-e2e-fix` (human) |
| **Full-white canvas** | (not filed) | — | — | — | **fail** — deferred; no slice |

## Runtime evidence FUs (repo-root `run-the-app` JSON on `main`)

| Slice | PR | Verifier / journey | On `main` @ `ebde9c45` |
|-------|-----|--------------------|-------------------------|
| `grid-002-section-background-runtime-evidence` (+ FU) | **#1175**, **#1176** | `run-grid-002-section-background.json` | **pass** (factory merged) |
| `grid-002-section-gradient-runtime-evidence-fu` | **#1187** | `run-grid-002-section-gradient.json` (verifier scripts) | **pass** |
| `grid-002-section-attributes-runtime-evidence-fu` | **#1189** | `run-grid-002-section-attributes.json` `ok: true` | **pass** |

## Related fixes (Phase 2 lane)

| Slice | PR | Notes |
|-------|-----|--------|
| `grid-002-inspector-anchor-save-fix` | **#1169** | Layout follow-up anchor/save |
| `par-003-runtime-evidence-fu` | **#1167** | PAR gate before Layout |

## Carry-forward (not blocking Phase 2 sign-off)

| Item | Status |
|------|--------|
| E-002 REA unknowns (Bricks/GS editor witnesses, A1 desktop PNGs) | **open** in Orchestrator `E-002-section` pack — PAR section lane |
| Shared `:8888` `#quick-builder-root` smoke **base: fail** | **env** — `grid-002-section-gradient` hold retained; product gradient shipped |
| `grid-shell-smoke-e2e-fix` | **escalated: human** — unchanged |

## Human sign-off

| Role | Result | Notes |
|------|--------|--------|
| Quick Builder (supervisor) | **accepted** | Phase 2 Section chain complete on `main` @ `ebde9c45`; unlock PAR section product slice |