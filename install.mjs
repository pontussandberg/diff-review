#!/usr/bin/env node
// Installs the diff-review skill for Claude Code, pointing it at this clone's review.mjs.
// Run it again after moving the clone.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, "review.mjs").replaceAll("\\", "/");
const dest = join(homedir(), ".claude", "skills", "diff-review");

const skill = readFileSync(join(here, "skill", "SKILL.md"), "utf8").replaceAll("{{REVIEW_SCRIPT}}", script);
mkdirSync(dest, { recursive: true });
writeFileSync(join(dest, "SKILL.md"), skill);
console.log(`Installed the diff-review skill to ${dest}\nStart a new Claude Code session and run /diff-review.`);
