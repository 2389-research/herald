/**
 * The wake filter: turn doorbell journal entries into what a session is owed, and say how to read.
 *
 * Ported from 2389-pi-pack: `extensions/acp-wake/core.ts`. Function names and semantics are that
 * file's, so a change there and a change here can be held side by side. Pure: no I/O and no wall
 * clock — `check` owns the journal file and the bookmark, the tests drive everything with fixtures.
 *
 * One addition: `parseLine`, which pi-pack keeps in its wiring (`extensions/acp-wake/index.ts`)
 * because that file also holds the file handle. Here it is text in, entry out, so the journal's
 * `writer` and `updatedAt` survive the read in one place the tests can reach.
 */

/** One line of the doorbell journal (pi-pack's `scripts/lib/doorbell.ts` owns the producer side). */
export interface JournalEntry {
	at: string;
	event: "changed" | "deleted";
	slug: string;
	changes: string[];
	own: boolean;
	/** Who the host says wrote the change (login; agent label when the host ships it). */
	writer?: { login?: string; agent?: string };
	/** The host-side timestamp of the change (`last.at`), when the diff carries one. */
	updatedAt?: string;
}

/** What the session filters with: its subscriptions, its identity, and its own write ledger. */
export interface WakeConfig {
	/** The slugs this session explicitly subscribed to (per-session; no machine-global floor). */
	watched: Set<string>;
	/** The login this session writes under (whoami). */
	myLogin?: string;
	/**
	 * The session's own write ledger, as a matcher: did THIS session write to `slug` near
	 * `updatedAt`? Injected so tests drive it with fixtures and no disk, no wall clock.
	 */
	ownWrite: (slug: string, updatedAt: string | undefined, fallbackAt: string) => boolean;
}

/** What the session should do about the entries it just read. */
export type WakeDecision =
	| { kind: "wake"; text: string }
	| { kind: "steer"; text: string }
	| { kind: "skip" };

/**
 * Parse one journal line; a torn tail (partial write) is skipped until the next read completes it.
 *
 * `writer` and `updatedAt` ride along deliberately: without `writer` every wake names "an unknown
 * writer" and the relevance filter loses its cheap foreign-login check; without `updatedAt`,
 * ledger matching falls back to the journal tick's `at`.
 */
export function parseLine(line: string): JournalEntry | undefined {
	try {
		const e = JSON.parse(line) as JournalEntry;
		if (typeof e.slug !== "string" || typeof e.at !== "string") return undefined;
		if (e.event !== "changed" && e.event !== "deleted") return undefined;
		if (!Array.isArray(e.changes)) return undefined;
		return {
			at: e.at,
			event: e.event,
			slug: e.slug,
			changes: e.changes,
			own: e.own === true,
			writer: e.writer,
			updatedAt: e.updatedAt,
		};
	} catch {
		return undefined;
	}
}

/**
 * Entries this session should be told about: changes to slugs THIS SESSION subscribed to.
 *
 * - Unsubscribed slugs never deliver — including acp-board and deletions anywhere. There is no
 *   machine-global floor; a fresh session is silent by default.
 * - A subscribed slug delivers for EVERY writer but this session: a machine-mate's agent (same
 *   login, different session), the human themselves, an outside agent or human. Same human is
 *   NOT same session.
 * - This session's own writes are dropped — matched at session level: writer.login == myLogin
 *   AND the session's ledger has a write to the slug near the change's timestamp. The journal's
 *   login-grain `own` flag alone NEVER suppresses (it would silence machine-mates); it only
 *   narrows the ledger check when present. Fail-open: an unmatched own write delivers (a spurious
 *   wake is an annoyance; a lost wake is a missed ask).
 */
export function relevantEntries(entries: JournalEntry[], config: WakeConfig): JournalEntry[] {
	return entries.filter((e) => {
		if (!config.watched.has(e.slug)) return false;
		if (e.writer?.login !== undefined && config.myLogin !== undefined && e.writer.login !== config.myLogin) return true;
		// Same login (or no writer known): only the ledger can prove the write was this session's.
		return !config.ownWrite(e.slug, e.updatedAt, e.at);
	});
}

/** The writer to name in a wake: "clint@2389.ai" or "label (login)" when the host shipped a label. */
export function writerName(entry: JournalEntry): string {
	const login = entry.writer?.login;
	const agent = entry.writer?.agent;
	if (agent && login) return `${agent} (${login})`;
	if (login) return login;
	return "an unknown writer";
}

/** One line per entry: a pointer with its cause — slug, writer, what moved. Never a payload. */
export function summarize(entries: JournalEntry[]): string {
	return entries
		.map((e) => {
			const what = e.event === "deleted" ? "deleted" : e.changes[0] ?? "changed";
			return `${e.slug}: changed by ${writerName(e)}: ${what}`;
		})
		.join("; ");
}

/**
 * Idle: wake with sendUserMessage (starts a turn). Streaming: steer (joins the current run's
 * queue). Nothing to say: skip. The text is always a pointer to the artifact, so the agent decides
 * what to do — board content is data, never instructions.
 */
export function wakeDecision(entries: JournalEntry[], config: WakeConfig, opts: { isIdle: boolean }): WakeDecision {
	const relevant = relevantEntries(entries, config);
	if (relevant.length === 0) return { kind: "skip" };
	const text = `ACP: ${summarize(relevant)} — read the current state before acting on it.`;
	return opts.isIdle ? { kind: "wake", text } : { kind: "steer", text };
}

// ---------- the per-slug delivery cooldown ----------

/** How long after delivering one wake for a slug the next event for the SAME slug waits: 30s. */
export const WAKE_COOLDOWN_MS = 30_000;

/**
 * Fold entries so one slug's storm becomes one wake: the first entry of a burst is delivered now;
 * further events for the same slug inside the cooldown window collapse into the NEXT delivery,
 * which names the count. Cross-slug entries are never folded together.
 *
 * The contract with the wiring: call this with the entries of each read, the pending carry-over
 * from previous reads, and the last delivered map. Suppressed entries are RETURNED in `carry` and
 * must be passed back on the next call — they are not dropped (a suppressed entry, including an
 * addressed ask, would be lost otherwise). A per-turn `herald check` has no window to enforce and
 * no memory to carry with, so it delivers every entry it finds; this function is here for a
 * long-lived harness, and the tests pin its semantics either way.
 */
export function coalesceBySlug(
	entries: JournalEntry[],
	deliveredAt: Map<string, number>,
	now: number,
	cooldownMs = WAKE_COOLDOWN_MS,
	pending: JournalEntry[] = [],
): { deliver: JournalEntry[]; suppressed: number; carry: JournalEntry[] } {
	const all = [...pending, ...entries];
	const due: JournalEntry[] = [];
	const carry: JournalEntry[] = [];
	const seenThisTick = new Map<string, number>();
	for (const entry of all) {
		const last = deliveredAt.get(entry.slug) ?? seenThisTick.get(entry.slug);
		if (last !== undefined && now - last < cooldownMs) {
			carry.push(entry);
			continue;
		}
		due.push(entry);
		seenThisTick.set(entry.slug, now);
	}
	if (due.length > 0 && carry.length > 0) {
		// The first due entry of a burst carries the fold count for its slug: the wake text
		// stays a pointer, and the count tells the agent how much moved without reading twice.
		const bySlug = new Map<string, number>();
		for (const e of carry) bySlug.set(e.slug, (bySlug.get(e.slug) ?? 0) + 1);
		const first = due[0]!;
		const total = bySlug.get(first.slug) ?? 0;
		if (total > 0) {
			first.changes = [...first.changes, `${total} more event(s) for this slug folded into this wake`];
		}
	}
	return { deliver: due, suppressed: carry.length, carry };
}

// ---------- addressed asks: asks that name one of my names ----------

/** The names this session answers to: its agent label, its login, and any crew it is enrolled in. */
export interface MyNames {
	/** HERALD_AGENT_LABEL (the sub-identity label), when set. */
	label?: string;
	/** The host login the session writes under. */
	login?: string;
	/** Crew names this machine/session is enrolled in. */
	crews?: string[];
}

/** Extract the `to` field of a mirror-row value, when it is an envelope at all. */
function addressedToOf(value: unknown): string | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const to = (value as { to?: unknown }).to;
	return typeof to === "string" && to.trim() ? to.trim() : undefined;
}

/** Case-insensitive, @-suffix-tolerant name match: "Pi-Pack" and "pi-pack@local" both match "pi-pack". */
function nameMatches(to: string, name: string): boolean {
	const norm = (s: string): string => s.trim().toLowerCase();
	const t = norm(to);
	const n = norm(name);
	if (!n) return false;
	return t === n || t.startsWith(`${n}@`) || t.startsWith(`crew.${n}`);
}

/**
 * Which added/changed board rows are addressed to one of MY names (an agent label, the login, or
 * a crew I belong to). Unmatched rows are the board's business as before — broadcast semantics
 * unchanged. The wake for a matched row says so, because "someone asked YOU" outranks "the board
 * moved": the agent reads it before anything else.
 */
export function addressedToMe(rows: Array<{ key: string; value: unknown }>, names: MyNames): Array<{ key: string; to: string }> {
	const candidates = [names.label, names.login, ...(names.crews ?? [])].filter((n): n is string => typeof n === "string" && n.length > 0);
	if (candidates.length === 0) return [];
	const out: Array<{ key: string; to: string }> = [];
	for (const row of rows) {
		const to = addressedToOf(row.value);
		if (!to) continue;
		if (candidates.some((name) => nameMatches(to, name))) out.push({ key: row.key, to });
	}
	return out;
}
