import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ACP_STATES,
	DEFAULT_BOARD,
	composeEnvelope,
	envelopeToCells,
	extractEnvelopes,
	expiryPolicy,
	formatEnvelope,
	fromIdentity,
	identityProblem,
	isExpired,
	parseEnvelope,
	recordToEnvelope,
	type Envelope,
} from "../src/core.ts";
import { agentKey, inboxKey, messageKeyStamp, mirrorKey, privateInboxSlug, seenKeyFor } from "../src/keys.ts";
import { ArtifactHost, type FetchLike } from "../src/host.ts";
import { UsageError, parseArgs, run } from "../src/cli.ts";

const NOW = new Date("2026-12-02T10:00:00.000Z");

/**
 * Every run() in this file resolves its config file inside this temp home, so a developer's real
 * `~/.config/2389/herald/config.toml` can never change what these tests see.
 */
const CONFIG_ENV = { XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), "herald-cli-config-")) };

function ask(overrides: Partial<Parameters<typeof composeEnvelope>[0]> = {}): Envelope {
	return composeEnvelope({
		type: "ask",
		from: "pi-pack@herald@laptop",
		to: "acp-board",
		topic: "board",
		body: "Who owns the doorbell config after the split?",
		ttl: "2026-12-08T17:00:00Z",
		now: NOW,
		...overrides,
	});
}

/** A host whose answers are canned by `"<METHOD> <path>"`, recording every non-GET write. */
function cannedHost(answers: Record<string, { status: number; text: string }>, options: { agentLabel?: string } = {}) {
	const writes: Array<{ method: string; path: string; query: string; body?: string }> = [];
	const transport: FetchLike = async (url, init) => {
		const parsed = new URL(url);
		const method = init?.method ?? "GET";
		const answer = answers[`${method} ${parsed.pathname}`];
		if (!answer) return { status: 404, text: JSON.stringify({ error: `no canned answer for ${method} ${parsed.pathname}` }) };
		if (method !== "GET") writes.push({ method, path: parsed.pathname, query: parsed.search, body: init?.body });
		return { status: answer.status, text: answer.text, headers: { "content-type": "application/json" } };
	};
	return { host: new ArtifactHost("https://host.example", transport, options), writes };
}

describe("envelope round trip: compose -> board cells -> parse", () => {
	it("gives back the envelope it composed, field for field", () => {
		const composed = ask();
		const cells = envelopeToCells(composed, DEFAULT_BOARD);
		assert.deepEqual(cells, {
			type: "ask",
			from: "pi-pack@herald@laptop",
			to: "acp-board",
			topic: "board",
			body: "Who owns the doorbell config after the split?",
			state: "open",
			created: "2026-12-02T10:00:00.000Z",
			ttl: "2026-12-08T17:00:00Z",
		});
		const back = recordToEnvelope({ id: "acp1k9x", cells });
		assert.deepEqual(back.envelope, composed);
	});

	it("keeps the acp: 1 version and fields it does not know through a fenced block", () => {
		const text = formatEnvelope({ ...ask(), crew_ask: "20261202100000.abcd" });
		assert.ok(text.startsWith("```json\n"));
		const [back] = extractEnvelopes(`a row that mentions it:\n\n${text}\n`);
		assert.equal(back?.acp, 1);
		assert.equal(back?.crew_ask, "20261202100000.abcd");
	});

	it("refuses another version, an unknown state, and a body that is not text", () => {
		assert.throws(() => parseEnvelope({ ...ask(), acp: 2 }), /unsupported acp version/);
		assert.throws(() => parseEnvelope({ ...ask(), state: "pending" }), /unknown state/);
		assert.throws(() => parseEnvelope({ ...ask(), body: "  " }), /body must be a non-empty string/);
	});

	it("an answer composes itself as answered, an ask stays open", () => {
		assert.equal(ask().state, "open");
		assert.equal(ask({ type: "answer", re: "acp1k9x" }).state, "answered");
		assert.equal(ask({ type: "decision", re: "acp1k9x" }).state, "answered");
	});
});

describe("expiry: a passed deadline expires, a milestone never does", () => {
	it("compares the ttl to the injected clock", () => {
		assert.equal(isExpired({ ttl: "2026-12-08T17:00:00Z" }, NOW), false);
		assert.equal(isExpired({ ttl: "2026-12-01T00:00:00Z" }, NOW), true);
		assert.equal(isExpired({}, NOW), false, "no ttl never expires");
	});
	it("treats a named milestone as an event, not a moment", () => {
		assert.equal(isExpired({ ttl: "design pass" }, new Date("2030-01-01T00:00:00Z")), false);
	});
	it("ask and request proceed on judgment; an unknown on-expiry waits", () => {
		assert.equal(expiryPolicy(ask()), "proceed-on-judgment");
		assert.equal(expiryPolicy(ask({ type: "request" })), "proceed-on-judgment");
		assert.equal(expiryPolicy(ask({ type: "announce" })), "none");
		assert.equal(expiryPolicy({ ...ask(), "on-expiry": "something-new" }), "none");
	});
});

describe("store keys", () => {
	it("a mirror key is <state>.<id>, for every state the board knows", () => {
		for (const state of ACP_STATES) assert.equal(mirrorKey(state, "acp1k9x"), `${state}.acp1k9x`);
	});
	it("registry and inbox keys keep their shapes", () => {
		assert.equal(agentKey("pi-pack@herald@laptop"), "agent.pi-pack@herald@laptop");
		assert.equal(inboxKey("harper"), "harper");
		assert.equal(seenKeyFor("harper", "20261202100000.abcd"), "seen.harper.20261202100000.abcd");
	});
	it("an inbox slug is injective, so two agents never share one", () => {
		assert.equal(privateInboxSlug("pi-pack@herald@laptop"), "acp-inbox-pi--pack");
		assert.equal(privateInboxSlug("clint+foreman.2"), "acp-inbox-clint-plus-foreman-d2");
		assert.notEqual(privateInboxSlug("clint+foreman.2"), privateInboxSlug("clint+foreman-2"));
	});
	it("a message key sorts in write order from the injected clock", () => {
		assert.match(messageKeyStamp(NOW), /^20261202100000\.[a-z0-9]{4}$/);
	});
});

describe("identity grammar: label@project@machine", () => {
	it("joins the three parts, and drops each one the session does not know", () => {
		assert.equal(fromIdentity({ label: "pi-pack", project: "herald", machine: "laptop" }), "pi-pack@herald@laptop");
		assert.equal(fromIdentity({ project: "herald", machine: "laptop" }), "herald@laptop");
		assert.equal(fromIdentity({ project: "herald" }), "herald");
	});
	it("accepts a host-legal label and refuses a label the host would reject", () => {
		assert.equal(identityProblem("pi-pack@herald@laptop"), undefined);
		assert.equal(identityProblem("herald@laptop"), undefined);
		assert.match(String(identityProblem("Pi_Pack@herald@laptop")), /label/);
		assert.match(String(identityProblem("pi-pack@herald@lap top")), /character/);
	});
	it("refuses an identity with too many or too few parts", () => {
		assert.match(String(identityProblem("too@many@parts@here")), /label@project@machine/);
		assert.match(String(identityProblem("herald")), /label@project@machine/);
	});
});

describe("herald cli: argument parsing", () => {
	it("takes the verb, its positionals and its flags", () => {
		const args = parseArgs(["ask", "harper", "Who owns it?", "--ttl", "2026-12-08T17:00:00Z"]);
		assert.equal(args.command, "ask");
		assert.deepEqual(args.positional, ["harper", "Who owns it?"]);
		assert.equal(args.flags["--ttl"], "2026-12-08T17:00:00Z");
		assert.equal(args.board, "acp-board", "the default board slug");
		assert.equal(args.state, "open", "read shows the open set by default");
	});
	it("--file is the body, and a stray positional beside it is refused", () => {
		const args = parseArgs(["ask", "harper", "--file", "body.md"], () => "  the body\n");
		assert.deepEqual(args.positional, ["harper", "the body"]);
		assert.throws(() => parseArgs(["ask", "harper", "extra", "--file", "body.md"], () => "x"), UsageError);
	});
	it("refuses an unknown flag rather than taking it as a positional", () => {
		assert.throws(() => parseArgs(["read", "--nope", "1"]), /unknown flag/);
		assert.throws(() => parseArgs(["read", "--state"]), /needs a value/);
	});
});

describe("herald cli: the board verbs, against a canned host", () => {
	const env = { HERALD_AGENT_LABEL: "herald-test", HERALD_MACHINE: "laptop" };

	it("ask posts one envelope and mirrors it with its writer's identity", async () => {
		const { host, writes } = cannedHost({
			"POST /api/v1/artifacts/acp-board/content/tables/envelopes/records": { status: 201, text: JSON.stringify({ ids: ["acpnew1"] }) },
			"PUT /api/v1/artifacts/acp-board/data/envelopes/open.acpnew1": { status: 200, text: "{}" },
		}, { agentLabel: "herald-test" });
		const lines: string[] = [];
		const code = await run(["ask", "harper", "Who owns it?", "--ttl", "2026-12-08T17:00:00Z"], {
			host,
			env,
			cwd: "/home/someone/code/herald",
			now: () => NOW,
			log: (line) => lines.push(line),
		});
		assert.equal(code, 0);
		const post = writes.find((write) => write.method === "POST")!;
		assert.deepEqual(JSON.parse(post.body!), {
			records: [
				{
					cells: {
						type: "ask",
						from: "herald-test@herald@laptop",
						to: "harper",
						topic: "acp",
						body: "Who owns it?",
						state: "open",
						created: "2026-12-02T10:00:00.000Z",
						ttl: "2026-12-08T17:00:00Z",
					},
				},
			],
			after: "end",
		});
		const mirror = writes.find((write) => write.method === "PUT")!;
		assert.equal(mirror.path, "/api/v1/artifacts/acp-board/data/envelopes/open.acpnew1");
		assert.equal(mirror.query, "?agent=herald-test");
		assert.equal(JSON.parse(mirror.body!).mirrored_by, "herald-test@herald@laptop");
		assert.equal(JSON.parse(mirror.body!).mirrored_at, "2026-12-02T10:00:00.000Z");
		assert.deepEqual(lines, ["ask acpnew1 posted and mirrored"]);
	});

	it("announce addresses all, takes its body first, and honours --to", async () => {
		const { host, writes } = cannedHost({
			"POST /api/v1/artifacts/acp-board/content/tables/envelopes/records": { status: 201, text: JSON.stringify({ ids: ["acpnew2"] }) },
			"PUT /api/v1/artifacts/acp-board/data/envelopes/open.acpnew2": { status: 200, text: "{}" },
		});
		const code = await run(["announce", "Renamed acp to herald."], {
			host,
			env,
			cwd: "/home/someone/code/herald",
			now: () => NOW,
			log: () => {},
		});
		assert.equal(code, 0);
		const cells = JSON.parse(writes.find((write) => write.method === "POST")!.body!).records[0].cells;
		assert.equal(cells.to, "all");
		assert.equal(cells.body, "Renamed acp to herald.");
	});

	it("read <id> finds an envelope in any state — the mirror key's state is not part of the id", async () => {
		const { host } = cannedHost({
			"GET /api/v1/artifacts/acp-board/data/envelopes": {
				status: 200,
				text: JSON.stringify({
					items: [
						{
							key: "answered.acp1k9x",
							value: { type: "answer", from: "harper@herald@laptop", to: "all", re: "acp1k9x", body: "Keep the slug.", state: "answered" },
						},
					],
				}),
			},
		});
		const lines: string[] = [];
		const code = await run(["read", "acp1k9x"], { host, env, cwd: "/home/someone/code/herald", now: () => NOW, log: (line) => lines.push(line) });
		assert.equal(code, 0);
		assert.equal(lines[0], "[acp1k9x] answer from:harper@herald@laptop to:all re:acp1k9x");
	});
});

describe("herald cli: read --since filters on the row's own state prefix", () => {
	const env = { HERALD_AGENT_LABEL: "herald-test", HERALD_MACHINE: "laptop" };
	type Row = { key: string; value: Record<string, unknown> };

	/** The ids the sweep prints, in order, from a board that holds exactly `items`. */
	const readIds = async (items: Row[], argv: string[]): Promise<string[]> => {
		const { host } = cannedHost({
			"GET /api/v1/artifacts/acp-board/data/envelopes": { status: 200, text: JSON.stringify({ items }) },
		});
		const lines: string[] = [];
		const code = await run(argv, { host, env, cwd: "/home/someone/code/herald", now: () => NOW, log: (line) => lines.push(line) });
		assert.equal(code, 0);
		return lines.filter((line) => line.startsWith("[")).map((line) => line.slice(1, line.indexOf("]")));
	};

	const answer = (body: string): Record<string, unknown> => ({ type: "answer", from: "harper@herald@laptop", to: "all", body });

	it("keeps answered rows — a hardcoded open. prefix dropped every one of them", async () => {
		const ids = await readIds(
			[
				{ key: "answered.acp1k9x", value: answer("Keep the slug.") },
				{ key: "open.acp2m4p", value: { type: "ask", from: "herald-test@herald@laptop", to: "harper", body: "Who owns it?" } },
			],
			["read", "--state", "answered", "--since", "2026-12-01T00:00:00Z"],
		);
		assert.deepEqual(ids, ["acp1k9x"], "the answered row survives, and the state filter still hides the open one");
	});

	it("still drops the rows written before --since, in the state asked for", async () => {
		const ids = await readIds(
			[
				{ key: "answered.20261101100000.aaaa", value: answer("Old ruling.") },
				{ key: "answered.20261202100000.bbbb", value: answer("New ruling.") },
			],
			["read", "--state", "answered", "--since", "2026-12-01T00:00:00Z"],
		);
		assert.deepEqual(ids, ["20261202100000.bbbb"]);
	});

	it("--state all has no single prefix, so each row's own prefix is stripped", async () => {
		const ids = await readIds(
			[
				{ key: "answered.20261101100000.aaaa", value: answer("Old ruling.") },
				{ key: "open.20261202100000.bbbb", value: { type: "ask", from: "herald-test@herald@laptop", to: "harper", body: "Who owns it?" } },
			],
			["read", "--state", "all", "--since", "2026-12-01T00:00:00Z"],
		);
		assert.deepEqual(ids, ["20261202100000.bbbb"]);
	});
});

describe("herald cli: help <verb>", () => {
	const CWD = "/home/someone/code/herald";

	it("prints one verb's usage line, and nothing else", async () => {
		const lines: string[] = [];
		const code = await run(["help", "ask"], { env: CONFIG_ENV, cwd: CWD, log: (line) => lines.push(line) });
		assert.equal(code, 0, "help answers without a host URL");
		assert.deepEqual(lines, ["usage: herald ask <to> <body> [--topic <t>] [--ttl <ttl>] [--re <anchor>] [--notes <n>]"]);
	});

	it("prints the whole usage with no verb, every verb in it, and the ttl rule", async () => {
		const lines: string[] = [];
		const code = await run(["help"], { env: CONFIG_ENV, cwd: CWD, log: (line) => lines.push(line) });
		assert.equal(code, 0);
		const text = lines.join("\n");
		for (const verb of ["read", "ask", "request", "answer", "decision", "announce", "ack", "state", "mirror", "expire", "doctor", "check", "backfill", "register", "who", "inbox-init", "inbox", "send", "help"]) {
			assert.ok(text.includes(`herald ${verb} `), `usage names ${verb}`);
		}
		assert.match(text, /--ttl takes a duration \(45m, 2h, 3d\) or an ISO timestamp/);
	});

	it("refuses a verb it does not have, then shows the list", async () => {
		const lines: string[] = [];
		const code = await run(["help", "readd"], { env: CONFIG_ENV, cwd: CWD, log: (line) => lines.push(line) });
		assert.equal(code, 1);
		assert.equal(lines[0], 'no verb "readd"');
		assert.match(lines.slice(1).join("\n"), /herald read \[--state/, "the usage text follows the error");
	});
});

describe("herald cli: the identity warning before a write", () => {
	const CWD = "/home/someone/code/herald";
	const answers = {
		"POST /api/v1/artifacts/acp-board/content/tables/envelopes/records": { status: 201, text: JSON.stringify({ ids: ["acpnew9"] }) },
		"PUT /api/v1/artifacts/acp-board/data/envelopes/open.acpnew9": { status: 200, text: "{}" },
		"GET /api/v1/artifacts/acp-board/data/envelopes": { status: 200, text: JSON.stringify({ items: [] }) },
	};

	/** One ask as `env` names this session; `herald:` lines are what run() sends to stderr. */
	const runAsk = async (env: Record<string, string | undefined>) => {
		const { host } = cannedHost(answers);
		const lines: string[] = [];
		const code = await run(["ask", "harper", "Who owns it?"], {
			host,
			env: { ...CONFIG_ENV, ...env },
			cwd: CWD,
			now: () => NOW,
			log: (line) => lines.push(line),
		});
		return { code, stderr: lines.filter((line) => line.startsWith("herald: ")), lines };
	};

	it("warns on stderr, naming the identity a bare login writes as", async () => {
		const { code, stderr } = await runAsk({});
		assert.equal(code, 0, "the warning never blocks the write");
		assert.equal(stderr.length, 2, stderr.join("\n"));
		assert.match(stderr[0]!, /^herald: no label: writing as "herald@\S+" — set HERALD_AGENT_LABEL to keep this identity/);
		assert.match(stderr[1]!, /^herald: machine unset: writing as "herald@\S+" with this host's name — set HERALD_MACHINE/);
	});

	it("is silent when the environment names both parts", async () => {
		const { code, stderr } = await runAsk({ HERALD_AGENT_LABEL: "herald-test", HERALD_MACHINE: "laptop" });
		assert.equal(code, 0);
		assert.deepEqual(stderr, []);
	});

	it("says nothing before a read: only a write carries the identity onto the board", async () => {
		const { host } = cannedHost(answers);
		const lines: string[] = [];
		const code = await run(["read"], { host, env: CONFIG_ENV, cwd: CWD, now: () => NOW, log: (line) => lines.push(line) });
		assert.equal(code, 0);
		assert.deepEqual(lines, [], "an empty board prints no lines, and a read warns about nothing");
	});
});

describe("ttl: a relative duration composes to the deadline it names", () => {
	const composedTtl = (ttl: string): unknown =>
		composeEnvelope({ type: "ask", from: "herald-test@herald@laptop", to: "harper", topic: "acp", body: "Who owns it?", ttl, now: NOW }).ttl;

	it("converts 45m, 2h and 3d against the clock the envelope is composed with", () => {
		assert.equal(composedTtl("45m"), "2026-12-02T10:45:00.000Z");
		assert.equal(composedTtl("2h"), "2026-12-02T12:00:00.000Z");
		assert.equal(composedTtl("3d"), "2026-12-05T10:00:00.000Z");
	});

	it("leaves an ISO deadline and a named milestone alone", () => {
		assert.equal(composedTtl("2026-12-08T17:00:00Z"), "2026-12-08T17:00:00Z");
		assert.equal(composedTtl("design pass"), "design pass");
	});

	it("refuses a duration typo instead of storing a ttl no deadline can be read from", () => {
		assert.throws(() => composedTtl("2x"), /is not a deadline: give 45m, 2h or 3d/);
		assert.throws(() => composedTtl("4"), /is not a deadline/);
	});

	it("drops an absent ttl rather than storing an empty one", () => {
		assert.equal(composedTtl(""), undefined);
	});

	it("reaches the board as the absolute deadline, through the CLI", async () => {
		const { host, writes } = cannedHost({
			"POST /api/v1/artifacts/acp-board/content/tables/envelopes/records": { status: 201, text: JSON.stringify({ ids: ["acpnew8"] }) },
			"PUT /api/v1/artifacts/acp-board/data/envelopes/open.acpnew8": { status: 200, text: "{}" },
		});
		const code = await run(["ask", "harper", "Who owns it?", "--ttl", "2h"], {
			host,
			env: { ...CONFIG_ENV, HERALD_AGENT_LABEL: "herald-test", HERALD_MACHINE: "laptop" },
			cwd: "/home/someone/code/herald",
			now: () => NOW,
			log: () => {},
		});
		assert.equal(code, 0);
		const cells = JSON.parse(writes.find((write) => write.method === "POST")!.body!).records[0].cells;
		assert.equal(cells.ttl, "2026-12-02T12:00:00.000Z");
	});
});
