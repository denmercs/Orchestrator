---
manager:
model: cursor/claude-sonnet-5-5
repo: ~/Studio/wiscodes-QuickPress
qa_fail_cap: 3
---

Outcome: QuickPress product work (non-REA) ships one story at a time as PRs from this mission. Bricks parity / REA scouts stay in mission **quickpress-rea**.

**No slice `run: on` until the manager files the first story.**

## Standing rules (quickpress mission)

1. **No REA gate** — no `check-rea-evidence-pack.mjs`, no Brave :9444 scout requirement.
2. **One active story seat** on this mission at a time.
3. **Auto-merge** only with `gh pr merge --merge --match-head-commit <sha>` on green CI.
4. **Preview:** `PASEO_AUTO_PREVIEW=0`; no wp-env / Docker unless Den says go.
5. Keep `proof.md` short; logs go in slice `logs/`.

## Queue

_Add slices under `slices/` when ready._