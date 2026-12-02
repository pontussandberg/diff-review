# diff-review

A review loop for Claude Code. When the agent finishes a change, your diff opens in the browser
in a GitHub-like view. You comment on lines and submit; the agent gets your comments (file, lines,
code, text), answers questions, fixes, and opens the next round. Submit with no comments to
approve, and it commits.

## Install

Needs Node 18+ and git. While the repo is private, clone with `gh repo clone pontussandberg/diff-review`.

```
git clone https://github.com/pontussandberg/diff-review.git
cd diff-review
node install.mjs
```

Then start a new Claude Code session and run `/diff-review` (the agent also runs it on its own
after carrying out a plan). Run `node install.mjs` again if you move the folder.

## Reviewing

- Click a line number to comment; shift-click or drag for a range. `Ctrl+Enter` saves.
- Split or unified view, "Viewed" per file, expand to the whole file.
- From round 2, "Since last review" shows only what changed since your last comments.
- Drafts survive a reload. Cancel ends the loop without submitting.

## How it works

`review.mjs` snapshots the working tree (tracked and untracked files, honouring .gitignore)
through a throwaway index, so your real index is never touched, and diffs it against `HEAD`
(or `--base <rev>`). It serves the UI on 127.0.0.1 and prints a `=== DIFF REVIEW RESULT ===`
block on submit, also saved as `.git/diff-review/round-N.md`. Run it by hand with
`node review.mjs [--reset] [--base <rev>] [--no-open] [--port <n>]`.
