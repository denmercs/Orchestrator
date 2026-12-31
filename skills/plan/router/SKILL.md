---
name: router
description: Pick the skill, or short sequence of skills, for ad-hoc work outside the story loop. Open it first when given a task with no story - a bug, a UI feature, a refactor, a plan, a PR to review - and it names what to use, ending with proof the change works. Suggests only; it never starts a story, a loop or another agent.
---

# Router

Open this first when work arrives with no story attached. Read the task, sort it into one task kind below, and tell
the user which skill or playbook you will follow. Then follow it yourself, one skill at a time.

## Rules

- Suggest, then do the work in this session. Never start a loop story, an initiative or another agent. `orbit` runs
  the loop; name it as a suggestion and let the user start it.
- Pick one playbook. If the task mixes kinds (a bug that needs a UI change), run the first kind to its end, then
  the next.
- Any playbook that changes code ends with proof: a verification skill, or the repo's gate (its test and
  type-check commands). Do not report a change as done before that step passes.
- Unsure of the kind? Ask one question, with your best guess as the recommended answer.

## Sort the task

1. Something is broken in production, starting from a failing URL, a production error, a log line or a pasted stack trace: **production**.
2. A defect, regression or "it used to work": **bug**.
3. A screen, flow or visible behavior: **ui-feature**.
4. New or changed behavior with no screen: **logic**.
5. Same behavior, cleaner code: **refactor**.
6. Needs a plan before code: **plan-story** (one story) or **plan-epic** (many stories, releases).
7. Someone else's PR: **review-pr**. Your own branch: **review-own**.
8. Attack surface, secrets, auth: **security**.
9. Code is done and needs to go out: **ship**.
10. "Can this even work?" about a design choice: **prototype**.
11. Built UI must match a design: **design-parity**.
12. Show that a feature works: **evidence**.
13. An initiative, phase or story loop: **loop**.
14. "Does this prompt, skill or model do better?" and the answer is a number: **experiment**.
15. Make something faster and prove it with a number: **perf**.

## Playbooks

- production: `investigate` → `bugfix` → `tdd` → `run-the-app`
- bug: `bugfix` → `tdd` → `run-the-app`
- ui-feature: `grill-tdd` → `tdd` → `run-the-app`
- logic: `grill-tdd` → `tdd` → the repo's gate
- refactor: `refactor` → the repo's gate
- plan-story: `grill-me` → `grill-tdd` → `stacked-prs`
- plan-epic: `major-feature-roadmap` → `jira-write-ticket`
- review-pr: `peer-review`
- review-own: `peer-review` → `code-handoff`
- security: `security-plan`
- setup: `setup-orchestrator`
- ship: `submit-github-pr` → `jira-close-story`
- prototype: `prototype`
- design-parity: `visual-parity-check`
- evidence: `feature-video-evidence` → `rea-capture`
- experiment: `experiment`
- perf: `perf`
- loop: `orbit` (suggest only; the user starts it)

## Every skill

Each kit skill appears once, so every one is reachable from here.

| Skill | Use when |
| --- | --- |
| `agent-compatibility` | Scoring how ready a repo is for agents, with the fix for each gap. |
| `anti-slop` | Prose or chat reads like filler and needs to sound human. |
| `arch-plan` | Setting the architecture direction of a project or plugin. |
| `bugfix` | Hunting a bug with probes and a debug log before changing code. |
| `code-handoff` | Writing a walkthrough of a branch's changes for a human reader. |
| `experiment` | Testing whether a prompt, skill, model or setting beats today's on the replay corpus; ships a verdict file, not code. |
| `feature-video-evidence` | Recording a video of a feature working in the browser. |
| `grill-me` | A plan has hard-to-reverse decisions to settle first. |
| `grill-tdd` | An agreed scope needs test contracts and ordered cycles. |
| `investigate` | Starting from a failing URL, production error, log line or stack trace. |
| `jira-close-story` | A merged story's Jira issues need closing. |
| `jira-write-ticket` | Writing a Jira bug, story or task in the team's style. |
| `major-feature-roadmap` | Planning an initiative that spans epics and releases. |
| `orchestrator-loop` | Working the story loop through the loop MCP tools in an IDE agent (suggest only). |
| `orbit` | Running an initiative through the story loop (suggest only). |
| `peer-review` | Reviewing someone else's pull request, or your own branch (Own branch mode, also the loop's Review step). |
| `perf` | Making a command faster, with a baseline committed first and a bench verdict as proof. |
| `plan-html` | Rendering a plan as a living HTML page. |
| `prototype` | Throwaway code is the fastest way to answer one design question. |
| `rea-capture` | Writing the facts files of an evidence pack. |
| `review-patterns` | Mining past PR reviews into reusable review principles. |
| `run-the-app` | Opening the running web app to confirm a change works. |
| `security-plan` | Planning or auditing security posture. |
| `setup-orchestrator` | Getting a new repo ready: kit links, MCP entry, model profiles, starter pipeline. |
| `stacked-prs` | Sizing and ordering PRs so each is one idea. |
| `story-impl` | Implementing a story inside the loop's Implement step. |
| `story-plan` | Planning a story inside the loop's Plan step. |
| `submit-github-pr` | Opening a pull request with `gh`. |
| `tdd` | Building behavior one failing test at a time. |
| `ui-ux-planner` | Planning screens, journeys and states for a product surface. |
| `visual-parity-check` | Comparing a running app's pixels with design values. |
