/**
 * The Herald envelope codec, the board's shape, and the identity grammar.
 *
 * Ported from 2389-pi-pack: `scripts/lib/acp.ts` (validate, format and read envelopes) and
 * `extensions/acp/core.ts` (the board shape, the cells mapping, the identity).
 *
 * The `acp: 1` version field and every field name stay exactly as pi-pack writes them, so a
 * board written by pi-pack reads here and a board written here reads there. Pure: no I/O, no
 * clock. Callers pass `now`.
 */

export const ACP_TYPES = [
	"ask",
	"answer",
	"claim",
	"release",
	"beat",
	"decision",
	"handoff",
	"announce",
	"request",
	// "offer" grew on the board before the codec met it: someone gives something with no reply
	// expected. Amended into the protocol rather than rejected — the board is ground truth.
	"offer",
] as const;
export const ACP_STATES = ["open", "taken", "answered", "resolved", "expired", "withdrawn"] as const;

export type AcpType = (typeof ACP_TYPES)[number];
export type AcpState = (typeof ACP_STATES)[number];
export type ExpiryPolicy = "proceed-on-judgment" | "none";

export interface Envelope {
	acp: 1;
	type: AcpType;
	from: string;
	to: string;
	topic: string;
	re?: string;
	body: string;
	state: AcpState;
	created: string;
	/** An ISO deadline, or a named milestone: those are events, not moments. Absent means no expiry. */
	ttl?: string;
	"on-expiry"?: string;
	notes?: string;
	/** Fields this reader does not know ride along, so a re-serialized envelope loses nothing. */
	[key: string]: unknown;
}

/** Everything the codec refuses, with a message a person can act on. */
export class AcpError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AcpError";
	}
}

const REQUIRED_TEXT = ["from", "to", "topic", "body"] as const;
const OPTIONAL_TEXT = ["re", "on-expiry", "notes"] as const;

/** Writers put the core fields in this order; unknown fields follow, sorted. */
const CORE_ORDER = ["acp", "type", "from", "to", "topic", "re", "body", "state", "created", "ttl", "on-expiry", "notes"];

/** Milestone TTLs name an event ("when the design pass lands"), so no clock can pass them. */
const MILESTONE_TTL = new Set(["design pass", "prd"]);

/** A relative ttl: a count and one unit. Days are 24 hours and weeks 7 days — no calendar guesses. */
const TTL_DURATION = /^(\d+)([mhdw])$/;
const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/** Which types move on their own when nobody answers. Not a promise: the reader still decides. */
const PROCEED_TYPES = new Set<AcpType>(["ask", "request"]);

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** Validate one envelope. Unknown extra fields are kept; unknown versions, types and states are refused. */
export function parseEnvelope(raw: unknown): Envelope {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new AcpError("envelope must be a JSON object");
	const fields = raw as Record<string, unknown>;
	if (fields.acp !== 1) throw new AcpError(`unsupported acp version: ${describe(fields.acp)} (expected 1)`);
	const type = fields.type;
	if (typeof type !== "string" || !(ACP_TYPES as readonly string[]).includes(type)) throw new AcpError(`unknown type: ${describe(type)}`);
	const state = fields.state;
	if (typeof state !== "string" || !(ACP_STATES as readonly string[]).includes(state)) throw new AcpError(`unknown state: ${describe(state)}`);
	for (const key of REQUIRED_TEXT) if (!nonEmpty(fields[key])) throw new AcpError(`${key} must be a non-empty string`);
	for (const key of OPTIONAL_TEXT) if (fields[key] !== undefined && typeof fields[key] !== "string") throw new AcpError(`${key} must be a string`);
	if (!isIsoTimestamp(fields.created)) throw new AcpError(`created must be an ISO timestamp: ${describe(fields.created)}`);
	const ttl = fields.ttl;
	if (ttl !== undefined && !isIsoTimestamp(ttl) && !(typeof ttl === "string" && milestoneTtl(ttl))) throw new AcpError(`ttl must be an ISO timestamp or a named milestone: ${describe(ttl)}`);
	return { ...fields } as Envelope;
}

/**
 * The absolute deadline a relative ttl names (`45m`, `2h`, `3d`), or `undefined` when the value is
 * not one. Exported so `--ttl`'s help and tests can ask the same question the compose step asks.
 */
export function ttlDeadline(value: string, now: Date): string | undefined {
	const match = TTL_DURATION.exec(value.trim());
	if (!match) return undefined;
	return new Date(now.getTime() + Number(match[1]) * UNIT_MS[match[2]!]!).toISOString();
}

/**
 * The ttl a write stores. A relative duration becomes the absolute deadline it names, so a reader
 * never has to guess when `2h` started; an ISO timestamp and a named milestone pass through.
 *
 * A ttl that leads with a digit and is neither (`2x`, `4`) is a typo, and storing it would post a
 * row whose deadline no reader can parse — refuse it here, where the writer can still fix it.
 */
export function composeTtl(value: string, now: Date): string {
	const trimmed = value.trim();
	const deadline = ttlDeadline(trimmed, now);
	if (deadline) return deadline;
	if (trimmed !== "" && (!/^\d/.test(trimmed) || isIsoTimestamp(trimmed))) return trimmed;
	throw new AcpError(`ttl ${describe(value)} is not a deadline: give 45m, 2h or 3d, or an ISO timestamp`);
}

/** One fenced json block, stable field order, so the same envelope never churns a comment or a record cell. */
export function formatEnvelope(e: Envelope): string {
	const ordered: Record<string, unknown> = {};
	for (const key of CORE_ORDER) if (e[key] !== undefined) ordered[key] = e[key];
	const extra = Object.keys(e)
		.filter((key) => !CORE_ORDER.includes(key) && e[key] !== undefined)
		.sort();
	for (const key of extra) ordered[key] = e[key];
	return "```json\n" + JSON.stringify(ordered, null, 2) + "\n```";
}

/** Every valid envelope in a blob of text. Invalid and non-Herald fenced blocks are skipped, never thrown. */
export function extractEnvelopes(text: string): Envelope[] {
	const fences = /```[ \t]*json[ \t]*\r?\n([\s\S]*?)```/gi;
	const found: Envelope[] = [];
	for (const fence of text.matchAll(fences)) {
		let body: unknown;
		try {
			body = JSON.parse(fence[1]);
		} catch {
			continue;
		}
		try {
			found.push(parseEnvelope(body));
		} catch (error) {
			if (!(error instanceof AcpError)) throw error;
		}
	}
	return found;
}

/**
 * A deadline that has passed. A milestone is not a deadline, and an absent ttl never expires.
 * Takes anything carrying an optional ttl, so a board row's cells fit without a cast.
 */
export function isExpired(e: { ttl?: unknown }, now: Date): boolean {
	if (typeof e.ttl !== "string" || milestoneTtl(e.ttl)) return false;
	const deadline = Date.parse(e.ttl);
	return Number.isFinite(deadline) && now.getTime() >= deadline;
}

/** What the asker does when nobody answers: ask and request move on judgment, everything else waits. */
export function expiryPolicy(e: Pick<Envelope, "type"> & { "on-expiry"?: string }): ExpiryPolicy {
	// An explicit value the reader does not know must WAIT, not fall through to a default that
	// authorizes action: the writer asked for something; guessing "proceed" would override them.
	// Absent on-expiry falls to the type default.
	const explicit = e["on-expiry"];
	if (explicit !== undefined) return explicit === "proceed-on-judgment" ? "proceed-on-judgment" : "none";
	return PROCEED_TYPES.has(e.type) ? "proceed-on-judgment" : "none";
}

function isIsoTimestamp(value: unknown): value is string {
	if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return false;
	// Full ISO timestamps, and date-only strings (the board writes those) count as midnight UTC.
	return ISO_TIMESTAMP.test(value) || /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function milestoneTtl(value: string): boolean {
	// The protocol names milestones as free text ("design pass", "PRD", anything a team agrees on).
	// A known-name set would silently drop envelopes carrying a future milestone name; any
	// non-empty non-ISO string is therefore a milestone and never expires by clock.
	if (value.trim().length === 0) return false;
	return MILESTONE_TTL.has(value.trim().toLowerCase()) || !isIsoTimestamp(value.trim());
}

function nonEmpty(value: unknown): value is string {
	return typeof value === "string" && value.trim() !== "";
}

function describe(value: unknown): string {
	return typeof value === "string" ? JSON.stringify(value) : String(value);
}

// ---------- the board ----------

/** The board's shape: which table holds envelopes, which cells each field lands in. */
export interface BoardShape {
	slug: string;
	table: string;
	fields: Record<string, string>;
}

export const DEFAULT_BOARD: BoardShape = {
	slug: "acp-board",
	table: "envelopes",
	fields: {
		type: "type",
		from: "from",
		to: "to",
		topic: "topic",
		re: "re",
		body: "body",
		state: "state",
		created: "created",
		ttl: "ttl",
		"on-expiry": "on-expiry",
		notes: "notes",
	},
};

/** A record as the database read returns it. */
export interface BoardRecord {
	id: string;
	cells: Record<string, unknown>;
}

/**
 * The identity this session posts under: `label@project@machine`.
 * The label names the agent (or the role), the project names the working repo, the machine
 * names the host. Each part is dropped when the session does not know it — the wire grammar
 * pi-pack's tool writes.
 */
export function fromIdentity(parts: { label?: string; project: string; machine?: string }): string {
	const base = parts.label ? `${parts.label}@${parts.project}` : parts.project;
	return parts.machine ? `${base}@${parts.machine}` : base;
}

/**
 * Why `label` is not the host's flat field (lowercase, [a-z0-9._-], 32 max), or `undefined` when
 * it is. One spelling for the identity grammar and for what `herald init` will write.
 */
export function labelProblem(label: string): string | undefined {
	if (/^[a-z0-9][a-z0-9._-]{0,31}$/.test(label)) return undefined;
	return `the label "${label}" must be lowercase [a-z0-9._-], 32 characters max`;
}

/** The characters a machine part may carry, so the identity it joins stays a key the host mints. */
export const MACHINE_PART = /^[A-Za-z0-9._:-]+$/;

/**
 * Why `identity` is not one Herald can register, or `undefined` when it is one. A label is the
 * host's validated flat field (lowercase, [a-z0-9._-], 32 max); every part must survive the
 * store key charset unchanged, or the registry would hold a key the host never mints.
 */
export function identityProblem(identity: string): string | undefined {
	const parts = identity.split("@");
	if (parts.length < 2 || parts.length > 3) {
		return `an identity is label@project@machine (two parts when the session has no label), so it takes 1 or 2 "@" and this has ${parts.length - 1}`;
	}
	const [label] = parts;
	if (parts.length === 3) {
		const problem = labelProblem(label ?? "");
		if (problem) return problem;
	}
	for (const part of parts) {
		if (!part) return "no part of an identity may be empty";
		if (!/^[A-Za-z0-9@+._:-]+$/.test(part)) return `the part "${part}" has a character a store key cannot carry`;
	}
	return undefined;
}

/** Map an envelope onto the board's cells, dropping fields the board does not carry. */
export function envelopeToCells(e: Envelope, shape: BoardShape): Record<string, unknown> {
	const cells: Record<string, unknown> = {};
	for (const [field, column] of Object.entries(shape.fields)) {
		const value = e[field];
		if (value !== undefined && value !== null && value !== "") cells[column] = value;
	}
	return cells;
}

/** Map a board record back onto an envelope; tolerates missing optional cells. */
export function recordToEnvelope(r: BoardRecord): { id: string; envelope?: Envelope; raw: Record<string, unknown> } {
	const reverse: Record<string, string> = {};
	for (const [field, column] of Object.entries(DEFAULT_BOARD.fields)) reverse[column] = field;
	const candidate: Record<string, unknown> = { acp: 1 };
	for (const [column, value] of Object.entries(r.cells)) {
		const field = reverse[column];
		if (field && value !== undefined && value !== null && value !== "") candidate[field] = value;
	}
	// Defaults the board does not store explicitly.
	if (!candidate.state) candidate.state = "open";
	if (!candidate.created) candidate.created = "1970-01-01T00:00:00Z";
	try {
		return { id: r.id, envelope: parseEnvelope(candidate), raw: r.cells };
	} catch {
		return { id: r.id, raw: r.cells };
	}
}

/** Compose the envelope for one write. `now` is injected so tests never read the clock. */
export function composeEnvelope(input: {
	type: AcpType;
	from: string;
	to: string;
	topic: string;
	body: string;
	re?: string;
	ttl?: string;
	notes?: string;
	now: Date;
}): Envelope {
	const envelope: Envelope = {
		acp: 1,
		type: input.type,
		from: input.from,
		to: input.to,
		topic: input.topic,
		body: input.body,
		state: input.type === "answer" || input.type === "decision" ? "answered" : "open",
		created: input.now.toISOString(),
	};
	if (input.re) envelope.re = input.re;
	if (input.ttl) envelope.ttl = composeTtl(input.ttl, input.now);
	if (input.notes) envelope.notes = input.notes;
	return envelope;
}
