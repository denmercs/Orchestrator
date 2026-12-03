# Factory standing orders (copy into local .harness)

`.harness/` is git-excluded. After pulling this repo on a new machine, append these bullets to `.harness/factory/manager.md` and the relevant mission.md, and add the frontmatter fields on missions that should enforce the cap.

Source of truth: `docs/factory/staged-rounds-and-attempt-cap.md`.

## Frontmatter (quickpress-rea, and any mission that should cap attempts)

```yaml
attempt_cap: 6
review_fail_cap: 2
```

## Standing rules

- Staged rounds (Den t513u/t514u): when a story is stuck, stage what is proven and working, record unproven parts as the next fix round, and move on. Do not re-run proven parts. Each round ends with staged or committed local code plus a short list of what remains. After the fix rounds, run one whole check across everything before any PR. Do not open a PR until that check is done and Den says to open it.
- Attempt cap (enforced by `scripts/paseo-nudger`, not by the manager re-enabling a held slice): if attempt >= 6 (or the mission/slice override) or more than 2 consecutive Grok pack-review failures with no clean review since, the slice is `run: off` and `hold: attempt-cap`. Never set `run: on` or clear that hold. Only Den or the bot can release it with a file under the machine's `paseo-nudge/attempt-cap-released/<slice-id>`.
- Merge green story PRs only with `gh pr merge --merge --match-head-commit <sha>` (never `--admin`), and only after the whole check and Den's go-ahead when a slice has `hold: no-pr`.
- RIB-147 (until Den says otherwise): product scope is the human-capture proven shortcuts only (Ctrl+Shift+D, Ctrl+Z, Ctrl+Delete, Ctrl+Shift+X). Ctrl+Y and Ctrl+S are follow-up unknowns. Scout is audit-done; do not start another Grok scout review. `hold: no-pr` — do not open or merge a PR until Den says so.
