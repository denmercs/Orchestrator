---
name: orchestrator-loop
description: Run Orchestrator's story loop from any IDE agent through its MCP tools (loop_status, next_step, record_marker, open_pr). Use when the orchestrator-loop MCP server is connected and you are asked to work the next story, or to carry on the loop.
---

# Orchestrator loop over MCP

The loop engine decides which story and step comes next and when a gate holds. You run one step at a time and report how it ended. You never choose the order yourself.

## Tools

- `loop_status`: the initiatives, phases and each story's status. Read-only.
- `next_step`: the next step to run: the story, the step, the worktree and the prompt. It can instead say why there is none.
- `record_marker`: end the step you were handed by writing its marker.
- `open_pr`: the story's open pull request.

## The loop

1. Call `next_step`.
2. If it returns a prompt, work only in the worktree it names. Do the step exactly as the prompt says, and keep your notes in `.harness/state.md` there.
3. End the step with `record_marker`, passing the marker the prompt names (for example `implement-done`).
4. Call `next_step` again. Repeat until it says there is nothing to do.

A step you were handed and have not recorded is handed to you again by `next_step`; it never skips ahead.

## Gates

When `next_step` returns a message and no prompt, stop and say what it says:

- **waiting for plan approval**: the plan is written and a human must approve it. Show the human the plan. Only after they approve in the chat, call `record_marker` with `plan-done`. Never approve your own plan.
- **waiting for merge**: the pull request is open and waits on checks or a person. Nothing is left for you to do. Do not merge it yourself.
- **blocked**: the story needs a person. Report the reason and stop.

## Plan step

Write the plan under `## Plan` in `.harness/state.md`, with a `**Files:**` list and the cycles under `## Cycles`. Then end the turn with `record_marker` and no marker, which asks for approval. After the human approves, call `record_marker` with `plan-done`.

## Rules

- A marker that does not answer the current step is refused and nothing is written. Use the one the prompt names.
- Do not edit the story files, the status lines or the loop's other files by hand; the engine owns them.
- After the engine opens the pull request, `open_pr` returns it. If the story was blocked while opening it, `open_pr` retries once.
- Work you find outside the story is not done here. Note it under `## Review findings` as `follow-up: <what and why>`.
