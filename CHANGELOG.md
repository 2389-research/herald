# Changelog

## Unreleased (v0.3.0)

### Added

- **`herald setup`**: the interactive front door. Four steps — host, label, harness discovery,
  hook offer — each skippable, every prompt answerable by a flag. It discovers the agent
  harnesses installed on this machine (Claude Code, Codex, pi, Cursor), copies the three skill
  folders into each one's discovery path (pi skipped: pi-pack ships the same skills and keeps
  them current; Codex gets folder copies only — registration in its config.toml is not
  performed, so verify the skills appear in Codex's own skill list), and offers the Claude
  Code Stop hook with `acp-board` as the default board. The hook question defaults to "no" —
  `~/.claude/settings.json` is another tool's shared state, so only an explicit `--hook`
  installs it; on a machine with no Claude Code the offer is skipped with a printed reason.
  `--yes` answers every question with its default; a missing flag with no human to answer is a
  clean error that names the flag, never a hang.
- **`herald label`**: shows how the label in this directory resolves (flag, env, this
  project's config section, the machine default — each layer named) and sets either layer.
  `herald label <name>` writes `[project.<dir>]`; `--machine` writes the machine default.
- **Per-project labels**: the config file gains `[project.<name>]` sections carrying one
  `label` key each, between the environment and the machine default in precedence. `herald
  doctor`'s identity section now names where the label came from.
- `herald doctor` names the harnesses it finds and whether herald's skills landed in them.

### Changed

- The config file's parser and writer carry the project sections; unknown keys are still
  refused with a line number, and a section header with no label under it is dropped rather
  than read as an empty label. A project key outside the encoder's image (`[project.my repo]`)
  is refused with the fix named, not stored as a section that matches no directory.

### Fixed

Found by the five-seat v0.3 council review; every claim passed cross-exam unanimously.

- `herald label --machine <name>` — the README's documented form — wrote nothing and exited 0.
  The valued flag now sets the machine default; a positional name alongside it is refused.
- Bare `--yes` installed the claude-code Stop hook with no explicit `--hook`. The hook
  question's default is now "no" for everyone (interactive bare-Enter included); only an
  explicit `--hook` edits `~/.claude/settings.json`.
- The hook offer fired on machines with no Claude Code and created `~/.claude` from nothing.
  It is now skipped with a printed reason; an explicit `--hook` stays authoritative.
- Setup never wrote `machine`, so fresh users saw `machine unset` on every write. Setup now
  writes it the way `init` does (env, file, hostname).
- A project-derived label could be stamped onto the machine default, leaking a repo's name
  into every other directory's identity. Scope now follows the candidate's provenance, the
  receipt names the layer it wrote, and the receipt prints the resolved identity instead of
  the word "undefined".
- Setup prompts printed twice in a real terminal.
- Setup checks the registry for a label collision and warns (never refuses); the check the
  docs promised now exists, in setup only — `herald label` stays offline.

## v0.2.0 (2026-12-04)

### Added

- **`herald check` is real**: the wake filter ported from pi-pack's acp-wake — journal tail
  with a persisted bookmark, `--board` subscriptions, echo suppression via the session write
  ledger (every write verb stamps it), cooldown folding, addressed-to-me detection. Verified
  live: a write by one identity delivers to another agent's check; the writer's own echo is
  suppressed.
- **`herald init`**: writes `~/.config/2389/herald/config.toml` (three keys: host, label,
  machine). Precedence everywhere: flag > env > file > derived. Non-interactive; refuses to
  invent a host or label; `--force` keeps values the environment does not override.
- **`herald hook install claude-code --board <slug>`**: a Claude Code Stop hook that runs
  `herald check` at every turn boundary and answers with the wake as hook feedback
  (`{"decision":"block","reason":"ACP wake: ..."}`), silent when the subscribed boards are
  quiet. Requires at least one `--board`. `hook uninstall` and `hook list` included.
- `herald doctor` reads the doorbell journal's tail for liveness, not the log mtime (a healthy
  quiet daemon looked stale for 25 hours — the log only gains lines on reconnects).
- `herald init`: writes `~/.config/2389/herald/config.toml` from the environment, so a shell can stop
  exporting variables. It asks no questions (headless-safe), derives `machine` from this host's name
  when nothing names one, and refuses to overwrite an existing file without `--force`. A flag wins
  over an environment variable, which wins over the file, which wins over a derived value; `--host`,
  `--label` and `--machine` are new and are never written to the file.
- `src/config-file.ts`: the config file's reader and writer, hand-rolled because the file is three flat
  keys and no dependency belongs in that gap. A section, an array, a bare value or a key set twice is
  refused with the line number.
- `herald hook install claude-code --board <slug>` / `uninstall` / `list`: the turn-boundary wake
  floor for a harness with no timer. The install writes a wrapper at
  `~/.config/2389/herald/hooks/claude-code-stop.sh` that runs `herald check` for the boards named and
  answers a Claude Code Stop hook with `{"decision":"block","reason":"ACP wake: …"}`; no news
  prints nothing. It adds exactly one `Stop` entry to `~/.claude/settings.json` (read-modify-write,
  refusing a file it cannot parse) and uninstall removes exactly that entry. At least one `--board` is
  required: a hook that watches nothing would never speak.

- `herald check`: what changed on your boards since the last check. It is the wake layer for
  every harness that is not pi: one line per change in pi-pack's wake format, then a line that
  says to read the board before acting. `--board <slug>` repeats (each name is a subscription),
  and `--all` bypasses the filter. A quiet board prints nothing and exits 0, so a hook can call
  it every turn. It reads local files only: no host, no network.
- `src/wake.ts`: the wake filter, ported from pi-pack's `extensions/acp-wake/core.ts` with the
  same names and semantics — `relevantEntries`, `summarize`, `wakeDecision`, `coalesceBySlug`,
  `addressedToMe`, `WAKE_COOLDOWN_MS` and `parseLine`.
- `src/ledger.ts`: the per-session write ledger, ported from pi-pack's
  `scripts/lib/write-ledger.ts` (row format and 10 s echo window unchanged). Every board write
  now stamps a row, so `herald check` drops this session's own echo and delivers a machine-mate's
  change. `HERALD_SESSION_ID` names the session; `PI_SESSION_ID` is read as the fallback. With
  neither set nothing is suppressed, which is the fail-open direction.
- `src/paths.ts`: one resolver for the agent directory and the journal, so `doctor` and `check`
  cannot read two different files. The bookmark is state, not configuration:
  `~/.config/2389/herald/check-state.json` (`$XDG_CONFIG_HOME` is honored).

### Fixed

- `herald doctor`'s doorbell line and its path helper now share `journalPath`, and the helper's
  stale name is gone: it returned the journal while being called a log path. Three tests that
  still named `daemon.log` or the old helper now pass.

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
  `acp-wake` logic is ported. (Replaced in Unreleased.)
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
