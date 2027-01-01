# Factory ship e2e gate (smoke + story) vs scheduled full suite

## Mission frontmatter (quickpress-rea)

| Field | Role |
|--------|------|
| `e2e_ship` | Per-PR command (posts `e2e-local`; smoke + story) |
| `e2e_full_suite` | Full Playwright suite on **main** (not per PR) |
| `e2e_full` | Legacy fallback when `e2e_full_suite` / `e2e_ship` omitted |
| `e2e_merge_full_every` | Queue full suite after N merges to main (**5** for QuickPress) |
| `e2e_full_weekly` | Weekly slot, e.g. **`Sun 23:00`** |
| `e2e_full_slice_prefix` | Prefix of the full-suite slice ids (default: the mission id) |
| `e2e_full_tz` | Time zone for weekly (`America/Chicago`) |
| `e2e_watchdog_idle_minutes` | Idle kill = true hang only (**10**) |
| `e2e_story_specs` | On ship slice `state.md`: story Playwright paths |

**No daily nightly** when weekly + merge schedule is set.

## Full suite schedule (Den 2026-12-04 11:12 PM CST)

1. **Every 5 merges** to main (`e2e-full-schedule.json`, `pending_full`).
2. **Weekly Sunday 11:00 PM CST** (`e2e_full_weekly` + `e2e_full_tz`).

Story factory queue **keeps running** between full runs (per-PR ship gate only blocks `:8888` while a run holds the lock).

## Full suite handling

1. **No fail-fast:** runner executes all spec files (~114); watchdog exit **124** kills a hang and **resumes** at the next spec (`run-e2e-full.mjs --watchdog`).
2. **Failure list:** report JSON tags each failure **baseline** vs **new**; each failure gets **one auto-retry** to mark **flaky**.
3. **One fix slice** for all **new** failures: `<prefix>-e2e-full-new-failures` (`round_cap: 3`; prefix is the mission's `e2e_full_slice_prefix`, default its id), grouped by spec in `spec.md`. Fix rounds rerun **only** still-failing specs/tests — never the full suite.
4. **Done:** confirmation = touched specs + smoke → PR → **auto-merge when CI green** (`auto_merge: ci-green` on the fix slice).
5. **Baseline failures:** `<prefix>-e2e-baseline-backlog` (`run: off`, low priority) — not mixed into story or new-failure work.

Ship runs still use `e2e-nightly.json` **`failing`** as the main baseline for “already on main” (per-PR pass-with-note).

Hang exit **124** on **ship** gate → `failed-hang`, one restart; not a story fix round.