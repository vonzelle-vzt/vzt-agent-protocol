# Chair Profiles

The **chair** is the model your Claude Code session is launched with (`/model`).
The VZT Agent Protocol reads it at `SessionStart` and inverts its routing
doctrine to match — because the scarce resource is different depending on where
you sit. Same fleet, same classifier; the delegation direction flips.

| Chair | Scarce resource | Default motion | Reaches for |
|-------|-----------------|----------------|-------------|
| **Opus 5.6** | Wall-clock + Opus quota | Build inline, delegate **down** | Sonnet for routine, Haiku for mechanical, Fable for the hard ≤10% |
| **Sonnet 5.6** | Model capability | Stay inline on the Sonnet bucket, escalate **up** when earned | Opus for heavy work, Fable for planning/impossible bugs, Haiku for recon |
| **Fable 5.2** | Fable tokens (tight limit) | Reason inline, delegate **all** execution down | Sonnet/Opus/Haiku for everything that isn't frontier reasoning — including routine planning, which is an `opus@max` job |
| **Haiku 5.5** | Judgment | Dispatcher — delegate almost everything up | Sonnet for builds, Opus/Fable for anything needing judgment |

---

## Opus 5.6 chair — the recommended flagship setup

Sit on Opus so strong first-line reasoning is always on tap, and let the
protocol push routine work *down* so your all-models bucket lasts the week.

**Set it as your default:**

```
/model opus
```

**What the protocol does each turn:**

- **Fable discipline, always on** — the Opus chair never runs bare. The
  session-start profile injects the five fable-mode gates (scope before acting,
  evidence before reasoning, attack your own approach, verify before done,
  report only what you verified), so every non-trivial Opus turn works with the
  frontier tier's process while spending Opus-tier tokens. The model doesn't
  change; the discipline does. `/vzt-fable-mode` is the canonical long form.
- **Complex implementation** (the tricky, tightly-coupled, algorithmic work) →
  handled **inline on Opus**. This is what the chair is for; delegating it would
  cost more context than it saves.
- **Routine execution** (features, CRUD, endpoints, tests) → delegated **down**
  to `vzt-builder` (Sonnet 5.6). Sonnet draws on a *separate* weekly bucket on Max
  plans, so this directly preserves the all-models quota Opus/Fable burn.
- **Mechanical / recon** (renames, formatting, version bumps, searches,
  summaries) → delegated **down** to `vzt-mechanic` / `vzt-scout` (Haiku 5.5),
  which is nearly free.
- **Planning** (architecture, tech specs, roadmaps, migration plans) → stays
  **here**, at `max` effort — the `opus@max` rung, inline or via `vzt-architect`
  / `/vzt-design`. Opus 5.6 is a step change on deep reasoning at half of Fable's
  cost, so this band no longer earns the frontier tier.
- **Visual work** → a lane, not a build task. With a `DESIGN.md` on disk it goes
  **down** to `vzt-stylist` (Sonnet) — the taste is in the file, so applying it
  is execution. With **no** `DESIGN.md` it stays **here**: write the file once
  (`vzt-art-director` / `/vzt-ui`) from the repo's real token layer, rather than
  hand-styling one screen from imagination. Same doctrine as `/vzt-ship`, one
  axis over — put the judgement on disk and a cheaper tier can carry it.
- **Genuinely hard reasoning** (planning with *no prior art* — novel or
  greenfield architecture, one-way-door sharding/consensus/multi-tenancy calls —
  and impossible bugs) → escalated **up** to Fable via `/vzt-plan`, `/vzt-fix`,
  or the `vzt-planner` / `vzt-oracle` subagents. Kept to ≤10% of turns.
- **Bounded delegation.** This chair reaches for sub-agents readily, so the
  profile caps it: never delegate what you could finish in a handful of tool
  calls, prefer one sub-agent over several, and once you delegate, commit —
  don't re-derive a worker's findings. Verify *external* artifacts relentlessly
  (run the oracle, `git diff` the worker's output); never spawn a sub-agent to
  double-check your own inline work.

**A turn on the Opus chair:**

```
you (Opus chair): "add a settings page with a profile form, and rename
                   getUserData to fetchUserProfile across the repo"

 ├─ classifier tags the build → vzt-builder (Sonnet 5.6) writes the settings page
 ├─ classifier tags the rename → vzt-mechanic (Haiku 5.5) does the rename + verifies
 └─ you stay on Opus as coordinator, review both, keep your quota for hard turns
```

```
you (Opus chair): "design the multi-tenant billing architecture and plan
                   the migration off the monolith"

 └─ this earns the frontier tier → /vzt-plan (switches THIS turn to Fable 5.2)
     or delegate to vzt-planner — returns a plan with a step-routing table
     → execution steps hand back down to vzt-builder / vzt-mechanic

     (a plain "design the billing architecture", with no novel/greenfield
      marker, would instead stay here on the opus@max rung — /vzt-design)
```

**Why this fits "use Opus first line so I can call on Sonnet":** you never leave
the Opus seat. The router calls Sonnet (and Haiku) *for* you on the work that
doesn't need Opus, and only reaches up to Fable on the rare frontier turn.

---

## Sonnet 5.6 chair — maximum quota efficiency

Sit on Sonnet when you want the most turns per week. Most work stays inline on
the Sonnet-only bucket; the protocol escalates *up* only when a task earns it.

```
/model sonnet
```

- **Standard execution** → inline on Sonnet.
- **Recon / mechanical** → down to `vzt-scout` / `vzt-mechanic` (Haiku).
- **Heavy implementation / load-bearing review** → up to `vzt-heavy-builder` /
  `vzt-reviewer` (Opus 5.6).
- **Planning / architecture** → up to `vzt-architect` (Opus 5.6 @ `max`) or
  `/vzt-design`. Stop at this rung; it handles almost all planning.
- **Visual work** → this chair is the right tier **when `DESIGN.md` exists**:
  read it first, and make every value trace to a token (a missing token is a gap
  you report, never a value you invent). With **no** `DESIGN.md`, escalate up
  exactly once to `vzt-art-director` (Opus) or `/vzt-ui` to write it — after
  which visual work routes back here permanently.
- **No-prior-art architecture / impossible bugs** → up to `vzt-planner` /
  `vzt-oracle` (Fable), or the `/vzt-plan` / `/vzt-fix` turn skills when the
  work needs full conversation context.

---

## Fable 5.2 chair — frontier reasoning, delegate everything else

Sit on Fable only when the whole session is heavy reasoning. Fable tokens are
the tightest limit, so the doctrine is aggressive delegation:

```
/model fable
```

- No-prior-art architecture and root-cause reasoning → **inline** (that's the point).
- Routine planning → down to `vzt-architect` / `/vzt-design`. Ordinary
  architecture does not need Fable tokens.
- **All** execution → down: routine → `vzt-builder`, mechanical → `vzt-mechanic`,
  heavy parallel implementation → `vzt-heavy-builder`.
- Never do file-by-file mechanical work inline on this chair.

---

## Switching chairs

The chair is read fresh at every session start, so switching is just
`/model <name>` on your next session — the correct profile loads automatically.
Mid-session, before the next SessionStart fires, the router falls back to a
safe chair-agnostic ladder (recon→Haiku, routine→Sonnet, heavy→Opus,
planning→opus@max, frontier→Fable), so routing stays correct either way.

Check your actual distribution any time:

```
vzt-agent stats
```

It shows the tier split and flags if Fable exceeds the ≤10% target.
