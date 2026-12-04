# Peer review: someone else's PR

Read this file only when reviewing someone else's pull request. [Own branch](SKILL.md#own-branch) mode never needs it.

## Why this differs from self-review

Self-review grades **your** output against a plan you wrote, with a PASS/FAIL that gates your own next step. None of that holds here:

| | Self-review of your own branch | Peer review (theirs) |
|---|---|---|
| Intent source | your own plan | PR body, linked ticket, commits — often incomplete |
| Verdict | pass / fail for your next step | comment / request changes; **approval stays with the human** |
| Audience | your next work session | a colleague who will read every word |
| Failure mode | missing a defect | **nit spam and confident wrong claims** |
| Write surface | your branch | comments only — their branch is off-limits |

The two failure modes in that table drive most of the hard rules in [SKILL.md](SKILL.md). A reviewer who leaves 30 style nits and one wrong assertion about a bug costs the author more time than they save.

## Phase 1 — Pick up the PR and its intent

If the human named a PR (number or URL), use it. If not, list what is waiting:

```bash
node .claude/skills/peer-review/scripts/list-prs.cjs   # open, ready-for-review PRs that ask for your review
```

Use `~/.claude/skills/peer-review/scripts/list-prs.cjs` when the skill is installed globally. Add `--repo owner/name` (repeatable) to narrow it, or `--json` for the raw list. If it fails or `gh` is missing, fall back to `gh pr list --search "is:open -author:@me draft:false"` in the current repo and say which repo you scoped to.

Then gather:

```bash
gh pr view <n> --json title,body,author,baseRefName,headRefName,isDraft,additions,deletions,changedFiles,labels
gh pr diff <n>
gh pr view <n> --json commits --jq '.commits[].messageHeadline'
gh pr checks <n>
gh api repos/{owner}/{repo}/pulls/<n>/comments --paginate   # existing line threads
gh pr view <n> --json reviews,comments                       # existing reviews + top-level
```

**Reconstruct intent before reading code.** Write, for yourself, one sentence: *this PR claims to do X so that Y*. Sources in order of authority: linked ticket → PR body → commit messages → the diff itself.

If you cannot recover the intent, **that is finding #1** and it is a question, not an accusation: the reviewer cannot verify a change whose goal is unstated. Ask for it and keep reviewing what you can verify (correctness, tests, conventions) rather than stalling.

**Ticket:** if the branch or title carries an issue key (`^[A-Z][A-Z0-9]+-\d+`), read the ticket — acceptance criteria are the real specification and PR bodies routinely omit them. Use the Atlassian MCP when connected; if it exposes no tools, read via Jira REST v2.

**Existing threads:** read them now, before forming your own opinions. If a human already raised a point, do **not** restate it in your own words — that fragments the conversation. At most add one short `+1` with new evidence, or stay silent.

## Phase 5 — Gate, then post

Present the review **in chat first**, in this shape:

```markdown
## Peer review: <repo>#<n> — <title>
**Author:** <login> · **Intent:** <one sentence> · **Ticket:** <key or none>

### Findings
| # | Severity | File:line | Finding | Suggested fix |
|---|----------|-----------|---------|---------------|

### Draft comments
<each comment exactly as it would post, with its file:line anchor — see Comment shape below>

### Verification
- Ran: <commands + result>
- CI: <status, missing coverage>
- Not verified: <what and why>
- Coverage: <surfaces reviewed / not reviewed on large PRs>

### Recommendation
**<approve | comment | request changes>** — <one line of reasoning>
**Post these <k> comments to GitHub?**
```

Findings first, change summary last or not at all — the author already knows what they wrote.

### Comment shape

Each inline comment is what a teammate would type, not a report. Run it through [`anti-slop`](../../plan/anti-slop/SKILL.md) before showing the draft.

- **Visible part: one to three sentences.** Severity label, then the concern in plain words, then the consequence if it isn't obvious. Lead with a question when you're inferring intent. No headers, no bullet lists, no restating the diff.
- **Fix prompt: blocking and should-fix only.** Append a collapsed block the author can paste into whichever coding agent they use (Claude, Cursor, Kiro, …). It must stand alone — the session starts with no review context — so carry the location, the problem, the reason, the fix direction, and how to tell it's done. Five lines at most. Questions and nits get no prompt: a question needs the author's answer first, and a small concrete fix is better as a ```suggestion block.

````markdown
**should-fix:** Should this fall back to the cached profile when the fetch fails? Right now a timeout leaves the screen blank with no retry.

<details><summary>Agent prompt</summary>

```text
PR #<n>, <path>:<line>. When <fetch> fails, the screen renders blank and never retries.
Show the cached profile if one exists, otherwise the shared error state with a retry action.
Read this comment's thread on the PR first in case the author already replied.
Keep the change to this failure path. Done when a test covers fetch failure with and without a cached profile.
```

</details>
````

The prompt names files, functions and behaviors from the diff, never the reviewer or the author. Don't write "as an AI" or "I noticed"; write the finding.

Stop there. On an explicit go, post:

```bash
# line-anchored comments, one review — build the payload as JSON so multi-line
# bodies with fix prompts and nested backticks survive intact
#   <tmp>/review.json: {"event":"COMMENT","body":"<summary>",
#     "comments":[{"path":"<file>","line":<line>,"side":"RIGHT","body":"<text>"}]}
gh api repos/{owner}/{repo}/pulls/<n>/reviews --input <tmp>/review.json

# or a single summary review
gh pr review <n> --comment --body-file <tmp>/review.md
gh pr review <n> --request-changes --body-file <tmp>/review.md
```

Write the payload with a script or `jq` (e.g. `jq -n --rawfile b body.md ...`), never a hand-escaped heredoc. Post as **one review**, not a burst of separate comments. If the human edits or drops findings, post the edited set and nothing else.

`--approve` is not yours to run, even on a go for the others: if the human wants an approval, tell them to click it or run `gh pr review <n> --approve` themselves.

