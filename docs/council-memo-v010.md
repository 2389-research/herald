# Council memo: Herald v0.1.0 scope

Decision made by a 2-seat council (oracle, forked context; reviewer, normal context),
2 passes, run ids: pass 1 = 6797ca70 + 02c9d6be, pass 2 = 05363dcd + 47aaf595.
Question: what ships in Herald v0.1.0, in what order, what is deferred.

## Recommendation

**v0.1.0 = "verbs, skills, and a front door", gated on release blockers.**

### Block first (nothing ships until these pass)

1. `bin` points at `./src/cli.ts` — Node 22.19 cannot execute .ts; a global install dies.
   Build to `dist/` (or a type-stripping shebang; builder's choice, decision owed).
2. `files[]` omits `skills/` — the package would publish without its own skill folders.
3. Add the LICENSE file (package.json claims MIT).
4. Fix the two wrong teaching examples: README's `ask <board-slug>` and SKILL.md's
   recipient-less ask. Both places a new user learns from are wrong in different ways.

### Ship in v0.1.0

1. **Doctor as front door** — both advisors ranked it #1. Answers "am I set up?" in one
   command: host reachable, resolved identity (the actual from string), daemon status,
   visible boards. Assembles from existing whoami + readConfig.
2. **Identity warning at first write** — warn on stderr when no label is set AND when
   machine is unset (the reviewer's pass-2 finding: `label@project@hostname` from a bare
   shell splits mirror attribution and routes mail to an inbox no session reads; the
   warning makes it non-silent, one env var + doctor/backfill repairs it). Never prompt.
3. **`herald help <verb>` + relative ttl durations** (`2h`, `3d` — converted at compose
   time; the reviewer's P2 finding: bad ttls currently post cells that fail parse on read).
   Defer natural-language ttls ("tomorrow") — timezone guessing.
4. **Test the untested verbs + host timeout** — 11 verbs have zero tests (the P1-retracted
   incident shows where untested code rots); fetch has no abort/timeout (hung host hangs
   the CLI; violates the ~90s house rule).
5. **Skills into pi-pack** — separate additive PR, independent of the herald publish.

### Defer, with reasons

- **herald init + config file** → v0.2. CONVERGED in pass 2: the reviewer conceded (config
  is one pure function; retrofit is additive, not a migration), the oracle held with a
  ruling: init gates *cross-harness* onboarding, and the pi-pack fleet already works via
  env fallbacks. Shape decided NOW to keep the later file additive: precedence
  flag > env > file > derived; path `~/.config/2389/herald/config.toml` (verified
  convention); three keys, no sections; documented in v0.1.0.
- **Wake parity / hook installer** → until the real acp-wake filter is ported. The stub
  returns "nothing new" unconditionally; shipping a hook installer on it manufactures
  false confidence — the same failure shape as the week's incident. When a real Claude
  Code user needs wake, this jumps the queue WITH the real port, never the stub.
- **Shared subscriptions** → pre-empts the reconciliation sign-off (who owns subscription
  state). A config file unblocks storage, not ownership.

### Defects fixed in passing (reviewer findings)

- P1 inbox seen-key: RETRACTED after re-read (faithful port of field-tested semantics);
  residual P2: add `--seen` recovery flag later.
- P2 `read --since` with `--state answered` filters out everything (hardcoded `open.`
  prefix) — fix in v0.1.0, cheap.
- P2 ttl validation at compose — covered by #3 above.

## Owner decisions

- Bin strategy (dist build vs type-stripping shebang): builder's choice; affects repo
  layout and the release checklist. Owed before publish.
- Whether a real Claude Code user attempting Herald before v0.1.0 ships jumps the wake
  queue: Clint's call when it happens.

## Confidence and what would change it

High. Would change if: a cross-harness user shows up before ship (wake jumps queue);
the reconciliation sign-off lands mid-build (shared subscriptions re-opens); the artifacts
crew answers the CAS ask (orthogonal to scope, affects Core later, not v0.1).

## Rejected feedback

- Reviewer's "init unblocks subscriptions" — half-true (storage yes, ownership no;
  ownership is the reconciliation question).
- Oracle's original "wait for users to shape the format" — self-corrected in pass 2:
  users cannot shape a format they cannot reach without init; the ruling is
  shape-now/ship-later.
