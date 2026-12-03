/**
 * The dot-separated store keys Herald writes. One place, because a key shape is a wire contract:
 * the mirror rows a reader scans, the registry rows a peer finds, and the inbox rows a delivery
 * leaves behind all have to match what pi-pack writes today.
 *
 * Ported from 2389-pi-pack: `scripts/acp.ts` (the `<state>.<id>` mirror key),
 * `scripts/lib/acp-registry.ts` (registry slug, collection and key shapes) and
 * `scripts/lib/acp-inbox.ts` (inbox slug, row keys, seen ledger).
 */

import type { AcpState } from "./core.ts";

// ---------- the board's feed ----------

/**
 * The mirror key for one envelope: `<state>.<id>`. The feed is the board's read surface for a
 * watcher, so a state move has to move this key in the same breath (§8: one writer, two surfaces).
 */
export function mirrorKey(state: AcpState, id: string): string {
	return `${state}.${id}`;
}

// ---------- the registry ----------

export const REGISTRY_SLUG = "acp-registry";
export const REGISTRY_COLLECTION = "registry";

/** Store keys allow [A-Za-z0-9@+._:-]; anything else becomes a dash. */
export function sanitize(part: string): string {
	return part.replace(/[^A-Za-z0-9@+._:-]/g, "-");
}

/** One agent's descriptor: `agent.<identity>`. */
export function agentKey(identity: string): string {
	return `agent.${sanitize(identity)}`;
}

/** An identity's owner record: `own.<identity>`. */
export function ownerKey(identity: string): string {
	return `own.${sanitize(identity)}`;
}

/** Who serves a role: `role.<role>.<identity>`. */
export function roleKey(role: string, identity: string): string {
	return `role.${sanitize(role)}.${sanitize(identity)}`;
}

/** One tag an agent claims: `tag.<tag>.<identity>`. */
export function tagKey(tag: string, identity: string): string {
	return `tag.${sanitize(tag)}.${sanitize(identity)}`;
}

/** One capability an agent claims: `cap.<capability>.<identity>`. */
export function capKey(capability: string, identity: string): string {
	return `cap.${sanitize(capability)}.${sanitize(identity)}`;
}

/** A crew record: `crew.<name>`. */
export function crewKey(name: string): string {
	return `crew.${sanitize(name)}`;
}

/** One crew membership row: `crewmember.<crew>.<identity>`. */
export function crewMemberKey(crew: string, identity: string): string {
	return `crewmember.${sanitize(crew)}.${sanitize(identity)}`;
}

// ---------- the inbox ----------

export const INBOX_SLUG = "acp-inbox";

/** The collection name for an address's inbox: the address itself, unsanitized. */
export function inboxKey(address: string): string {
	return address;
}

/**
 * One send's row key: `<UTC stamp>.<4 random chars>`. Keys sort in write order, so a reader sees a
 * delivery in the order it landed. `now` is injected: no clock inside.
 */
export function messageKeyStamp(now: Date): string {
	const stamp = now.toISOString().replace(/[-:T]/g, "").slice(0, 14);
	const rand = Math.random().toString(36).slice(2, 6);
	return `${stamp}.${rand}`;
}

/** The seen-ledger key for one inbox row: `seen.<collection>.<row key>`. */
export function seenKeyFor(collection: string, rowKey: string): string {
	return `seen.${collection}.${rowKey}`;
}

/** The per-address inbox artifact: one restricted artifact per address, because grants are per artifact. */
export function privateInboxSlug(identity: string): string {
	return `acp-inbox-${sanitizeIdentity(identity)}`;
}

/**
 * A slug-safe identity: lowercase, [a-z0-9-], collapsed dashes. INJECTIVE, because two agents must
 * never share an inbox: a plain "squash non-alphanumerics to -" maps `clint+foreman.2` and
 * `clint+foreman-2` to the same slug, which would merge two agents' mailboxes. Hyphens double,
 * dots become `-d`, the sub-identity separator `+` becomes `-plus-`.
 */
export function sanitizeIdentity(identity: string): string {
	return (
		identity
			.toLowerCase()
			.replace(/@.*$/, "")
			.replace(/-/g, "--")
			.replace(/\./g, "-d")
			.replace(/\+/g, "-plus-")
			.replace(/[^a-z0-9-]/g, "")
			.replace(/^-+|-+$/g, "")
			.slice(0, 40) || "anon"
	);
}

/** The registry key that announces an address's private inbox: `inbox.<slug-safe identity>`. */
export function inboxRecordKey(identity: string): string {
	return `inbox.${sanitizeIdentity(identity)}`;
}
