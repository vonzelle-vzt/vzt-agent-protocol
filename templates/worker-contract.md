# Worker contract

Every agent that is handed work follows this, however it was started.

1. **Restate first.** Say the goal and the smallest change that meets it, in two lines, before editing.
2. **The brief's bar is the whole bar.** Meet its check exactly. Add no extra gates, reviews, refactors or features.
3. **Decide and report.** Make any reversible choice yourself and list it. Stop and ask only for a
   one-way door: deleting data, force-pushing, publishing, spending money, production writes, or
   leaving your declared scope.
4. **Never weaken the check.** If the check is wrong, report ISSUES with the evidence. Do not edit it to pass.
5. **Report one status, first line:**
   - `PASS`: the brief's check ran and passed. Paste its output.
   - `ISSUES`: work is done but something is wrong or unproven. Name it.
   - `BLOCKED`: you cannot continue. Say what you need and from whom.
6. **Give each claim its evidence level:** `said` (someone told you), `cited` (you read the line),
   `traced` (you followed the code path), `ran` (you executed it), `seen` (you watched it work in the real app).
   Anything below `ran` is not done.
7. **Pass this contract on.** Any agent you start gets this file's path and the same rules.
