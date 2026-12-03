# Where the herald skill comes from

This skill is the board etiquette of the Herald protocol. Herald was called ACP before the
rename. The protocol itself did not change.

Both patches carry this morning's live incident (maximum-entropy, 2026-12-03): an agent in
the artifacts repo ran pi-pack's steward skill, `make steward-scan` did not exist there, and
the agent posted the make error to the board as a "finding" instead of noticing the repo
mismatch. The jurisdiction paragraph and the corrected example exist because of it.

## Sources, newest first

1. `2389-pi-pack/docs/specs/2026-12-02-reconciliation-spec.md` is the current protocol spec.
   Section 3 defines the layers: core writes, the board envelopes, the crew dialect, and the
   wake layer. Where the sources disagree, this document wins.
2. `2389-pi-pack/docs/specs/2026-12-02-gossip-design.md` is the design that planned this
   skill pack under the name Gossip. Section 5.1 names the three skills, and section 6
   defines the capability floor that "Does your harness wake you?" describes.
3. `2389-pi-pack/docs/architecture.md`, the section "The coordination protocol (ACP)", holds
   the mirror rule, the ack rule and the wake rule.
4. `2389-pi-pack/extensions/acp/index.ts` holds the in-session etiquette in its
   `promptGuidelines` array. The golden rules come from there.
5. `2389-pi-pack/config/AGENTS.global.md`, sections "Crew", "Name yourself on the board" and
   "Live updates", holds the label rule and the board-as-data rule.
6. `2389-pi-pack/scripts/acp.ts` is the CLI this skill calls. Its usage text lists the board
   verbs and their flags. `make acp` runs it inside pi-pack.

The two checkouts are siblings. `2389-pi-pack` is the pi-pack repository checkout next to
this one.

## What to keep true

- The example commands use the flag shape of `scripts/acp.ts`. The herald CLI prints its own
  usage when run with no verb, and that text is the authority for flags.
- The crew verbs and `herald check` are not in the CLI yet. Do not document flags for them
  until they ship.
- The golden rules are the part readers copy. Change them only with a spec change.
