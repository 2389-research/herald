import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_BOARD } from "../src/core.ts";
import { readConfig } from "../src/config.ts";
import { ArtifactHost, HOST_TIMEOUT_MS, type FetchLike } from "../src/host.ts";
import { doctorLines } from "../src/doctor.ts";
import { journalPath } from "../src/paths.ts";
import { run } from "../src/cli.ts";

const NOW = new Date("2026-12-02T10:00:00.000Z");
const CWD = "/home/someone/code/herald";

/** A temp agent dir, so the doorbell lines read a file this test owns instead of the real one.
 * The fixture is the JOURNAL (the daemon's real liveness signal), not daemon.log. */
function agentDir(options: { logWrittenAt?: Date } = {}): string {
	const dir = mkdtempSync(join(tmpdir(), "herald-doctor-"));
	const logDir = join(dir, "artifacts-doorbell");
	mkdirSync(logDir, { recursive: true });
	if (options.logWrittenAt) {
		const journal = join(logDir, "journal.jsonl");
		writeFileSync(journal, '{"at":"x","event":"heartbeat","slug":"-","changes":[],"own":false}\n');
		utimesSync(journal, options.logWrittenAt, options.logWrittenAt);
	}
	return dir;
}

/** A host whose answers are canned by `"<METHOD> <path>"`; an uncanned path answers 404. */
function cannedHost(answers: Record<string, { status: number; text: string }>): ArtifactHost {
	const transport: FetchLike = async (url, init) => {
		const parsed = new URL(url);
		const key = `${init?.method ?? "GET"} ${parsed.pathname}`;
		const answer = answers[key];
		if (!answer) return { status: 404, text: JSON.stringify({ error: `no canned answer for ${key}` }) };
		return { status: answer.status, text: answer.text, headers: { "content-type": "application/json" } };
	};
	return new ArtifactHost("https://host.example", transport);
}

const WHOAMI = { "GET /api/v1/whoami": { status: 200, text: JSON.stringify({ login: "clintecker@github", account: "clint@2389.ai" }) } };

const ARTIFACTS = {
	"GET /api/v1/artifacts": {
		status: 200,
		text: JSON.stringify({ artifacts: [{ slug: "some-doc" }, { slug: "acp-board" }, { slug: "acp-registry" }] }),
	},
};

const BOARD_CONTENT = {
	"GET /api/v1/artifacts/acp-board/content": {
		status: 200,
		text: JSON.stringify({
			tables: [
				{
					id: "envelopes",
					records: [
						{
							id: "acp1k9x",
							cells: { type: "ask", from: "herald-test@herald@laptop", to: "harper", topic: "acp", body: "Who owns it?", state: "open" },
						},
					],
				},
			],
		}),
	},
};

const MIRROR_ROWS = {
	"GET /api/v1/artifacts/acp-board/data/envelopes": {
		status: 200,
		text: JSON.stringify({
			items: [
				{
					key: "open.acp1k9x",
					value: {
						type: "ask",
						from: "herald-test@herald@laptop",
						to: "harper",
						topic: "acp",
						body: "Who owns it?",
						state: "open",
						mirrored_by: "herald-test@herald@laptop",
						mirrored_at: "2026-12-02T10:00:00.000Z",
					},
				},
			],
		}),
	},
};

/** The lines of one doctor run, with the environment and temp dir a test controls. The config file
 * is read from a temp home, so a developer's real `~/.config/2389/herald/config.toml` never leaks
 * into these assertions. */
async function doctor(env: Record<string, string | undefined>, host?: ArtifactHost): Promise<string[]> {
	const isolated = { XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), "herald-doctor-config-")), ...env };
	return doctorLines({ config: readConfig(isolated, { cwd: CWD }), board: "acp-board", shape: DEFAULT_BOARD, host, now: () => NOW, env: isolated });
}

const LABELLED = { HERALD_AGENT_LABEL: "herald-test", HERALD_MACHINE: "laptop" };

describe("herald doctor: the offline floor", () => {
	it("answers with no host URL at all: what is set, who I am, what is skipped", async () => {
		const env = { ...LABELLED, PI_CODING_AGENT_DIR: agentDir() };
		const lines = await doctor({ ...env, XDG_CONFIG_HOME: env.PI_CODING_AGENT_DIR });
		assert.equal(lines[0], "host: not set — export HERALD_HOST_URL (ARTIFACT_HOST_URL also works)");
		assert.equal(lines[1], "identity: herald-test@herald@laptop   # the from string every write carries");
		assert.match(lines[2]!, /^label: herald-test — from HERALD_AGENT_LABEL/);
		assert.match(lines[3]!, /^doorbell: no journal at .*artifacts-doorbell\/journal\.jsonl — no daemon runs here/);
		assert.match(lines[4]!, /^harnesses: /);
		assert.equal(lines[lines.length - 2], "boards: skipped — nothing to ask");
		assert.equal(lines[lines.length - 1], "mirrors: skipped — nothing to ask (records vs mirror rows need the board)");
	});

	it("exits 0 from run() with no host — doctor is the command you run before setup", async () => {
		const lines: string[] = [];
		const code = await run(["doctor"], {
			env: { ...LABELLED, PI_CODING_AGENT_DIR: agentDir(), XDG_CONFIG_HOME: agentDir() },
			cwd: CWD,
			now: () => NOW,
			log: (line) => lines.push(line),
		});
		assert.equal(code, 0, "a machine with no host URL is a report, not an error");
		assert.match(lines[0]!, /^host: not set/);
	});

	it("calls a host URL that is not a URL a line, not a crash", async () => {
		const env = { ...LABELLED, HERALD_HOST_URL: "artifacts.example.ts.net", PI_CODING_AGENT_DIR: agentDir() };
		const lines = await doctor({ ...env, XDG_CONFIG_HOME: env.PI_CODING_AGENT_DIR });
		assert.match(lines[0]!, /^host: artifacts\.example\.ts\.net — the host URL must be a URL/);
		assert.equal(lines.at(-1), "mirrors: skipped — nothing to ask (records vs mirror rows need the board)");
	});
});

describe("herald doctor: a host that answers", () => {
	it("shows the login, the board it would write to, and a clean board", async () => {
		const lines = await doctor(
			{ ...LABELLED, PI_CODING_AGENT_DIR: agentDir({ logWrittenAt: NOW }) },
			cannedHost({ ...WHOAMI, ...ARTIFACTS, ...BOARD_CONTENT, ...MIRROR_ROWS }),
		);
		assert.equal(lines[0], "host: https://host.example — reachable, you are clintecker@github");
		assert.match(lines[2]!, /^label: herald-test — from HERALD_AGENT_LABEL/);
		assert.match(lines[3]!, /^doorbell: running — its journal was written just now \(.*artifacts-doorbell\/journal.jsonl\)$/);
		const harnessCount = lines.filter((line) => line.startsWith("harnesses:")).length;
		assert.ok(harnessCount >= 1, "doctor names the harnesses it finds");
		const afterHarness = 4 + harnessCount;
		assert.equal(lines[afterHarness], "boards: 3 visible, including acp-board");
		assert.equal(lines[afterHarness + 1], "mirrors: clean — 1 records, 1 mirror rows, all attributed and in step");
		assert.equal(lines.length, afterHarness + 2, "no warning lines when both parts of the identity are set");
	});

	it("names the board when this login cannot see it", async () => {
		const hidden = await doctor(
			{ ...LABELLED, PI_CODING_AGENT_DIR: agentDir({ logWrittenAt: NOW }) },
			cannedHost({
				...WHOAMI,
				"GET /api/v1/artifacts": { status: 200, text: JSON.stringify({ artifacts: [{ slug: "some-doc" }] }) },
			}),
		);
		const hiddenHarness = hidden.filter((line) => line.startsWith("harnesses:")).length;
		assert.equal(hidden[4 + hiddenHarness], "boards: 1 visible");
		assert.match(hidden[5 + hiddenHarness]!, /^ {8}acp-board is NOT visible — a write there fails/);
		assert.equal(hidden[6 + hiddenHarness], "        first slugs: some-doc");
	});

	it("reports an unreachable host as one line, and skips what needs it", async () => {
		const lines = await doctor(
			{ ...LABELLED, PI_CODING_AGENT_DIR: agentDir({ logWrittenAt: NOW }) },
			cannedHost({ "GET /api/v1/whoami": { status: 503, text: JSON.stringify({ error: "upstream down" }) } }),
		);
		assert.match(lines[0]!, /^host: https:\/\/host\.example — UNREACHABLE: artifact host answered 503: upstream down$/);
		assert.equal(lines[lines.length - 2], "boards: skipped — nothing to ask");
		assert.equal(lines[lines.length - 1], "mirrors: skipped — nothing to ask (records vs mirror rows need the board)");
	});

	it("still reports board drift, the way doctor always has", async () => {
		const lines = await doctor(
			{ ...LABELLED, PI_CODING_AGENT_DIR: agentDir({ logWrittenAt: NOW }) },
			cannedHost({
				...WHOAMI,
				...ARTIFACTS,
				...BOARD_CONTENT,
				"GET /api/v1/artifacts/acp-board/data/envelopes": { status: 200, text: JSON.stringify({ items: [] }) },
			}),
		);
		assert.ok(lines.some((line) => line.includes("missing mirror: open.acp1k9x (database row exists, mirror does not)")), lines.join("\n"));
	});
});

describe("herald doctor: identity", () => {
	it("warns about a missing label and a fallback machine name", async () => {
		const lines = await doctor({ PI_CODING_AGENT_DIR: agentDir() });
		const identity = lines[1]!;
		assert.match(identity, /^identity: herald@[^ ]+ {3}# the from string every write carries$/);
		assert.match(lines[2]!, /^warning: no label: writing as "herald@.*" — set HERALD_AGENT_LABEL to keep this identity/);
		assert.match(lines[3]!, /^warning: machine unset: writing as "herald@.*" with this host's name — set HERALD_MACHINE/);
	});

	it("is quiet when the environment names both parts", async () => {
		const lines = await doctor({ ...LABELLED, PI_CODING_AGENT_DIR: agentDir() });
		assert.equal(lines.filter((line) => line.startsWith("warning:")).length, 0);
	});

	it("flags an identity that register would refuse", async () => {
		const lines = await doctor({ HERALD_AGENT_LABEL: "Not_Lower", HERALD_MACHINE: "laptop", PI_CODING_AGENT_DIR: agentDir() });
		assert.ok(lines.some((line) => line.startsWith("warning: register will refuse this identity: the label")), lines.join("\n"));
	});
});

describe("herald doctor: the doorbell's log", () => {
	it("says how long ago the daemon wrote it", async () => {
		const lines = await doctor({ ...LABELLED, PI_CODING_AGENT_DIR: agentDir({ logWrittenAt: new Date(NOW.getTime() - 5 * 60_000) }) });
		assert.match(lines[3]!, /^doorbell: running — its journal was written 5 min ago \(/);
	});

	it("calls a log it has not seen written in hours stale", async () => {
		const lines = await doctor({ ...LABELLED, PI_CODING_AGENT_DIR: agentDir({ logWrittenAt: new Date(NOW.getTime() - 3 * 3_600_000) }) });
		assert.match(lines[3]!, /^doorbell: stale — its journal was last written 3 h ago/);
	});

	it("reads the log under PI_CODING_AGENT_DIR when that is set", () => {
		assert.equal(journalPath({ PI_CODING_AGENT_DIR: "/tmp/agent" }), "/tmp/agent/artifacts-doorbell/journal.jsonl");
	});
});

describe("host client: the cap that keeps doctor from hanging", () => {
	it("gives every call a deadline of its own", async () => {
		const signals: Array<AbortSignal | undefined> = [];
		const host = new ArtifactHost(
			"https://host.example",
			async (_url, init) => {
				signals.push(init?.signal);
				return { status: 200, text: "{}" };
			},
			{ timeoutMs: 25 },
		);
		await host.whoami();
		await host.listArtifacts();
		assert.equal(host.timeoutMs, 25);
		for (const signal of signals) {
			assert.ok(signal instanceof AbortSignal, "every call carries an abort signal");
			assert.equal(signal.aborted, false);
		}
	});

	it("uses a ten second cap by default", () => {
		assert.equal(HOST_TIMEOUT_MS, 10_000);
		assert.equal(new ArtifactHost("https://host.example").timeoutMs, HOST_TIMEOUT_MS);
	});
});
