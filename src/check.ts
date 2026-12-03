/**
 * `herald check`: what moved on my boards since the last check — the turn-boundary wake.
 *
 * Ported from 2389-pi-pack: `extensions/acp-wake/` — `core.ts` holds the filter (now `wake.ts`),
 * and `index.ts` holds the journal tail this file ports. The pi extension stays the real-time
 * layer for pi sessions (it wakes an idle session and steers a busy one); this verb is for every
 * other harness, which has no timer and must ask at a boundary instead.
 *
 * One process per turn, so the journal bookmark lives in a state file rather than in memory, and
 * pi-pack's in-memory per-slug cooldown has no window to enforce here: every entry found is
 * delivered, once (see `coalesceBySlug`).
 *
 * Offline by design: the journal is a local file, and a verb that runs at every turn boundary must
 * never wait on the network. Exit code 0 for "no news" — a quiet board is not an error.
 */

import { open as fsOpen, stat as fsStat } from "node:fs/promises";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ledgerMatches, ledgerRows } from "./ledger.ts";
import { agentDir, journalPath, stateDir } from "./paths.ts";
import { parseLine, relevantEntries, summarize, type JournalEntry } from "./wake.ts";

/**
 * The pointer every delivery ends with. pi-pack appends it to the summarize line; a turn-boundary
 * verb gives it a line of its own, so a harness can pass the whole block through unformatted.
 */
export const READ_FIRST_LINE = "read the current state before acting on it.";

/** Where this verb reads and writes: the journal, the bookmark, and this session's write ledger. */
export interface CheckPaths {
	journalPath: string;
	/** The bookmark file: `{"offset": N}`, the journal byte the last check stopped at. */
	statePath: string;
	/** The agent directory this session's write ledger lives under (`artifacts-writes/<id>.jsonl`). */
	agentDirPath: string;
}

export function checkPaths(env: Record<string, string | undefined> = process.env): CheckPaths {
	return {
		journalPath: journalPath(env),
		statePath: join(stateDir(env), "check-state.json"),
		agentDirPath: agentDir(env),
	};
}

/** The bookmark's shape. Junk (a half-written file, a hand edit) reads as "no bookmark". */
function readBookmark(path: string): number | undefined {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { offset?: unknown };
		const offset = parsed.offset;
		return typeof offset === "number" && Number.isFinite(offset) && offset >= 0 ? offset : undefined;
	} catch {
		return undefined;
	}
}

function writeBookmark(path: string, offset: number): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify({ offset })}\n`);
}

/** The journal's current size: where a first check starts, because history is not news. */
async function journalEnd(path: string): Promise<number> {
	try {
		return (await fsStat(path)).size;
	} catch {
		return 0;
	}
}

/** Read the journal from a byte offset; answers the entries and the offset to resume from. */
export async function tailJournal(path: string, from: number): Promise<{ entries: JournalEntry[]; next: number }> {
	let stat;
	try {
		stat = await fsStat(path);
	} catch {
		// No journal yet (no daemon on this machine): nothing to deliver, and the bookmark stays put.
		return { entries: [], next: from };
	}
	if (stat.size < from) return { entries: [], next: 0 }; // truncated (re-baseline); start over
	if (stat.size === from) return { entries: [], next: from };
	const handle = await fsOpen(path, "r");
	try {
		const buf = Buffer.alloc(stat.size - from);
		await handle.read(buf, 0, buf.length, from);
		const text = buf.toString("utf8");
		// A torn tail line (no newline yet: another process is mid-write) waits for the next check.
		const complete = text.endsWith("\n") ? text : text.slice(0, text.lastIndexOf("\n") + 1);
		const consumed = Buffer.byteLength(complete, "utf8");
		const entries = complete
			.split("\n")
			.filter((l) => l.trim().length > 0)
			.map(parseLine)
			.filter((e): e is JournalEntry => e !== undefined);
		return { entries, next: from + consumed };
	} finally {
		await handle.close();
	}
}

export interface CheckOptions {
	/** The slugs this session watches: the repeatable `--board`. Empty means "watch nothing". */
	boards: string[];
	/** `--all`: deliver every journal entry — no subscription filter, no echo suppression. */
	all?: boolean;
	/** The session id whose write ledger proves a write was this session's own echo. */
	sessionId?: string;
	paths: CheckPaths;
}

export interface CheckResult {
	/** The entries delivered this check, after filtering. */
	entries: JournalEntry[];
	/**
	 * What the harness prints: one line per delivered entry in pi-pack's summarize format, then the
	 * read-first pointer. Empty when there is no news.
	 */
	lines: string[];
	/** The journal offset this check resumed from, and the one it stopped at. */
	from: number;
	next: number;
}

/**
 * Read the journal past the bookmark, deliver what the filter keeps, advance the bookmark.
 *
 * The filter is pi-pack's: the slug must be watched (`--board`), and a write is dropped only when
 * this session's ledger holds a matching row near the change's timestamp. A first check on a
 * machine baselines at the journal's end — the history already written is not news, and
 * `herald read` is how a session sees state.
 */
export async function check(options: CheckOptions): Promise<CheckResult> {
	const { paths } = options;
	const from = readBookmark(paths.statePath) ?? (await journalEnd(paths.journalPath));
	const { entries, next } = await tailJournal(paths.journalPath, from);
	const delivered = options.all
		? entries
		: relevantEntries(entries, {
				watched: new Set(options.boards),
				ownWrite: ownWriteMatcher(paths.agentDirPath, options.sessionId),
			});
	writeBookmark(paths.statePath, next);
	const lines = delivered.map((entry) => summarize([entry]));
	if (lines.length > 0) lines.push(READ_FIRST_LINE);
	return { entries: delivered, lines, from, next };
}

/** Whether THIS session's ledger carries a write to `slug` near the entry's timestamp. */
function ownWriteMatcher(
	agentDirPath: string,
	sessionId: string | undefined,
): (slug: string, updatedAt: string | undefined, fallbackAt: string) => boolean {
	if (!sessionId) return () => false; // no ledger, no proof: fail open (deliver)
	return (slug, updatedAt, fallbackAt) => {
		const rows = ledgerRows(agentDirPath, sessionId, slug);
		if (rows.length === 0) return false;
		return ledgerMatches(rows, updatedAt, fallbackAt);
	};
}
