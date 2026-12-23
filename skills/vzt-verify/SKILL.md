---
name: vzt-verify
description: "Create or refresh a repo's own verify-<app> skill: a scripted way to launch the real app, drive a feature the way a user does, and capture proof. Use when a repo has no way to prove UI, CLI or service behaviour beyond unit tests, when `prove` has no `use` steps, or when an existing verify skill no longer matches the app. Usage: /vzt-verify [create|refresh]."
---

# VZT Verify — a repo's own way to prove the app works

Unit tests say the parts work. This gives a repo one scripted answer to "does the
app work?", so the next agent can run it cold instead of claiming it.

The output is a project skill at `.claude/skills/verify-<app>/`. Write it for an
agent that has never seen the app and is in the middle of another task.

## 1. Read the repo first

Answer these from the code. Ask the user only what you cannot observe.

- **Surface:** what does a user touch: web page, CLI, API, mobile app?
- **Run:** the repo's own dev command, its ports, env vars, seed data and login.
- **Drive:** use an existing harness first (Playwright, expect scripts, curl-able
  routes). Otherwise: a browser for web, a PTY for a CLI, plain HTTP for a service.
- **Observe:** screenshots, transcripts, response bodies, exit codes, rows written.
- **Isolate:** can two copies run at once? If not, the skill must say so and refuse.

If the app does not start, fix or report that before writing anything.

**Local only.** Never point a verify skill at production data, a live API or a real
customer. A dry-run flag is a claim: watch what it really skips.

## 2. Write the skill

`SKILL.md` needs frontmatter (`name`, and a `description` naming the app and when to
use it) and these sections, with real commands from this repo and no placeholders:

- **Launch:** the exact command, and how to tell the app is usable, not just running.
- **Health check:** one read-only command: is this instance ours, current, worth driving?
- **Drive:** real selectors and commands. Prefer labels, roles and routes over coordinates.
- **Evidence:** what to capture and where. Show the action and the result, and check
  side effects too (file written, row inserted).
- **Cleanup:** stop only what you started, never by process name. Evidence survives.

Add `features/README.md` plus one file per feature, three to start: what it is, how a
user reaches it, how to drive it, what end state proves it, known gotchas.

## 3. Run it once, or it does not count

Launch, health check, drive one mapped feature, capture evidence, clean up, then
confirm the evidence is still there. Fix what fails and run it again. A verify skill
nobody has run is a draft: say so, and do not commit it as done.

Then break the feature on purpose and confirm the drive fails. A check that cannot
fail proves nothing.

## 4. Wire it into `prove`

If the repo has `.vzt/prove.json`, add the driven feature as a `use` step so
`vzt-orca-flow prove run` exercises it. Keep it short, because it runs whenever an
agent finishes changed work. A slow drive stays in the skill for a person or agent
to run on purpose. Say which features have no `use` step.

## Refresh

Run this when the app changed or a drive fails.

1. Compare the feature index with the files, routes and commands that exist now.
2. Drive every mapped feature once. Health-check again after anything surprising.
3. Sort each mismatch: the map is wrong (fix it), the harness is weak (fix it and
   drive again), or **the app is broken (report it; never edit the map to hide it)**.
4. Report `clean`, `changed` or `blocked`, with what you did not cover.

Edit only the verify skill's own folder during a refresh, never product code.

---
*Adapted from Pstack (MIT, © 2026 Lauren Tan). Full notice: `THIRD_PARTY_NOTICES.md` in vzt-agent-protocol.*
