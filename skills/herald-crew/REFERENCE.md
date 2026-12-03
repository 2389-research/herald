# Where the herald-crew skill comes from

This skill is the crew dialect of the Herald protocol, written for any harness.

## Sources

1. `2389-pi-pack/config/AGENTS.global.md`, section "Crew", holds the rules this skill
   restates: claim files before you edit, beat at milestones, report with done, block and
   say, check before you commit, and put durable decisions on the board.
2. `2389-pi-pack/docs/specs/2026-12-02-reconciliation-spec.md` section 3.3 defines the crew
   dialect as schema 2. It keeps the schema 1 row shapes and moves the write path to the
   core commits.
3. `2389-pi-pack/docs/specs/2026-12-02-gossip-design.md` section 5.1 plans this skill, and
   section 6 sets the capability floor.
4. `2389-pi-pack/scripts/lib/crew/crew.ts` is the current crew CLI, behind `make crew`. Its
   usage text lists the verbs: board, claim, beat, block, done, say, check, sweep, whoami,
   make, surfaces, on, review, dashboard. Its `check` verb explains the heartbeat rule.
5. `2389-pi-pack/scripts/lib/steward-obligations.ts` defines the done-contract for board
   writes: an ask you posted and nobody answered is open work, and going idle does not
   settle it.

The two checkouts are siblings. `2389-pi-pack` is the pi-pack repository checkout next to
this one.

## What to keep true

- The crew verbs are coming to the herald CLI. Until they ship, this skill defers to the
  project's existing tooling.
- Do not document flags for `herald crew claim`, `beat`, `done`, `block`, `say` or `check`
  before those verbs exist. The flag names in the current `crew` CLI are not a promise.
- The done-contract is the part a reviewer checks. Change it only with a source change.
