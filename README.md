# diff-review

A review loop for Claude Code sessions. After the agent makes changes, it runs this tool: your
working tree's diff opens in the browser in a GitHub-like view, you comment on lines, submit, and the
comments go back to the agent with file, side, line range and the code you commented on. The agent
fixes and runs it again, until you submit with no comments (approve) or tell it to commit in chat.

No dependencies: Node 18+ and git. Syntax highlighting loads highlight.js from a CDN and falls
back to plain text offline.

## Use

```
node review.mjs [--reset] [--base <rev>] [--no-open] [--port <n>]
```

- Diffs the working tree (tracked + untracked, honouring .gitignore) against `HEAD` or `--base`,
  via a throwaway index, so your real index is never touched.
- Click a line number (or the `+`) to comment; shift-click or drag for a range. `Ctrl+Enter` saves.
- Split / unified view, per-file "Viewed", expand to full file, file filter.
- From round 2: "Since last review" shows only what changed since your last comments, and the
  sidebar lists last round's comments. Drafts survive a page reload.
- Prints a `=== DIFF REVIEW RESULT ===` block to stdout on submit, and saves it as
  `.git/diff-review/round-N.md`. Round state lives in `.git/diff-review/state.json` and is cleared
  on approve or `--reset`.

## Skill

`skill/SKILL.md` teaches a Claude session the loop. Install it as a personal skill:

```
npm run install-skill   # copies it to ~/.claude/skills/diff-review/
```

Then `/diff-review` in any session, or the agent picks it up after executing a plan.
