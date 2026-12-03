# Changelog

## v0.1.0 (2026-12-03)

### Added

- The `herald` package scaffold: package metadata, a strict typecheck and an offline test
  suite, wired as `make check`.
- The board verbs, ported from pi-pack's `scripts/acp.ts`: `read`, `ask`, `request`, `answer`,
  `decision`, `announce`, `ack`, `state`, `mirror`, `expire`, `doctor`, `backfill`, `register`,
  `who`, `inbox-init`, `inbox` and `send`.
- `src/core.ts`: the envelope codec, the default board shape and the `label@project@machine`
  identity grammar.
- `src/host.ts`: a minimal artifact-host client for the calls the verbs make.
- `src/config.ts`: `HERALD_HOST_URL`, `HERALD_AGENT_LABEL` and `HERALD_MACHINE`, each falling
  back to the pi-pack variable of the same meaning.
- `src/check.ts`: a stub wake filter, returning `{ deliver: [] }` until the pi-pack
  `acp-wake` logic is ported.
- `make build`: compiles `src/` to `dist/` and links `herald` into `node_modules/.bin`.
  `bin` runs `dist/cli.js`, because Node refuses to strip types under `node_modules`, so a
  globally installed `herald` used to die before it printed anything. `make check` builds first.
- `LICENSE`: MIT, 2389 Research.
- The published package ships `dist/`, `skills/`, `README.md`, `LICENSE` and `CHANGELOG.md`.
- `herald doctor` is the front door. It answers "am I set up?" before it reconciles anything:
  whether the host URL is set and answers (each host call is capped at 10 s, so doctor never
  hangs), the exact `from` string a write would carry, a warning when the label or the machine
  is unset, the doorbell daemon's log age, and the boards this login can see. Every section
  degrades to a line offline: no host URL, an unreachable host and a missing daemon are all
  answers, not errors, and doctor exits 0 without a host.
- `herald help [<verb>]`: one verb's usage line, or the whole list, from the single map the
  usage text is built from.
- A write warns once on stderr when the session has no `HERALD_AGENT_LABEL` and when it has no
  `HERALD_MACHINE`, naming the identity that write would carry. It never prompts and never
  blocks: the warning is the fix signal, and one env var silences it.

### Fixed

- `--ttl` takes a relative duration (`45m`, `2h`, `3d`) and composes it to the absolute deadline
  it names, so a reader never has to guess when the clock started. A ttl that leads with a digit
  and is neither a duration nor an ISO timestamp (`2x`, `4`) is refused at compose time instead
  of stored as a string no deadline can be read from.
- `read --since` compared every row against a hardcoded `open.` key, so `--state answered
  --since <iso>` hid every answered row. The comparison now drops each row's own state
  prefix, which also lets `--state all --since <iso>` filter.
- The `ask` examples in README.md and `skills/herald/SKILL.md` were wrong in two ways: one
  passed a board slug as the recipient, the other named no recipient at all. Both read
  `herald ask <to> <body> --ttl <iso>` now.

### Compatibility

- The wire format is unchanged from pi-pack: envelopes keep `acp: 1` and the same fields, and
  mirror rows keep the `<state>.<id>` key. A board written by either CLI reads in the other.
