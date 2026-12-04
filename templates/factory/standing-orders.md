# Factory standing orders (copy into local .harness)

`.harness/` is git-excluded. After pulling this repo on a new machine, append these bullets to `.harness/factory/manager.md` and the relevant mission.md, and add the frontmatter fields on missions that should enforce the cap.

Source of truth: `docs/factory/staged-rounds-and-attempt-cap.md`.

## Frontmatter (quickpress-rea, and any mission that should cap attempts)

```yaml
round_cap: 3
respawn_cap: 2
scout_review_cap: 2
preflight: http://127.0.0.1:8888/, http://127.0.0.1:9444/json/version
format_check: cd quickpress-builder && npx biome check --changed --since={base} --no-errors-on-unmatched
review_fail_cap: 2
# capture_stamps: on   # opt-in: cited facts files must be stamped in capture-manifest.json (leave off for slices already in flight)
```

Add `round_cap` only once the plugin build with `server/factory-stuck-cap.ts` is running: with it set, the nudger stops capping on the raw `attempt` count.

## Standing rules

- Ship the proven part (default when a ship slice is stuck for rounds or no-progress): create a small follow-up slice for the open list in stuck.md (normal round cap, depends on what should run first, such as the next scout), then write resolve: ship-proven, follow_up: <its id> and run: on in the stuck slice. The plugin runs one last round: failing tests this story added are skipped as TODO(<follow-up>), the full browser suite runs (by the plugin on the PR head at ship when the mission sets e2e_full, else by QA), review accepts those skips; then the PR goes up and you merge it once everything is green, unless the slice has hold: no-pr. Never skip a test that passes on the base branch. Once per slice; a stuck follow-up goes to Den. Do not re-run proven parts.
- Round cap and stuck hold (enforced by the plugin and the nudger): after 3 failed rounds, a round that fails exactly like the one before, 2 seat restarts in one round, or 2 failed scout pack reviews, the slice is `run: off`, `hold: stuck`, with `stuck.md` in its folder. Never set `run: on`, clear the hold, or write `resolve` on it on your own. Move on to the next slice. You may stage the proven work and write the open list from `stuck.md` as a follow-up slice at `run: off`; Den decides whether it runs. Write `resolve` only when told: for the Grok bot supervisor (one retry of a `stalls` hold) write `resolve: retry`, `resolved_by: supervisor`, `run: on`; for Den write `resolve: retry`, `run: on`. When the Grok bot says it has told Den, write `escalated: human`.
- Capture first: when you create a slice whose behavior only a person can perform (real key presses, hover, drag), write `capture: human` in its state.md. The plugin holds it for Den before any agent seat starts. Never write `capture: done` yourself.
- Attempt cap (legacy, missions without `round_cap`; enforced by `scripts/paseo-nudger`, not by the manager re-enabling a held slice): if attempt >= 6 (or the mission/slice override) or more than 2 consecutive Grok pack-review failures with no clean review since, the slice is `run: off` and `hold: attempt-cap`. Never set `run: on` or clear that hold. Only Den or the bot can release it with a file under the machine's `paseo-nudge/attempt-cap-released/<slice-id>`.
- Merge green story PRs only with `gh pr merge --merge --match-head-commit <sha>` (never `--admin`), never on red CI or changes requested, and not when the slice has `hold: no-pr` until Den says so.
- RIB-147 (until Den says otherwise): product scope is the human-capture proven shortcuts only (Ctrl+Shift+D, Ctrl+Z, Ctrl+Delete, Ctrl+Shift+X). Ctrl+Y and Ctrl+S are follow-up unknowns. Scout is audit-done; do not start another Grok scout review. `hold: no-pr` — do not open or merge a PR until Den says so.
