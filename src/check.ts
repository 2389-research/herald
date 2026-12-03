/**
 * Herald's wake filter — a stub for now.
 *
 * TODO: port the logic from 2389-pi-pack's `extensions/acp-wake/core.ts`. That file holds the
 * four decisions this verb needs: `relevantEntries` (which journal entries this session is owed,
 * dropping its own writes), `summarize` (one pointer line per entry, never the content),
 * `wakeDecision` (wake an idle session, steer a busy one, or skip) and `coalesceBySlug` (fold a
 * burst into one delivery and carry the rest to the next tick). The journal itself comes from
 * the doorbell daemon, which the wake layer ships later.
 *
 * Until then `check` answers "nothing to deliver", so a harness that calls it every turn reads
 * the board instead of waking on it.
 */

export interface CheckOptions {
	/** The slugs this session subscribed to. Unused until the port: every board is silent. */
	watched?: string[];
	/** This session's identity, for dropping its own writes. Unused until the port. */
	identity?: string;
}

export interface CheckResult {
	/** The entries to deliver this tick. Empty until the port: nothing wakes a session yet. */
	deliver: [];
}

/** Read the wake journal at `journalPath` and answer what to deliver now. Always empty for now. */
export function check(journalPath: string, options: CheckOptions = {}): CheckResult {
	void journalPath;
	void options;
	return { deliver: [] };
}
