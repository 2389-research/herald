/**
 * The wake filter and `herald check`, driven with fixtures: no network, no wall clock, no real
 * journal. The cases are ported from pi-pack's `test/acp-wake-core.test.ts` and
 * `test/write-ledger.test.ts`, so the two implementations answer the same questions.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	WAKE_COOLDOWN_MS,
	addressedToMe,
	coalesceBySlug,
	parseLine,
	relevantEntries,
	summarize,
	wakeDecision,
	type JournalEntry,
} from "../src/wake.ts";
import {
	ECHO_WINDOW_MS,
	ledgerMatches,
	ledgerRows,
	parseLedgerLine,
	sessionIdFromEnv,
	stampWrite,
} from "../src/ledger.ts";
import { READ_FIRST_LINE, checkPaths, tailJournal } from "../src/check.ts";
import { ArtifactHost, type FetchLike } from "../src/host.ts";
import { parseArgs, run } from "../src/cli.ts";

const NOW = new Date("2026-12-03T10:00:00.000Z");
const CWD = "/home/someone/code/herald";

function entry(overrides: Partial<JournalEntry> = {}): JournalEntry {
	return {
		at: "2026-12-03T10:00:00.000Z",
		event: "changed",
		slug: "acp-board",
		changes: ["last.at: A -> B"],
		own: false,
		...overrides,
	};
}

describe("wake: relevantEntries (per-session subscriptions, no machine-global floor)", () => {
	const MY_LOGIN = "clint@2389.ai";
	const noLedger = () => false; // an empty write ledger: fail open
	const config = { watched: new Set(["acp-board"]), myLogin: MY_LOGIN, ownWrite: noLedger };

	it("keeps entries for subscribed slugs", () => {
		const out = relevantEntries([entry(), entry({ slug: "other" })], config);
		assert.deepEqual(out.map((e) => e.slug), ["acp-board"]);
	});

	it("delivers NOTHING with zero subscriptions — a fresh session is silent", () => {
		assert.equal(relevantEntries([entry()], { watched: new Set<string>(), myLogin: MY_LOGIN, ownWrite: noLedger }).length, 0);
	});

	it("drops deletions of unsubscribed slugs too", () => {
		assert.equal(relevantEntries([entry({ slug: "never-heard-of-it", event: "deleted" })], config).length, 0);
		assert.equal(relevantEntries([entry({ slug: "acp-board", event: "deleted" })], config).length, 1);
	});

	it("delivers a machine-mate's write: same login, DIFFERENT session", () => {
		const mate = entry({ own: true, writer: { login: MY_LOGIN }, updatedAt: "2026-12-03T10:00:10.000Z" });
		assert.equal(relevantEntries([mate], config).length, 1);
	});

	it("delivers the human's own write (a writer that is the login, no session ledger row)", () => {
		const human = entry({ writer: { login: MY_LOGIN }, updatedAt: "2026-12-03T10:00:10.000Z" });
		assert.equal(relevantEntries([human], config).length, 1);
	});

	it("delivers an outside writer even with own: true from the daemon", () => {
		assert.equal(relevantEntries([entry({ own: false, writer: { login: "someone@else" } })], config).length, 1);
	});

	it("drops THIS session's write: writer.login == myLogin AND the ledger matches the timestamp", () => {
		const mine = entry({ writer: { login: MY_LOGIN }, updatedAt: "2026-12-03T10:00:00.000Z" });
		const ledger = (_slug: string, updatedAt: string | undefined, fallbackAt: string) =>
			(updatedAt ?? fallbackAt) === "2026-12-03T10:00:00.000Z";
		assert.equal(relevantEntries([mine], { ...config, ownWrite: ledger }).length, 0);
	});

	it("same slug, same login, different timestamp: delivers (the match is by time, not slug alone)", () => {
		const mine = entry({ writer: { login: MY_LOGIN }, updatedAt: "2026-12-03T12:00:00.000Z" });
		const ledger = (_slug: string, updatedAt: string | undefined, fallbackAt: string) =>
			(updatedAt ?? fallbackAt) === "2026-12-03T10:00:00.000Z";
		assert.equal(relevantEntries([mine], { ...config, ownWrite: ledger }).length, 1);
	});

	it("the login-grain own flag ALONE never suppresses", () => {
		assert.equal(relevantEntries([entry({ own: true })], config).length, 1);
	});

	it("an unmatched own write (hand-rolled, unledgered) delivers: fail open", () => {
		const unledgered = entry({ own: false, writer: { login: MY_LOGIN }, updatedAt: "2026-12-03T10:00:00.000Z" });
		assert.equal(relevantEntries([unledgered], config).length, 1);
	});

	it("an entry with NO writer info falls to the ledger check", () => {
		const bare = entry({ updatedAt: "2026-12-03T10:00:00.000Z" });
		assert.equal(relevantEntries([bare], { ...config, ownWrite: () => true }).length, 0);
		assert.equal(relevantEntries([bare], config).length, 1);
	});
});

describe("wake: summarize", () => {
	it("one pointer line per entry, naming the writer and the change", () => {
		const text = summarize([
			entry({ writer: { login: "clint@2389.ai" } }),
			entry({ slug: "other-doc", event: "deleted", changes: [], writer: { login: "harper" } }),
		]);
		assert.equal(text, "acp-board: changed by clint@2389.ai: last.at: A -> B; other-doc: changed by harper: deleted");
	});

	it("names an agent label beside the login when the host shipped one", () => {
		assert.equal(
			summarize([entry({ writer: { login: "clint@2389.ai", agent: "pi-pack" } })]),
			"acp-board: changed by pi-pack (clint@2389.ai): last.at: A -> B",
		);
	});

	it("falls back to 'an unknown writer' when the journal carries no writer", () => {
		assert.equal(summarize([entry({ changes: [] })]), "acp-board: changed by an unknown writer: changed");
	});
});

describe("wake: wakeDecision", () => {
	const config = { watched: new Set(["acp-board"]), myLogin: "clint@2389.ai", ownWrite: () => false };

	it("wakes when idle, steers when streaming, skips when nothing is relevant", () => {
		assert.equal(wakeDecision([entry()], config, { isIdle: true }).kind, "wake");
		assert.equal(wakeDecision([entry()], config, { isIdle: false }).kind, "steer");
		assert.equal(wakeDecision([entry({ slug: "unwatched" })], config, { isIdle: true }).kind, "skip");
	});

	it("the pointer tells the agent to re-read before acting", () => {
		const decision = wakeDecision([entry()], config, { isIdle: true });
		if (decision.kind === "skip") throw new Error("expected a decision");
		assert.ok(decision.text.includes("read the current state"));
	});
});

describe("wake: the per-slug cooldown", () => {
	it("delivers the first event and folds a same-slug burst into it", () => {
		const burst = [entry({ changes: ["row 1"] }), entry({ changes: ["row 2"] }), entry({ changes: ["row 3"] })];
		const { deliver, suppressed } = coalesceBySlug(burst, new Map(), 1_000);
		assert.equal(deliver.length, 1);
		assert.equal(suppressed, 2);
		assert.ok(deliver[0]!.changes.some((c) => /2 more event\(s\)/.test(c)), deliver[0]!.changes.join("|"));
	});

	it("a slug inside its cooldown is suppressed; cross-slug entries never fold together", () => {
		const deliveredAt = new Map<string, number>([["acp-board", 1_000]]);
		const { deliver, suppressed } = coalesceBySlug([entry(), entry({ slug: "other-doc" })], deliveredAt, 5_000, WAKE_COOLDOWN_MS);
		assert.deepEqual(deliver.map((e) => e.slug), ["other-doc"]);
		assert.equal(suppressed, 1);
	});

	it("after the cooldown the slug is due again", () => {
		const deliveredAt = new Map<string, number>([["acp-board", 1_000]]);
		const { deliver, suppressed } = coalesceBySlug([entry()], deliveredAt, 1_000 + WAKE_COOLDOWN_MS);
		assert.equal(deliver.length, 1);
		assert.equal(suppressed, 0);
	});

	it("no fold note when a single event arrives", () => {
		const { deliver } = coalesceBySlug([entry()], new Map(), 1_000);
		assert.deepEqual(deliver[0]!.changes, ["last.at: A -> B"]);
	});

	it("a suppressed entry comes back in carry and delivers on a later tick, never dropped", () => {
		const deliveredAt = new Map<string, number>([["acp-board", 1_000]]);
		const ask = entry({ changes: ["+ open.newask (to: me)"] });
		const first = coalesceBySlug([ask], deliveredAt, 5_000, WAKE_COOLDOWN_MS);
		assert.equal(first.deliver.length, 0, "inside the cooldown: suppressed");
		assert.equal(first.carry.length, 1, "and carried, not dropped");
		const second = coalesceBySlug([], deliveredAt, 1_000 + WAKE_COOLDOWN_MS + 1, WAKE_COOLDOWN_MS, first.carry);
		assert.equal(second.deliver.length, 1);
		assert.equal(second.carry.length, 0);
	});
});

describe("wake: addressed asks", () => {
	const envelope = (to: string) => ({ acp: 1, id: "x", type: "ask", to, state: "open", body: "b" });

	it("marks rows addressed to my label, login, or one of my crews", () => {
		const rows = [
			{ key: "open.a", value: envelope("pi-pack") },
			{ key: "open.b", value: envelope("harper") },
			{ key: "open.c", value: envelope("crew.pack") },
			{ key: "open.d", value: envelope("clint") },
		];
		assert.deepEqual(addressedToMe(rows, { label: "pi-pack", login: "clintecker", crews: ["pack"] }).map((m) => m.key), ["open.a", "open.c"]);
	});

	it("matches case-insensitively and in the login@domain form", () => {
		assert.equal(addressedToMe([{ key: "open.a", value: envelope("Pi-Pack@local") }], { label: "pi-pack" }).length, 1);
	});

	it("marks nothing without names, and nothing on non-envelope rows", () => {
		assert.deepEqual(addressedToMe([{ key: "open.a", value: envelope("pi-pack") }], {}), []);
		assert.deepEqual(addressedToMe([{ key: "open.a", value: "just a string" }], { label: "pi-pack" }), []);
		assert.deepEqual(addressedToMe([{ key: "open.a", value: { to: "  " } }], { label: "pi-pack" }), []);
	});
});

describe("wake: parseLine", () => {
	it("parses a well-formed journal line", () => {
		const parsed = parseLine('{"at":"2026-12-03T10:00:00.000Z","event":"changed","slug":"acp-board","changes":["a: b -> c"],"own":false}');
		assert.equal(parsed?.slug, "acp-board");
		assert.deepEqual(parsed?.changes, ["a: b -> c"]);
	});

	it("preserves writer and updatedAt: parsed-away fields made every wake name 'an unknown writer'", () => {
		const parsed = parseLine(
			'{"at":"2026-12-03T10:00:00.000Z","event":"changed","slug":"acp-board","changes":["last.action: \\"updated\\" -> \\"edited\\""],"own":false,"writer":{"login":"harper@2389.ai","agent":"host"},"updatedAt":"2026-12-03T10:00:00.500Z"}',
		);
		assert.deepEqual(parsed?.writer, { login: "harper@2389.ai", agent: "host" });
		assert.equal(parsed?.updatedAt, "2026-12-03T10:00:00.500Z");
		assert.ok(summarize([parsed!]).includes("host (harper@2389.ai)"));
	});

	it("returns undefined for torn, malformed and unknown-event lines", () => {
		assert.equal(parseLine('{"at":"2026-12-03T10:00:0'), undefined);
		assert.equal(parseLine('{"at":4,"event":"changed","slug":"x","changes":[]}'), undefined);
		assert.equal(parseLine("not json"), undefined);
		assert.equal(parseLine('{"at":"2026-12-03T10:00:00.000Z","event":"renamed","slug":"x","changes":[]}'), undefined);
	});
});

describe("the write ledger: rows and matching", () => {
	const dir = (): string => mkdtempSync(join(tmpdir(), "herald-ledger-"));

	it("a write inside the window is this session's echo; outside it is someone else's", () => {
		const mine = [{ slug: "doc", at: "2026-12-03T10:00:00.000Z" }];
		assert.ok(ledgerMatches(mine, "2026-12-03T10:00:02.000Z", "2026-12-03T10:00:00.000Z"));
		assert.ok(ledgerMatches(mine, "2026-12-03T10:00:00.000Z", "2026-12-03T10:00:00.000Z"));
		assert.ok(!ledgerMatches(mine, "2026-12-03T10:01:30.000Z", "2026-12-03T10:00:00.000Z"), "beyond the window must NOT match");
	});

	it("falls back to the journal time when the entry carries no updatedAt", () => {
		const mine = [{ slug: "doc", at: "2026-12-03T10:00:00.000Z" }];
		assert.ok(ledgerMatches(mine, undefined, "2026-12-03T10:00:03.000Z"));
		assert.ok(!ledgerMatches(mine, undefined, "2026-12-03T10:30:00.000Z"));
		assert.equal(ECHO_WINDOW_MS, 10_000);
	});

	it("reads only the named session's file and only the named slug's rows", () => {
		const agent = dir();
		stampWrite(agent, "session-a", "doc", new Date("2026-12-03T10:00:00.000Z"));
		stampWrite(agent, "session-a", "other", new Date("2026-12-03T10:00:01.000Z"));
		stampWrite(agent, "session-b", "doc", new Date("2026-12-03T10:00:02.000Z"));
		assert.deepEqual(ledgerRows(agent, "session-a", "doc"), [{ slug: "doc", at: "2026-12-03T10:00:00.000Z" }]);
		assert.deepEqual(ledgerRows(agent, "missing", "doc"), []);
	});

	it("stampWrite appends one row per write, survives a bad directory, and skips junk lines on read", () => {
		const agent = dir();
		assert.doesNotThrow(() => stampWrite(join(agent, "nope", "deeper"), "s2", "doc", NOW)); // mkdir -p, not a throw
		stampWrite(agent, "s1", "doc", new Date("2026-12-03T10:00:00.000Z"));
		stampWrite(agent, "s1", "doc", new Date("2026-12-03T10:00:05.000Z"));
		const torn = join(agent, "artifacts-writes", "s1.jsonl");
		appendFileSync(torn, '{"slug":"doc"'); // a torn tail: one write, half on disk
		assert.equal(ledgerRows(agent, "s1", "doc").length, 2);
		assert.equal(parseLedgerLine('{"slug":"doc","at":"nope"}'), undefined);
	});

	it("suppresses THIS session's own write and delivers a machine-mate's, through the filter", () => {
		const agent = dir();
		stampWrite(agent, "session-a", "acp-board", new Date("2026-12-03T10:00:00.000Z"));
		const ownWrite = (slug: string, updatedAt: string | undefined, fallbackAt: string) =>
			ledgerMatches(ledgerRows(agent, "session-a", slug), updatedAt, fallbackAt);
		const mine = entry({ writer: { login: "clint@2389.ai" }, updatedAt: "2026-12-03T10:00:01.000Z" });
		const mate = entry({ writer: { login: "clint@2389.ai" }, updatedAt: "2026-12-03T10:20:00.000Z" });
		const kept = relevantEntries([mine, mate], { watched: new Set(["acp-board"]), myLogin: "clint@2389.ai", ownWrite });
		assert.deepEqual(kept.map((e) => e.updatedAt), ["2026-12-03T10:20:00.000Z"]);
	});

	it("names the session id from HERALD_SESSION_ID, falling back to pi's PI_SESSION_ID", () => {
		assert.equal(sessionIdFromEnv({ HERALD_SESSION_ID: "h" }), "h");
		assert.equal(sessionIdFromEnv({ PI_SESSION_ID: "p" }), "p");
		assert.equal(sessionIdFromEnv({ HERALD_SESSION_ID: "  " }), undefined);
		assert.equal(sessionIdFromEnv({}), undefined);
	});
});

describe("the host client stamps a ledger row after every accepted write", () => {
	const transport: FetchLike = async () => ({ status: 200, text: "{}" });

	/** Run `body` with PI_CODING_AGENT_DIR on a temp dir, then put the environment back. */
	async function inTempAgent(body: (agent: string) => Promise<void>): Promise<void> {
		const agent = mkdtempSync(join(tmpdir(), "herald-stamp-"));
		const before = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agent;
		try {
			await body(agent);
		} finally {
			if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = before;
		}
	}

	it("stamps the slug it wrote, with the clock the client was given", async () => {
		await inTempAgent(async (agent) => {
			const host = new ArtifactHost("https://host.example", transport, { sessionId: "session-a", now: () => NOW });
			await host.setDataRow("acp-board", "envelopes", "open.acp1", { acp: 1 });
			assert.deepEqual(ledgerRows(agent, "session-a", "acp-board"), [{ slug: "acp-board", at: NOW.toISOString() }]);
		});
	});

	it("stamps nothing without a session id: no ledger, no proof, fail open", async () => {
		await inTempAgent(async (agent) => {
			const host = new ArtifactHost("https://host.example", transport, { now: () => NOW });
			await host.setDataRow("acp-board", "envelopes", "open.acp1", { acp: 1 });
			assert.deepEqual(ledgerRows(agent, "session-a", "acp-board"), []);
		});
	});
});

// ---------- the verb itself, against a journal this test owns ----------

/** One line of the journal, as the daemon writes it. */
function journalLine(overrides: Partial<JournalEntry> = {}): string {
	return JSON.stringify(entry(overrides));
}

/** A machine with its own agent dir, state dir and journal. Nothing here touches the real ones. */
function machine(lines: string[] = []) {
	const agent = mkdtempSync(join(tmpdir(), "herald-check-agent-"));
	const configHome = mkdtempSync(join(tmpdir(), "herald-check-config-"));
	const dir = join(agent, "artifacts-doorbell");
	mkdirSync(dir, { recursive: true });
	const journal = join(dir, "journal.jsonl");
	writeFileSync(journal, lines.map((line) => `${line}\n`).join(""));
	const env = { PI_CODING_AGENT_DIR: agent, XDG_CONFIG_HOME: configHome, HERALD_SESSION_ID: "session-a" };
	const statePath = join(configHome, "2389", "herald", "check-state.json");
	return {
		agent,
		journal,
		env,
		statePath,
		/** Append a line the way the daemon does: one complete JSON line. */
		append(line: string): void {
			appendFileSync(journal, `${line}\n`);
		},
		/** The bookmark a previous check leaves: everything already written is old news. */
		baseline(): void {
			mkdirSync(dirname(statePath), { recursive: true });
			writeFileSync(statePath, `${JSON.stringify({ offset: statSync(journal).size })}\n`);
		},
	};
}

/** One `herald check` run: the lines it prints, and its exit code. */
async function heraldCheck(machineEnv: Record<string, string | undefined>, argv: string[] = ["check", "--board", "acp-board"]) {
	const lines: string[] = [];
	const code = await run(argv, { env: machineEnv, cwd: CWD, log: (line) => lines.push(line) });
	return { code, lines };
}

describe("herald check: what the journal holds", () => {
	it("delivers the entries past the bookmark, one line each in the summarize format, then the pointer", async () => {
		const m = machine();
		m.baseline();
		m.append(journalLine({ slug: "acp-board", changes: ["last.at: A -> B"], writer: { login: "harper@2389.ai" } }));
		m.append(journalLine({ slug: "unwatched-doc", changes: ["new artifact"], writer: { login: "harper@2389.ai" } }));
		const { code, lines } = await heraldCheck(m.env);
		assert.equal(code, 0);
		assert.deepEqual(lines, ["acp-board: changed by harper@2389.ai: last.at: A -> B", READ_FIRST_LINE]);
	});

	it("says nothing and exits 0 when there is no news — a quiet board is not an error", async () => {
		const m = machine([journalLine()]);
		m.baseline();
		const { code, lines } = await heraldCheck(m.env);
		assert.equal(code, 0);
		assert.deepEqual(lines, []);
	});

	it("advances the bookmark, so the same news is not delivered twice", async () => {
		const m = machine();
		m.baseline();
		m.append(journalLine({ writer: { login: "harper" } }));
		const first = await heraldCheck(m.env);
		assert.equal(first.lines.length, 2);
		const second = await heraldCheck(m.env);
		assert.deepEqual(second.lines, []);
		assert.deepEqual(JSON.parse(readFileSync(m.statePath, "utf8")), { offset: statSync(m.journal).size });
	});

	it("subscribes to every --board, and to nothing without one", async () => {
		const silent = machine();
		silent.baseline();
		silent.append(journalLine({ slug: "acp-board" }));
		assert.deepEqual((await heraldCheck(silent.env, ["check"])).lines, [], "no --board, no subscription, no wake");

		const two = machine();
		two.baseline();
		two.append(journalLine({ slug: "acp-board" }));
		two.append(journalLine({ slug: "second-board" }));
		const lines = (await heraldCheck(two.env, ["check", "--board", "acp-board", "--board", "second-board"])).lines;
		assert.deepEqual(lines.map((line) => line.split(":")[0]), ["acp-board", "second-board", READ_FIRST_LINE]);
	});

	it("--all bypasses the subscription filter", async () => {
		const m = machine();
		m.baseline();
		m.append(journalLine({ slug: "never-subscribed" }));
		assert.deepEqual((await heraldCheck(m.env, ["check", "--all"])).lines, [
			"never-subscribed: changed by an unknown writer: last.at: A -> B",
			READ_FIRST_LINE,
		]);
	});

	it("a first check baselines at the journal's end: history is not news", async () => {
		const m = machine([journalLine({ changes: ["old news"] })]);
		const { code, lines } = await heraldCheck(m.env);
		assert.equal(code, 0);
		assert.deepEqual(lines, []);
		m.append(journalLine({ writer: { login: "harper" } }));
		assert.equal((await heraldCheck(m.env)).lines.length, 2, "the next check delivers what came after the baseline");
	});

	it("holds a torn tail line back until it is complete", async () => {
		const m = machine();
		m.baseline();
		appendFileSync(m.journal, '{"at":"2026-12-03T10:00:00.000Z","event":"chang');
		assert.deepEqual((await heraldCheck(m.env)).lines, []);
		appendFileSync(m.journal, 'ed","slug":"acp-board","changes":["late"],"own":false}\n');
		assert.deepEqual((await heraldCheck(m.env)).lines, ["acp-board: changed by an unknown writer: late", READ_FIRST_LINE]);
	});
});

describe("herald check: echo suppression through this session's ledger", () => {
	it("drops this session's own write and delivers a machine-mate's", async () => {
		const m = machine();
		m.baseline();
		// This session wrote at 10:00:00; the doorbell journals the host-side time a moment later.
		mkdirSync(join(m.agent, "artifacts-writes"), { recursive: true });
		writeFileSync(
			join(m.agent, "artifacts-writes", "session-a.jsonl"),
			`${JSON.stringify({ slug: "acp-board", at: "2026-12-03T10:00:00.000Z" })}\n`,
		);
		m.append(journalLine({ writer: { login: "clint@2389.ai" }, updatedAt: "2026-12-03T10:00:01.000Z", changes: ["my own edit"] }));
		m.append(journalLine({ writer: { login: "clint@2389.ai" }, updatedAt: "2026-12-03T10:20:00.000Z", changes: ["a mate's edit"] }));
		const { lines } = await heraldCheck(m.env);
		assert.deepEqual(lines, ["acp-board: changed by clint@2389.ai: a mate's edit", READ_FIRST_LINE]);
	});

	it("without a session id nothing is suppressed: the ledger fails open", async () => {
		const m = machine();
		m.baseline();
		m.append(journalLine({ writer: { login: "clint@2389.ai" }, updatedAt: "2026-12-03T10:00:01.000Z" }));
		const env = { PI_CODING_AGENT_DIR: m.env.PI_CODING_AGENT_DIR, XDG_CONFIG_HOME: m.env.XDG_CONFIG_HOME };
		assert.equal((await heraldCheck(env)).lines.length, 2);
	});
});

describe("herald check: the paths it resolves", () => {
	it("reads the journal under PI_CODING_AGENT_DIR and keeps its bookmark beside the state dir", () => {
		const paths = checkPaths({ PI_CODING_AGENT_DIR: "/tmp/agent", XDG_CONFIG_HOME: "/tmp/config" });
		assert.equal(paths.journalPath, "/tmp/agent/artifacts-doorbell/journal.jsonl");
		assert.equal(paths.statePath, "/tmp/config/2389/herald/check-state.json");
		assert.equal(paths.agentDirPath, "/tmp/agent");
	});

	it("does nothing, and exits 0, when no journal exists yet", async () => {
		const agent = mkdtempSync(join(tmpdir(), "herald-nojournal-"));
		const configHome = mkdtempSync(join(tmpdir(), "herald-nostate-"));
		const lines: string[] = [];
		const code = await run(["check", "--board", "acp-board"], {
			env: { PI_CODING_AGENT_DIR: agent, XDG_CONFIG_HOME: configHome },
			cwd: CWD,
			log: (line) => lines.push(line),
		});
		assert.equal(code, 0, "no daemon on this machine is not an error");
		assert.deepEqual(lines, []);
	});

	it("answers without a host URL: check never calls the network", async () => {
		const m = machine();
		m.baseline();
		m.append(journalLine({ writer: { login: "harper" } }));
		// No HERALD_HOST_URL and no ARTIFACT_HOST_URL: nothing to call, and still nothing to fail.
		const { code, lines } = await heraldCheck({ PI_CODING_AGENT_DIR: m.env.PI_CODING_AGENT_DIR, XDG_CONFIG_HOME: m.env.XDG_CONFIG_HOME });
		assert.equal(code, 0);
		assert.equal(lines.length, 2, "a host-less machine still delivers");
	});
});

describe("herald check: tailJournal", () => {
	const dir = (): string => mkdtempSync(join(tmpdir(), "herald-tail-"));

	it("reads only the bytes after the offset", async () => {
		const path = join(dir(), "journal.jsonl");
		const line = `${journalLine({ slug: "a" })}\n`;
		writeFileSync(path, line);
		const first = await tailJournal(path, 0);
		assert.equal(first.entries.length, 1);
		assert.equal(first.next, line.length);
		assert.deepEqual(await tailJournal(path, first.next), { entries: [], next: first.next });
	});

	it("treats a truncated journal as a re-baseline and restarts from zero", async () => {
		const path = join(dir(), "journal.jsonl");
		writeFileSync(path, "x".repeat(100));
		assert.deepEqual(await tailJournal(path, 500), { entries: [], next: 0 });
	});

	it("answers empty for a missing journal", async () => {
		assert.deepEqual(await tailJournal(join(tmpdir(), "nope", "journal.jsonl"), 0), { entries: [], next: 0 });
	});

	it("counts bytes, not characters, so a multi-byte line resumes in the right place", async () => {
		const path = join(dir(), "journal.jsonl");
		const line = `${journalLine({ changes: ["café — moved"] })}\n`;
		writeFileSync(path, line);
		const result = await tailJournal(path, 0);
		assert.equal(result.entries[0]!.changes[0], "café — moved");
		assert.equal(result.next, Buffer.byteLength(line, "utf8"));
	});
});

describe("herald check: the flags", () => {
	it("collects every --board, and the last one is the board a write would use", () => {
		const args = parseArgs(["check", "--board", "acp-board", "--board", "other"]);
		assert.deepEqual(args.boards, ["acp-board", "other"]);
		assert.equal(args.board, "other");
		assert.equal(args.all, false);
	});

	it("--all takes no value", () => {
		const args = parseArgs(["check", "--all"]);
		assert.equal(args.all, true);
		assert.deepEqual(args.positional, []);
	});
});
