---
name: vzt-correct
description: "Find mistakes agents keep repeating in a repo and make each one impossible, at the strongest level that works: design, then types, then lint, then a test, with docs last. Use when the user corrects the same thing twice, says 'you keep doing this' or 'stop doing that', or asks to turn corrections into checks. Usage: /vzt-correct [the mistake]."
---

# VZT Correct — make a repeated mistake impossible

A correction that lives only in chat is repeated by the next agent. Change the repo
so the mistake fails on its own.

Assume the next contributor is an agent that sees only the files it opened, copies
the nearest example, and takes the shortest path that passes.

## 1. Find the mistakes

If the user named one, start there. Otherwise read recent reverts, fix commits,
review findings, `CLAUDE.md`/`AGENTS.md`, project memory, and comments that explain
workarounds. Group them by cause.

**A mistake counts once it has happened twice.** Cite both times (commit, review or
message). One occurrence is a bug: fix it and stop.

## 2. Fix each at the strongest level that works

1. **Design.** Give the state one owner and the task one supported way. Delete the old
   way an agent would copy.
2. **Types.** Make the bad state fail to compile.
3. **Lint.** Fail with a message that names what to use instead. If the pattern is
   already common, fail only when a change adds more.
4. **Test.** Pin the behaviour, not the internals.
5. **Docs.** Last, and only for judgement calls. Nothing fails when a doc is skipped.

Say why each higher level did not work before you drop to a lower one.

## 3. Prove the check catches it

A check that has never failed is a guess. Where `vzt-orca-flow` is installed:

```bash
vzt-orca-flow learn new <slug> "<the correction>"
# write the check: exit 1 = the bug is present, exit 0 = it is not
vzt-orca-flow learn verify <slug>   # must be red on the old tree, green on this one
```

`prove run` then runs it on every proof. Without that CLI, run the new check against
the commit that had the mistake and paste the red output, then the green one.

Never weaken a check so existing code passes. Fix the code, or record the exception on
the line with its reason.

## 4. Report

One row per mistake: what it was, both occurrences, the level you chose, why not a
higher one, and the red-then-green output. If `CLAUDE.md` had a rule for something a
check now enforces, shorten that rule to name the check.

Commit each fix separately.

---
*Adapted from Pstack (MIT, © 2026 Lauren Tan). Full notice: `THIRD_PARTY_NOTICES.md` in vzt-agent-protocol.*
