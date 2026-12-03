# Staged rounds and attempt cap

Standing factory policy (Den t513u / t514u). Applies to QuickPress factory stories. This file in the Orchestrator repo is the source of truth so the same rule holds on the PC and the Mac. It is not plugin source; the Paseo Orchestrator plugin code stays untouched.

## Staged rounds

When a story gets stuck:

1. **Stage what is proven and working.** Do not throw away or re-run the parts that already have honest evidence or working code.
2. **Record the unproven parts** as a follow-up fix round (a short written list of what remains: unknowns, failed chords, failing tests).
3. **Move on** to that fix round instead of looping the same attempt.
4. **Each round ends with** staged or committed **local** code plus the leftover list.
5. The **next round fixes only the remainder**.
6. After the rounds, run **one whole check** across everything **before any PR**.
7. Do **not** open a PR until that whole check is done and Den says to open it.

Do not re-run proven parts in a later round.

## Attempt cap

The local nudger (`scripts/paseo-nudger/paseo-nudger.mjs`) enforces a hard cap on a running slice (`run: on`):

- `attempt >= 6`, or the mission's `attempt_cap`, or a per-slice override; or
- more than **2** consecutive Grok pack-review failures (`review_fail_cap`) with no clean review since.

Then it sets `run: off` and `hold: attempt-cap`, stops live seats for that slice, and will **re-apply** the hold if the manager turns the slice back on.

The manager **must never** re-enable a slice with `hold: attempt-cap` (do not set `run: on`, do not clear the hold).

Only Den or the bot can release a hold by creating a file:

- Windows: `%LOCALAPPDATA%\paseo-nudge\attempt-cap-released\<slice-id>`
- macOS: `~/Library/Logs/paseo-nudge/attempt-cap-released/<slice-id>`

Finished slices (`run: off`) are not held just because their historical attempt count is high.

## Mission config

In `.harness/factory/missions/<mission>/mission.md` frontmatter (local `.harness/` is git-excluded; copy from `templates/factory/standing-orders.md` on a new machine):

```yaml
attempt_cap: 6
review_fail_cap: 2
```

Set `attempt_cap: off` to disable the cap for that mission. The nudger also reads `attemptCap` / `reviewFailCap` / `attemptCapMissions` from `scripts/paseo-nudger/managers.json` or the machine config overlay.

## Manager orders

Keep a short pointer plus these rules in local `.harness/factory/manager.md` and in the mission file. The nudger's `nudgePrompt` in `scripts/paseo-nudger/managers.json` repeats them. Do not open a PR for a slice with `hold: no-pr` until Den says so.

## RIB-147 (current exception)

Product scope is the human-capture proven shortcuts only: Ctrl+Shift+D (duplicate), Ctrl+Z (undo), Ctrl+Delete (delete), Ctrl+Shift+X (hide structure panel). Ctrl+Y (redo) and Ctrl+S (save) are follow-up unknowns. The scout is audit-done on that pack; do not start another Grok scout review. The product slice stays `hold: no-pr` until Den says to open a PR.
