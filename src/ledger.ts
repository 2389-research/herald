/**
 * The per-session write ledger: the record a session keeps of its own artifact writes, so the
 * wake filter can tell "my edit" from "someone else's edit to a slug I watch" at SESSION level,
 * not login level.
 *
 * Ported from 2389-pi-pack: `scripts/lib/write-ledger.ts`, row format and matching logic
 * unchanged. Why a ledger at all: the host's `/home` only reports the writing LOGIN. All of one
 * machine's sessions share that login, so a journal entry can never say which session wrote. The
 * writing process is the only party that knows — so every write that goes through this CLI stamps
 * a row here, and the consuming session drops a journal entry only when its OWN ledger carries a
 * matching row. Everything else delivers (fail-open: a spurious wake is an annoyance, a lost wake
 * is a missed ask).
 *
 * Layout: one file per session, `<agentDir>/artifacts-writes/<sessionId>.jsonl`. One writer per
 * file is the house discipline (the doorbell journal works the same way); no locking needed.
 *
 * Stamp condition: a session id must be set (`sessionIdFromEnv`). With none, nothing stamps and
 * nothing is suppressed — the fail-open direction.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** One ledger row: the artifact written and the client clock at the write. */
export interface LedgerRow {
	slug: string;
	/** Client ISO timestamp taken at the moment the write succeeded. */
	at: string;
}

/**
 * How far a journal entry's host-side `last.at` may sit from the ledger's client timestamp and
 * still count as the same write: 10 s, measured in pi-pack on 2026-11-29 (client↔host skew ~38 ms,
 * a write lands in ~200 ms, the daemon re-diffs within 250 ms of the frame).
 *
 * Known limit (inherent to timestamp matching until the host ships per-writer identity): a
 * machine-mate's write to the same slug that lands INSIDE this window of my own ledgered write is
 * suppressed for my session — the fail-closed direction. The window is short enough that this is
 * rare; the fail-open default covers everything outside it.
 */
export const ECHO_WINDOW_MS = 10_000;

/** The ledger directory under the agent dir; one JSONL file per session id. */
export function ledgerDir(agentDir: string): string {
	return join(agentDir, "artifacts-writes");
}

export function ledgerPath(agentDir: string, sessionId: string): string {
	return join(ledgerDir(agentDir), `${sessionId}.jsonl`);
}

/** The session id to stamp under, or undefined when nothing may stamp. */
export function ledgerSessionId(sessionId?: string): string | undefined {
	return sessionId && sessionId.trim() ? sessionId.trim() : undefined;
}

/**
 * The session id a Herald command stamps and filters under: `HERALD_SESSION_ID`, or pi's
 * `PI_SESSION_ID` (Pi stamps it onto every tool child natively), so a machine that runs both
 * reads one ledger per session.
 */
export function sessionIdFromEnv(env: Record<string, string | undefined> = process.env): string | undefined {
	return ledgerSessionId(env.HERALD_SESSION_ID ?? env.PI_SESSION_ID);
}

/** Append one row. Fire-and-forget by design: a ledger failure must never fail the write. */
export function stampWrite(agentDir: string, sessionId: string, slug: string, now: Date): void {
	try {
		const row: LedgerRow = { slug, at: now.toISOString() };
		const path = ledgerPath(agentDir, sessionId);
		mkdirSync(ledgerDir(agentDir), { recursive: true });
		appendFileSync(path, `${JSON.stringify(row)}\n`);
	} catch {
		// A lost stamp means a possible self-echo wake later — annoying, never fatal.
	}
}

/** Parse one ledger line; torn or junk lines are skipped (the journal-reader pattern). */
export function parseLedgerLine(line: string): LedgerRow | undefined {
	try {
		const row = JSON.parse(line) as { slug?: unknown; at?: unknown };
		if (typeof row.slug !== "string" || typeof row.at !== "string") return undefined;
		const at = Date.parse(row.at);
		if (Number.isNaN(at)) return undefined;
		return { slug: row.slug, at: row.at };
	} catch {
		return undefined;
	}
}

/** The session's ledger rows for one slug, newest last. Missing file means no rows. */
export function ledgerRows(agentDir: string, sessionId: string, slug: string): LedgerRow[] {
	const path = ledgerPath(agentDir, sessionId);
	if (!existsSync(path)) return [];
	try {
		return readFileSync(path, "utf8")
			.split("\n")
			.filter((l) => l.trim().length > 0)
			.map(parseLedgerLine)
			.filter((r): r is LedgerRow => r !== undefined)
			.filter((r) => r.slug === slug);
	} catch {
		return [];
	}
}

/**
 * Whether this session's ledger contains a write to `slug` within `windowMs` of the journal
 * entry's host-side timestamp (`updatedAt`; falls back to the entry's journal time). Pure over
 * the rows: the caller reads them, so tests drive matching with fixtures and an injected clock.
 */
export function ledgerMatches(
	rows: LedgerRow[],
	updatedAt: string | undefined,
	fallbackAt: string,
	windowMs = ECHO_WINDOW_MS,
): boolean {
	const entryAt = Date.parse(updatedAt ?? fallbackAt);
	if (Number.isNaN(entryAt)) return false;
	return rows.some((row) => {
		const wroteAt = Date.parse(row.at);
		return !Number.isNaN(wroteAt) && Math.abs(entryAt - wroteAt) <= windowMs;
	});
}
