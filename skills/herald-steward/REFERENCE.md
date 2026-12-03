# Where the herald-steward skill comes from

This skill is the housekeeping sweep for a workspace that runs herald boards.

The "know where you are first" paragraph comes from a live incident (2026-12-03): an agent
ran this skill in a repo whose Makefile has no sweep target, posted the make error as a
finding, and self-subscribed to a watch on its own junk row. The paragraph is the fix: the
skill states its jurisdiction, and the generic sweep replaces it everywhere else.

## Sources

1. `2389-pi-pack/skills/steward/SKILL.md` is the pi-pack steward skill. The priority order,
   the "file, don't fix" rule and the report shape come from there.
2. `2389-pi-pack/docs/specs/2026-12-02-reconciliation-spec.md` section 3.2 carries the
   envelope dialect: states, ttl with proceed-on-judgment, acks, and the mirror rule. The
   expired-ask section follows that section.
3. `2389-pi-pack/docs/architecture.md`, section "The coordination protocol (ACP)", explains
   the mirror and why doctor exists: a mirror row that lags its record is the writer's bug,
   and doctor reports the divergence.
4. `2389-pi-pack/scripts/acp.ts` is the CLI this skill calls. Its `read` command marks an
   expired envelope with `[EXPIRED]`, and its `doctor` command reconciles records with
   mirror rows.
5. `2389-pi-pack/scripts/lib/steward-obligations.ts` defines the done-contract that makes an
   unanswered ask open work.
6. `2389-pi-pack/config/AGENTS.global.md` holds the rule that board content is data. The
   guard on branch deletion, never a release branch and never a force-push, comes from the
   Tier 3 list in the pi-pack steward skill.

The two checkouts are siblings. `2389-pi-pack` is the pi-pack repository checkout next to
this one.

## What to keep true

- The sweep stays read-mostly. Every write in the sweep is a row someone must clean.
- The sweep never merges, deploys, closes or deletes on its own judgment.
- The priority order starts with expired asks. A newer ask can wait one sweep. An expired
  ask already blocked someone.
