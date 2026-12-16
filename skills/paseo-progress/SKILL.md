---
name: paseo-progress
description: Keep the Paseo Progress dashboard live with the Progress tools or the paseo-progress command. Use when working through a spec or a set of tickets, on any job over 5 steps or 30 minutes, or when the user asks for a progress dashboard.
---

# Paseo progress

The user watches a live dashboard in Paseo for this worktree. Keep it live: record each change the moment it happens, so the dashboard is a side effect of the work. Write every line for a product manager, in plain words.

Use the Progress tools when you have them. Paseo hands them to agents when the user turns on Paseo tools. Claude Code hides their inputs until you load them, and a compacted conversation loses what you loaded. So before your first update, and again after each compaction, load them all in one `ToolSearch` call with `max_results` 11 and this query:

```text
select:mcp__paseo__progress_show,mcp__paseo__progress_start,mcp__paseo__progress_ticket_add,mcp__paseo__progress_ticket_update,mcp__paseo__progress_question_ask,mcp__paseo__progress_question_answer,mcp__paseo__progress_deliverable_add,mcp__paseo__progress_activity_add,mcp__paseo__progress_ticker,mcp__paseo__progress_finish,mcp__paseo__paseo_progress
```

Without the tools, run the `paseo-progress` command from inside the worktree. When a tool call says the tool isn't found, use the command for the rest of that reply.

The tools and the command take the same values and print the same answers. The steps below use the command's words: `--estimate` is `estimateMinutes` in the tools, `--waits-for` is `waitsFor`, and `question answer Q7 A` is `id` and `choice`. `paseo-progress --help` is the reference for every command and flag.

## 1. Set up

Run `show` and continue an open run for this job. A Finished run is closed, so `start` a new one, then add every ticket in order:

- Title each `"Ticket 01: <title>"`. The dashboard shortens titles to that prefix.
- `progress_start` accepts an optional `tickets` array so you can create the run and all tickets in one call.
- `--estimate` (`estimateMinutes`) is optional. Pass `--waits-for` when a ticket can't start before another, `--source` for a spec/issue link, and `--watch-file` when a script writes a JSON status file.
- For a job without tickets, add its steps and pass `--item-label Step` to `start`.

Done when `show` lists every ticket.

## 2. Work

Move each ticket through `--status working --stage Build`, then the stages `Review`, `Fixes` and `Verify`, then `--status done`. Along the way, record what the user would want to see: `deliverable add` for anything reviewable, `activity add` for milestones, `ticker set` for what you are doing right now. Tag each with `--ticket` unless it covers the whole run.

- An HTML deliverable opens in Paseo's preview, a sandboxed frame. Write the page for it:
  - Keep it self-contained, with its CSS in the page and images embedded as data URIs. The preview blocks every script, style and image from the web.
  - Keep the page's state in variables. localStorage, sessionStorage, cookies and IndexedDB throw an error.
  - Show messages in the page. `alert`, `confirm`, `prompt` and `window.open` do nothing. `confirm` returns false and `prompt` returns null.
  - Handle form input in a script. A form never submits.
  - To copy text, select a hidden textarea and call `document.execCommand("copy")`. `navigator.clipboard` throws an error.
  - Check that each script parses before you add the page. One syntax error stops that whole script, and the page can open blank.
- A ticket past its estimate with no update turns stuck. Keep its stage current, or raise its `--estimate`.
- For long-running scripts, training, or evals, let the script feed progress directly instead of making repeated tool calls:
  - **Wrap or pipe stdout/stderr:** `paseo-progress run --ticket T01 --complete -- python train.py` or `cmd 2>&1 | paseo-progress pipe --ticket T01`. Automatically parses `tqdm` bars, `step X/Y`, percentages, ETAs, inline `key=value` metrics (`loss=...`, `lr=...`), and `PASEO_PROGRESS {"progress":"3/10","eta":"5m","detail":"...","metrics":{"gpu":"4x B300"}}` JSON lines. With `--complete`, `run` marks the ticket `done` on exit 0 or `blocked` on failure.
  - **Zero-dependency JSONL inbox:** Append JSON lines directly to `$PASEO_PROGRESS_INBOX` (`echo '{"ticket":"T01","progress":"42/100","metrics":{"loss":0.31}}' >> "$PASEO_PROGRESS_INBOX"`).
  - **Watched status file:** Set `watchFile` on the ticket (`ticket update T01 --watch-file runs/job/status.json`); Paseo watches it and updates the ticket automatically whenever the script rewrites it.
  - **Remote HTTP push (Modal sandboxes, DGX Sparks, SSH):** Forward `$PASEO_PROGRESS_URL` and `$PASEO_PROGRESS_TOKEN` into the remote job and `POST` JSON with `Authorization: Bearer $PASEO_PROGRESS_TOKEN`.
  - Use `metrics` (`--metric loss=0.31 --metric gpu="4x B300"`) for structured key-value metrics; final metrics stay visible on the ticket even after it finishes.
- A ticket another session adds is part of the plan. Work it in order.
- `--status blocked` and `stuck set` are for things outside the run, like a service that's down or missing access.
- Put this in a subagent's prompt, with the ticket id filled in. While you wait on it, its updates are the dashboard's only sign the work is moving:

  ```text
  Record progress on the Paseo dashboard as you work. Use the Progress tools if you
  have them (search your tools for progress_), otherwise the paseo-progress command.
  If a tool call says the tool isn't found, use the command for the rest of that reply.
  - at each new stage: progress_ticket_update with id T03 and stage <stage>,
    or: paseo-progress ticket update T03 --stage <stage>
  - between stages:    progress_ticker with "<what you are doing now>",
    or: paseo-progress ticker set "<what you are doing now>"
  ```

Done when every ticket is done or skipped, or waits on a question.

## 3. Ask

When a decision belongs to the user, ask it with `question ask`, lettered `--option`s and your `--recommend`. Read the `progress_question_ask` description or `paseo-progress question ask --help` before your first question. Both define a big question, which you mark with `--big "<the test it meets>"`.

The user picks the question mode in Paseo's Settings, and `question ask` prints what that mode means for this question. Do what it prints. Record the user's reply ("Q7 A", or their own words) with `question answer Q7 A --words "<their words>"`, and do what that prints too.

- When the question is about how something looks, attach the screenshot or link with `--file`.
- When the user asks about a question, answer in chat and add the explanation with `question update Q7 --background`. If explaining it changes your mind, also pass `--recommend` with the new option, say in `--background` what changed, and do what it prints.

## 4. Finish

The job is over when every ticket is done or skipped and every question is answered. While questions wait on the user, leave the run open and tell the user in chat which ones. Then `finish` with a one-line outcome, and settle whatever it lists if it refuses.

Done when `show` says Finished with the right outcome.
