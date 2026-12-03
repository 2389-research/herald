/**
 * The artifact-host HTTP client Herald needs.
 *
 * Ported from 2389-pi-pack: `scripts/lib/artifact-host.ts`. Only the calls the board verbs make are
 * here, plus `whoami` and the artifact list `doctor` reads: the artifact's content, the data store
 * (collections, rows), database records and the one artifact publish that `inbox-init` needs.
 * Comments, hand-backs, doc and sheet helpers stay behind with pi-pack. The per-session write
 * ledger comes along in `stamp` (`src/ledger.ts`), because `herald check` filters echoes with it.
 *
 * The host's own instructions (`$HERALD_HOST_URL/skill.md`) win if they disagree with this file.
 * Every call goes through an injectable transport, so tests run offline with canned answers.
 * No call may hang the CLI: each one carries a timeout (see `HOST_TIMEOUT_MS`).
 */

import { ledgerSessionId, stampWrite } from "./ledger.ts";
import { agentDir } from "./paths.ts";

/**
 * How long one call may take. A host that stops answering must surface as an error in seconds,
 * not hold the shell forever; `herald doctor` is the reason this is not optional.
 */
export const HOST_TIMEOUT_MS = 10_000;

/** One HTTP answer. A transport may omit `headers`; `content` then reports an empty content type. */
export interface TransportResponse {
	status: number;
	text: string;
	/** Lower-case header names, as `fetch` gives them. */
	headers?: Record<string, string>;
}

export interface TransportInit {
	method?: string;
	headers?: Record<string, string>;
	body?: string;
	/** Set by the client on every call; a transport that is not `fetch` may ignore it. */
	signal?: AbortSignal;
}

/** The one function the client needs from the network, so a test can answer instead of it. */
export type FetchLike = (url: string, init?: TransportInit) => Promise<TransportResponse>;

/** The global `fetch`, as a transport. */
export const fetchTransport: FetchLike = async (url, init) => {
	const response = await fetch(url, init);
	const headers: Record<string, string> = {};
	response.headers.forEach((value, key) => {
		headers[key.toLowerCase()] = value;
	});
	return { status: response.status, text: await response.text(), headers };
};

/** The host's JSON. This module does not fix the shape of the answers it does not document. */
export type Json = Record<string, unknown>;

/** What a publish sets, besides the body. */
export interface PutOptions {
	/** Required: the host reads the body type from the `Content-Type` header. */
	contentType: string;
	/** Set on the first publish. A later publish cannot change it. */
	kind?: string;
	/** `private` or `restricted` narrow who can open it. */
	visibility?: string;
	/** Logins that may open a `restricted` artifact. */
	allow?: string[];
}

/** A non-2xx answer, with the host's own words for what to do about it. */
export class ArtifactHostError extends Error {
	readonly status: number;
	/** The answer's body, as the host sent it. */
	readonly body: string;
	/** The host's `hint`, when its body had one. */
	readonly hint?: string;

	constructor(status: number, body: string) {
		const { error, hint } = errorFields(body);
		const parts = [`artifact host answered ${status}`];
		if (error) parts.push(error);
		if (hint) parts.push(`hint: ${hint}`);
		if (!error && body.trim()) parts.push(body.trim().slice(0, 300));
		super(parts.join(": "));
		this.name = "ArtifactHostError";
		this.status = status;
		this.body = body;
		this.hint = hint;
	}
}

/** `error` and `hint` from an error body. A body that is not JSON has neither. */
function errorFields(body: string): { error?: string; hint?: string } {
	try {
		const value = JSON.parse(body) as Record<string, unknown>;
		const text = (key: string) => (typeof value?.[key] === "string" ? (value[key] as string) : undefined);
		return { error: text("error"), hint: text("hint") };
	} catch {
		return {};
	}
}

/** Throws on a non-2xx answer. An empty 2xx body gives `{}`, for example a write that answers 204. */
function answerJson(response: TransportResponse): Json {
	requireOk(response);
	const trimmed = response.text.trim();
	if (!trimmed) return {};
	try {
		return JSON.parse(trimmed) as Json;
	} catch {
		// A body that is not JSON is not an answer: say which status came back and what did.
		throw new Error(`artifact host answered ${response.status} with a body that is not JSON: ${trimmed.slice(0, 300)}`);
	}
}

function requireOk(response: TransportResponse): void {
	// A transport that is not `fetch` can leave the status out. `undefined < 200` is false, so a NaN
	// comparison would pass it on to JSON.parse; refuse it here instead.
	if (typeof response?.status !== "number") throw new Error("transport returned no status");
	if (response.status < 200 || response.status > 299) throw new ArtifactHostError(response.status, response.text);
}

/** Why `value` is not a base URL a path can be added to, or `undefined` when it is one. */
export function baseUrlProblem(value: string): string | undefined {
	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		return `the host URL must be a URL, for example https://artifacts.example.ts.net, not "${value}"`;
	}
	if (parsed.search || parsed.hash) return `the host URL must be a base URL, without a query or a fragment: not "${value}"`;
	return undefined;
}

/** `?a=1&b=x` for the params that have a value. A boolean goes as `1` or `0`. */
export function queryString(params: Record<string, string | number | boolean | undefined>): string {
	const search = new URLSearchParams();
	for (const [key, value] of Object.entries(params)) {
		if (value === undefined) continue;
		search.set(key, typeof value === "boolean" ? (value ? "1" : "0") : String(value));
	}
	return search.toString();
}

export class ArtifactHost {
	readonly baseUrl: string;
	private readonly transport: FetchLike;
	/** How long one call may take, from `options.timeoutMs` or `HOST_TIMEOUT_MS`. */
	readonly timeoutMs: number;
	/**
	 * The agent label this session writes under, if any. The host stamps the login as `updated_by`
	 * and carries the label beside it (`?agent=` on data writes), which is what makes two agents of
	 * one human distinguishable.
	 */
	readonly agentLabel?: string;
	/**
	 * The session this client writes under: its write ledger rows are what let `herald check`
	 * recognise this session's own echo in the doorbell journal. Absent means nothing stamps, and
	 * an own write may wake the session that made it (annoying, never a lost ask).
	 */
	private readonly sessionId?: string;
	/** The client clock for a ledger row. Injected by tests; a real run reads the wall clock. */
	private readonly now: () => Date;

	constructor(
		baseUrl: string,
		transport: FetchLike = fetchTransport,
		options: { agentLabel?: string; timeoutMs?: number; sessionId?: string; now?: () => Date } = {},
	) {
		const problem = baseUrlProblem(baseUrl);
		if (problem) throw new Error(problem);
		this.baseUrl = baseUrl.replace(/\/+$/, "");
		this.timeoutMs = options.timeoutMs ?? HOST_TIMEOUT_MS;
		this.sessionId = ledgerSessionId(options.sessionId);
		this.now = options.now ?? (() => new Date());
		// Every call carries a deadline of its own, so a transport that never answers cannot pin the
		// process. The signal wins over one a caller passes in: no call gets to opt out of the cap.
		this.transport = (url, init) => transport(url, { ...init, signal: AbortSignal.timeout(this.timeoutMs) });
		const label = options.agentLabel?.trim();
		if (label) {
			// The same rule the host mints by: lowercase, [a-z0-9._-], 32 max. A label that breaks it
			// would be rejected at the far end, so refuse it here where the fix is obvious.
			if (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(label)) {
				throw new Error(`agent label "${label}" must be lowercase [a-z0-9._-], 32 characters max`);
			}
			this.agentLabel = label;
		}
	}

	/** Who the host thinks this machine is: the login, and the host's own name. */
	async whoami(): Promise<Json> {
		return answerJson(await this.transport(this.url("/api/v1/whoami")));
	}

	/**
	 * Every artifact this login can see, as `{ artifacts: [{ slug, title, kind, … }] }`. The host
	 * answers the whole visible set and ignores a limit (probed 2026-12-03), so a caller samples it.
	 */
	async listArtifacts(): Promise<Json> {
		return answerJson(await this.transport(this.url("/api/v1/artifacts")));
	}

	/** The artifact's content as text: markdown for a doc, CSV for a sheet, HTML for a page. */
	async content(slug: string): Promise<{ contentType: string; body: string }> {
		const response = await this.transport(this.url(`/api/v1/artifacts/${encodeURIComponent(slug)}/content`));
		requireOk(response);
		return { contentType: response.headers?.["content-type"] ?? "", body: response.text };
	}

	/** Read one data collection from an artifact's store. `prefix` filters by key prefix; `limit` caps rows. */
	async dataCollection(slug: string, collection: string, options: { prefix?: string; limit?: number } = {}): Promise<Json> {
		return answerJson(
			await this.transport(
				this.url(`/api/v1/artifacts/${encodeURIComponent(slug)}/data/${encodeURIComponent(collection)}`, {
					prefix: options.prefix,
					limit: options.limit,
				}),
			),
		);
	}

	/** Set one row in an artifact's data store, unconditionally. */
	async setDataRow(slug: string, collection: string, key: string, value: unknown): Promise<Json> {
		const path = `/api/v1/artifacts/${encodeURIComponent(slug)}/data/${encodeURIComponent(collection)}/${encodeURIComponent(key)}${this.agentQuery("?")}`;
		return this.stamp(
			slug,
			answerJson(
				await this.transport(this.url(path), {
					method: "PUT",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(value),
				}),
			),
		);
	}

	/** Delete one row from an artifact's data store. */
	async deleteDataRow(slug: string, collection: string, key: string): Promise<Json> {
		const path = `/api/v1/artifacts/${encodeURIComponent(slug)}/data/${encodeURIComponent(collection)}/${encodeURIComponent(key)}${this.agentQuery("?")}`;
		return this.stamp(slug, answerJson(await this.transport(this.url(path), { method: "DELETE" })));
	}

	/** Change cells of one database record; the cells this leaves out keep their values. */
	async setRecord(slug: string, table: string, recordId: string, cells: Record<string, unknown>): Promise<Json> {
		return this.stamp(
			slug,
			answerJson(
				await this.transport(
					this.url(`/api/v1/artifacts/${encodeURIComponent(slug)}/content/tables/${encodeURIComponent(table)}/records/${encodeURIComponent(recordId)}`),
					{ method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cells }) },
				),
			),
		);
	}

	/** Add records to a database table; answers 201 with the new records' ids, in order. */
	async appendRecords(
		slug: string,
		table: string,
		records: Array<{ id?: string; cells: Record<string, unknown> }>,
		options: { after?: string } = {},
	): Promise<Json> {
		return this.stamp(
			slug,
			answerJson(
				await this.transport(
					this.url(`/api/v1/artifacts/${encodeURIComponent(slug)}/content/tables/${encodeURIComponent(table)}/records`),
					{
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ records, after: options.after ?? "end" }),
					},
				),
			),
		);
	}

	/** Change cells of one sheet row; the cells this leaves out keep their values. */
	async setRow(slug: string, rowId: string, cells: Record<string, unknown>): Promise<Json> {
		return this.stamp(
			slug,
			answerJson(
				await this.transport(this.url(`/api/v1/artifacts/${encodeURIComponent(slug)}/content/rows/${encodeURIComponent(rowId)}`), {
					method: "PUT",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ cells }),
				}),
			),
		);
	}

	/** Publishes a body: this creates the artifact, or updates one this machine owns. */
	async put(slug: string, body: string, options: PutOptions): Promise<Json> {
		const url = this.url(`/api/v1/artifacts/${encodeURIComponent(slug)}`, {
			kind: options.kind,
			visibility: options.visibility,
			// A comma list, not repeated params: the host reads one allow value.
			allow: options.allow && options.allow.length > 0 ? options.allow.join(",") : undefined,
		});
		return this.stamp(
			slug,
			answerJson(await this.transport(url, { method: "PUT", headers: { "Content-Type": options.contentType }, body })),
		);
	}

	/**
	 * Stamp this session's write ledger for `slug`, then pass the answer through. Called after the
	 * host accepted the write, so the ledger never records a write that did not happen (pi-pack's
	 * seam). `stampWrite` swallows its own failures: a lost stamp never fails a write.
	 */
	private stamp<T>(slug: string, answer: T): T {
		if (this.sessionId) stampWrite(agentDir(), this.sessionId, slug, this.now());
		return answer;
	}

	/** `?agent=<label>` for a URL's query, or an empty string when this session has no label. */
	private agentQuery(prefix: "?" | "&"): string {
		return this.agentLabel ? `${prefix}agent=${encodeURIComponent(this.agentLabel)}` : "";
	}

	private url(path: string, params: Record<string, string | number | boolean | undefined> = {}): string {
		const search = queryString(params);
		return `${this.baseUrl}${path}${search ? `?${search}` : ""}`;
	}
}
