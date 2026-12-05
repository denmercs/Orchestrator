# Factory ship e2e gate (smoke + story)

Mission frontmatter (quickpress-rea):

| Field | Role |
|--------|------|
| `e2e_ship` | Per-PR command (posts `e2e-local`; smoke + story) |
| `e2e_full_suite` | Full Playwright suite (nightly + every-N merges on main) |
| `e2e_full` | Legacy: nightly command when `e2e_full_suite` is omitted; also fallback for `e2e_ship` |
| `e2e_story_specs` | On ship slice `state.md`: comma-separated Playwright paths |
| `e2e_watchdog_idle_minutes` | Default 10 |
| `e2e_merge_full_every` | Default off; `3` for QuickPress |

Hang exit code **124** → `e2e_state: failed-hang`, one restart (`e2e_hang_reruns`), not a CI fix round.

Merge counter: `missions/<id>/e2e-full-schedule.json` (`pending_full` triggers the next nightly slot).