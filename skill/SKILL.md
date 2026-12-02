---
name: diff-review
description: Show the session's code changes to the user as a GitHub-like diff in the browser, collect their line comments, and iterate until they approve. Use after finishing the changes of an executed plan (before committing), or whenever the user asks to review the diff / run diff-review.
---

# Diff review loop

The user reviews your changes in a browser diff view and leaves line comments. Their comments come
back to you as text. You fix, and run the review again, until they approve.

## Running a round

Run from the repository you changed (any directory inside it):

```
node C:/Users/pontussandberg/diff-review/review.mjs [--reset] [--base <rev>]
```

- Run it with the Bash tool **in the background** (`run_in_background: true`) with
  `timeout: 7200000`. It opens the browser and blocks until the user submits. You are notified when
  it exits; do not poll it, sleep, or open the URL yourself. Then read its output.
- Tell the user in one line that the review is open in their browser (the URL is on stderr, in
  case the tab didn't open).
- **First round of a new review**: pass `--reset`, so rounds left over from an earlier, unfinished
  review don't carry over. Later rounds: no flags.
- The diff is the working tree (tracked + untracked, honouring .gitignore) against `HEAD`. If you
  already committed part of the work during this task, pass `--base <commit before your work>` on
  the first round; the base is remembered for later rounds.
- From round 2 on, the user can switch to "Since last review" to see only what you changed since
  their last comments.

## Reading the result

The output is a block between `=== DIFF REVIEW RESULT ===` and `=== END DIFF REVIEW RESULT ===`
(a copy is saved under `.git/diff-review/round-N.md`). Each comment has:

- `## [n] path:start-end — <side> side`, where **new side** line numbers are lines of the file as it
  was when reviewed (the current file, unless you've edited it since), and **old side** numbers are
  lines of the base version (removed or changed code).
- The commented lines as a snippet (`+` added, `-` removed, space unchanged). Use the snippet to
  find the spot if line numbers have shifted.
- The comment text. A `## General` section holds the user's overall note.

## What to do with each status

- **changes_requested**: work in two steps. **Answers first, building after.**
  1. **Questions first.** Before changing any code, go through every comment and pick out the
     user's questions ("why…?", "was this needed?", "what does this do?") and anything you'd have
     to ask about: an unclear instruction, a comment you disagree with, a choice between ways to do
     it. If there are any, reply in chat: answer each of their questions (`[n] answer`), ask yours
     (`[n] question`), and say which comments are clear and what you'll do with them. Then **stop
     and wait** for the user's reply. Don't build anything yet, not even the clear comments. Keep
     going back and forth in chat until every question is settled.
  2. **Then build.** Once every question is answered (or right away, if the review had no
     questions and nothing unclear), carry out all the comments together, including what the
     answers decided. Reply with a short list, `[n] what you did`, and start the next round.
     Don't commit between rounds.
- **approved** (submitted with no comments): the user is done. Commit the changes now, following
  the repo's own commit conventions (CLAUDE.md, branch rules). Don't run another round.
- **cancelled**: stop the loop and ask the user what they want.

The user can also end the loop in chat ("looks good, commit", "ship it"): if a review is still
open, stop that background task first, then commit. If they give feedback in chat instead of the
browser, treat it like review comments (questions first, then build) and run another round after
fixing.

If the background task ends without a result block (killed, timed out), just start the round again
(no `--reset`: the round state is only written on submit).
