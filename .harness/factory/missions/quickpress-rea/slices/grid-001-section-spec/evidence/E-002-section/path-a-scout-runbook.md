# Path A — scout stack (Den 2026-12-10)

**Goal:** Unblock grid-001 screenshots + live REA. **Two browser contexts** — same machine, separate tabs:

| Tab / window | URL / tool | Purpose |
|----------------|------------|---------|
| **A — `:8888`** | Normal browser or Brave tab on `http://localhost:8888` | QuickPress Quick Builder + **GreenShift 13.2.5** editor (wp-env) |
| **B — Bricks CDP** | Brave profile with **`--remote-debugging-port=9444`** | Bricks builder (`?bricks=run`); factory/Playwright attaches via CDP |

**Preflight (mission):** `http://127.0.0.1:8888/` + `http://127.0.0.1:9444/json/version`

## 1. WordPress `:8888` (QuickPress + GreenShift)

From the QuickPress mission repo checkout:

- Site already answering **200** when wp-env/Docker is up.
- **GreenShift 13.2.5** lives in `.wp-env-data/plugins/greenshift-animation-and-page-builder-blocks` — ensure active in wp-admin **Plugins** (or wire into `.wp-env.json` `plugins` + restart wp-env for scout worktrees).
- **`.env.e2e`:** `quickpress-builder/.env.e2e` must set `E2E_BASE_URL=http://localhost:8888`, admin creds, `E2E_QB_POST_ID=2`. Copy to **repo root** `.env.e2e` if Playwright reads both.

**Tab A captures:**

- `screenshots/qb-group-section-style-desktop.png` — Quick Builder, group + section tag, Style → Layout
- `screenshots/greenshift-container-section-desktop.png` — GS container/section semantics in block editor on `:8888`

## 2. Bricks Brave `:9444` (separate profile)

Do **not** use default Brave for CDP if another Brave is already running — use a dedicated user-data dir:

```powershell
$brave = "C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe"
$data  = "$env:LOCALAPPDATA\Brave-scout-factory-9444"  # dedicated Brave user-data (Windows)
& $brave --remote-debugging-port=9444 --user-data-dir="$data" "http://localhost:8888/wp-login.php"
```

1. Log in (same admin as `.env.e2e`).
2. Open **Tab B:** `http://localhost:8888/?page_id=2&bricks=run` (or a scout page with Section selected, Layout panel visible).
3. Confirm CDP: `curl http://127.0.0.1:9444/json/version`

**Tab B capture:**

- `screenshots/bricks-section-layout-desktop.png` — Bricks Section element, Layout group, desktop

## 3. After captures

1. Drop PNGs in `evidence/E-002-section/screenshots/`.
2. `SCREENSHOTS_CAPTURED=1` + rerun `scripts/build-section-spec-md.mjs` (optional table refresh).
3. Update `contract.md` / runtime gaps; `build-done` in `proof.md`.
4. Factory **review r3** (last cap round).

**No QuickPress product PR.** Den sign-off still gates grid **build** slices.