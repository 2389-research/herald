#!/usr/bin/env node
/**
 * `herald` — the Herald board verbs, from a shell.
 *
 * Ported from 2389-pi-pack: `scripts/acp.ts`. The verb semantics, the envelopes it writes and the
 * §8 mirror rule are that file's, so a board can be worked from either CLI. Left behind: the crew,
 * prune, mentions and surfaces verbs, and the `make acp` wiring. `doctor` is this file's front door
 * (`src/doctor.ts`): it answers "am I set up?" before it reconciles anything.
 *
 * Exit codes: 0 done, 1 an argument or host error, 2 no host URL. `doctor`, `check`, `help`, `init`
 * and `hook` answer without a host, because they are what a user runs before one is set.
 */

import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { ArtifactHost, ArtifactHostError, baseUrlProblem } from "./host.ts";
import { hostUrlFromEnv, identityWarnings, readConfig, type HeraldConfig } from "./config.ts";
import { check, checkPaths } from "./check.ts";
import { sessionIdFromEnv } from "./ledger.ts";
import { doctorLines } from "./doctor.ts";
import { hookLines } from "./hooks.ts";
import { initConfigFile } from "./init.ts";
import { labelLayers, labelSet, labelShowLines } from "./label.ts";
import { readConfigFile, writeConfigFile } from "./config-file.ts";
import { runSetup, projectNameFor, rawProjectName } from "./setup.ts";
import { fileURLToPath } from "node:url";
import { configPath } from "./paths.ts";
import {
	ACP_STATES,
	DEFAULT_BOARD,
	composeEnvelope,
	envelopeToCells,
	identityProblem,
	isExpired,
	type AcpState,
	type AcpType,
	type BoardShape,
	type Envelope,
} from "./core.ts";
import {
	INBOX_SLUG,
	REGISTRY_COLLECTION,
	REGISTRY_SLUG,
	agentKey,
	capKey,
	crewKey,
	inboxKey,
	inboxRecordKey,
	messageKeyStamp,
	mirrorKey,
	ownerKey,
	privateInboxSlug,
	roleKey,
	sanitize,
	seenKeyFor,
	tagKey,
} from "./keys.ts";

/**
 * Each verb's usage line: the one place its syntax is written. `USAGE` is these lines joined, and
 * `herald help <verb>` prints the one it names, so the two can never drift apart.
 */
const VERBS: Record<string, string> = {
	read: "herald read [--state open|all|<state>] [--board <slug>] [--since <iso>] [<id>]",
	ask: "herald ask <to> <body> [--topic <t>] [--ttl <ttl>] [--re <anchor>] [--notes <n>]",
	request: "herald request <to> <body> [--topic <t>] [--ttl <ttl>] [--re <anchor>]",
	answer: "herald answer <id> <body> [--topic <t>] [--to <to>]",
	decision: "herald decision <id> <body> [--topic <t>] [--to <to>]",
	announce: "herald announce <body> [--to <to>] [--topic <t>]",
	ack: "herald ack <id> [--note <n>] [--board <slug>]",
	state: "herald state <id> <state> [--board <slug>]   # flip a record's state AND move its mirror key",
	mirror: "herald mirror <id> [--board <slug>]",
	expire: "herald expire [--board <slug>]   # list open envelopes whose ttl has passed",
	doctor: "herald doctor [--board <slug>]   # am I set up? then reconcile records with mirror rows",
	check: "herald check [--board <slug>]... [--all]   # what moved on my boards since the last check",
	backfill: "herald backfill [--board <slug>]   # stamp mirrored_by/mirrored_at onto mirror rows missing them",
	register: "herald register [--tags a,b] [--cap c,d] [--role r] [--model m] [--wake <machine>]",
	who: "herald who [--cap <c>] [--tag <t>] [--role <r>] [--crew <name>]",
	"inbox-init": "herald inbox-init [--allow a,b]    # create my own restricted inbox artifact",
	inbox: "herald inbox        # read my inbox, and remember which rows it has seen",
	send: "herald send <to> <body> [--topic <t>] [--re <anchor>] [--ttl <ttl>]",
	init: "herald init [--force]   # write ~/.config/2389/herald/config.toml from this shell's environment",
	setup: "herald setup [--host u] [--label l] [--skills all|none] [--hook|--no-hook] [--board b] [--yes] [--force]   # the interactive front door: host, label, skills, hook",
	label: "herald label [<name>] [--machine <name>]   # show how the label resolves, or set this project's (or the machine's)",
	hook: "herald hook install|uninstall claude-code | herald hook list   # the Stop hook that runs herald check every turn",
	help: "herald help [<verb>]   # the usage text, or one verb's line",
};

const USAGE = [
	"usage:",
	...Object.values(VERBS).map((line) => `       ${line}`),
	"",
	"--ttl takes a duration (45m, 2h, 3d) or an ISO timestamp; a duration becomes the deadline it names.",
].join("\n");

/** The verbs that put this session's identity on the board: the ones the identity warning guards. */
const WRITE_VERBS = new Set(["ask", "answer", "decision", "announce", "request", "ack", "state", "send", "register"]);

/** Flags the verbs take, each with a value. An unknown flag is an error, not a positional. */
const FLAGS = [
	"--board",
	"--state",
	"--topic",
	"--ttl",
	"--re",
	"--notes",
	"--note",
	"--to",
	"--file",
	"--tags",
	"--cap",
	"--role",
	"--model",
	"--tag",
	"--crew",
	"--allow",
	"--wake",
	"--since",
	"--host",
	"--label",
	"--machine",
	"--skills",
	"--no-hook",
	"--yes",
];

/** Flags that carry no value: the flag's presence is the whole of what it says. */
const BOOLEAN_FLAGS = new Set(["--all", "--force", "--hook", "--no-hook", "--yes"]);

/** A mistake in the arguments: the caller gets the message and the usage text, not a stack. */
export class UsageError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "UsageError";
	}
}

export interface Args {
	command?: string;
	positional: string[];
	flags: Record<string, string | undefined>;
	/** Every `--board` value, in order: `check` subscribes to all of them. */
	boards: string[];
	/** The board artifact's slug: the last `--board`, or the default. */
	board: string;
	/** Which states `read` shows: `open` by default, `all`, or one state's name. */
	state: string;
	/** Whether `--all` was passed: `check` delivers every entry, filter or no filter. */
	all: boolean;
	/** Whether `--force` was passed: `init` rewrites a config file that is already there. */
	force: boolean;
}

/** Split one argv into the verb, its positionals and its flags. Pure but for `--file`'s read. */
export function parseArgs(argv: string[], readFile: (path: string) => string = (path) => readFileSync(path, "utf8")): Args {
	const flags: Record<string, string | undefined> = {};
	const positional: string[] = [];
	const boards: string[] = [];
	let all = false;
	let force = false;
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index]!;
		if (arg === "--") {
			positional.push(...argv.slice(index + 1));
			break;
		}
		if (!arg.startsWith("--")) {
			positional.push(arg);
			continue;
		}
		if (BOOLEAN_FLAGS.has(arg)) {
			if (arg === "--all") all = true;
			if (arg === "--force") force = true;
			// --hook / --no-hook / --yes are setup's boolean flags: their presence is their value,
			// stored as "" so the flags map answers the way a valued flag would.
			if (arg === "--hook" || arg === "--no-hook" || arg === "--yes") flags[arg] = "";
			continue;
		}
		if (!FLAGS.includes(arg)) throw new UsageError(`unknown flag "${arg}"`);
		const value = argv[++index];
		if (value === undefined) throw new UsageError(`${arg} needs a value`);
		flags[arg] = value;
		if (arg === "--board") boards.push(value);
	}
	const command = positional.shift();
	const file = flags["--file"];
	if (file) {
		// The file IS the body: a second positional would be a mistake (pi-pack's o7r291w1 bug —
		// a stray word swallowed as the body, the file's content dropped). Refuse it.
		if (positional.length > 1) throw new UsageError("--file is the body: pass no second positional argument");
		positional.push(readFile(file).trim());
	}
	return {
		command,
		positional,
		flags,
		boards,
		board: boards.at(-1) ?? DEFAULT_BOARD.slug,
		state: flags["--state"] ?? "open",
		all,
		force,
	};
}

/** Everything one verb needs: where to write, who it is, what time it is, where lines go. */
interface BoardIo {
	host: ArtifactHost;
	config: HeraldConfig;
	board: string;
	shape: BoardShape;
	now: () => Date;
	log: (line: string) => void;
}

export interface CliContext {
	env?: Record<string, string | undefined>;
	cwd?: string;
	/** The clock, injected so a test can drive time. */
	now?: () => Date;
	log?: (line: string) => void;
	/** A host to use instead of building one from the environment (tests inject a canned one). */
	host?: ArtifactHost;
	/** Answers to setup's questions, in order (tests inject a script; a TTY run prompts). */
	answers?: (question: string, options: string[]) => string;
}

/** Run one command line. Answers the exit code; errors go to stderr (or to `log`, when a test captures them). */
export async function run(argv: string[], ctx: CliContext = {}): Promise<number> {
	const log = ctx.log ?? ((line: string) => console.log(line));
	const warn = (line: string) => (ctx.log ? ctx.log(line) : console.error(line));
	const now = ctx.now ?? (() => new Date());
	try {
		const args = parseArgs(argv);
		if (!args.command) throw new UsageError("no verb");
		// help, init and hook come before the config: init is how a machine gets one, and a hook runs
		// `herald check`, which needs no host at all.
		if (args.command === "help") {
			helpLines(args.positional[0], log);
			return 0;
		}
		if (args.command === "init") {
			for (const line of initConfigFile({ env: ctx.env, path: configPath(ctx.env), force: args.force })) log(line);
			return 0;
		}
		if (args.command === "hook") {
			const [action, harness] = args.positional;
			const lines = hookLines(action, harness, { env: ctx.env, boards: args.boards });
			for (const line of lines) log(line);
			return 0;
		}
		if (args.command === "setup") {
			const env = ctx.env ?? process.env;
			const path = configPath(env);
			const yes = args.flags["--yes"] === "";
			const answers = ctx.answers ?? (process.stdin.isTTY ? interactiveAnswers() : undefined);
			// The whoami lookup that names the login candidate needs a host client: build one for the
			// resolved URL when the caller did not inject one. A failed lookup degrades inside
			// runSetup (its whoami is caught), so setup never dies for want of a registry peek.
			// hostUrlFromEnv skips blank values, the way every other command resolves the host.
			const setupHostUrl = args.flags["--host"] ?? hostUrlFromEnv(env);
			const setupHost = ctx.host ?? (setupHostUrl ? new ArtifactHost(setupHostUrl, undefined, { agentLabel: args.flags["--label"] }) : undefined);
			try {
				const outcome = await runSetup({
					env,
					cwd: ctx.cwd ?? process.cwd(),
					flags: {
						hostUrl: args.flags["--host"],
						label: args.flags["--label"],
						boards: args.boards,
						skills: args.flags["--skills"],
						hook: args.flags["--hook"] === "" ? true : args.flags["--no-hook"] === "" ? false : undefined,
						yes,
						force: args.force,
					},
					host: setupHost,
					file: readConfigFile(path),
					answers,
					cliPath: cliFileUrl(),
				});
				writeConfigFile(path, outcome.config);
				for (const line of outcome.lines) log(line);
				// An accepted hook offer installs right here: setup is the whole path, not a hint sheet.
				if (outcome.installHook) {
					for (const line of hookLines("install", "claude-code", { env, boards: outcome.hookBoards })) log(line);
				}
				// Name the layer the label landed in — the receipt is the one place a reader learns
				// the write's scope, and "label undefined" is a bug report waiting for its reader.
				const labelClause =
					outcome.labelLayer === "project"
						? `label ${outcome.config.projects?.[outcome.labelProjectKey ?? ""] ?? ""} in [project.${outcome.labelProjectKey}]`
						: outcome.config.label !== undefined
							? `label ${outcome.config.label} as the machine default`
							: undefined;
				log(`config: wrote ${path} (host ${outcome.config.host}${labelClause ? `, ${labelClause}` : ""})`);
				const identity = readConfig(env, { cwd: ctx.cwd ?? process.cwd(), configFile: path, flags: {} }).identity;
				log(`  writes carry ${identity}`);
				return 0;
			} finally {
				// Setup's questions are over, failed or not: end stdin's only active handle so the
				// process can exit instead of waiting on an interface nobody reads again.
				(answers as AnswerWithClose | undefined)?.close?.();
			}
		}
		if (args.command === "label") {
			// Like init, label owns the config file: it reads and writes it before the normal config
			// resolution, because its job is to show and change what that resolution will answer.
			const env = ctx.env ?? process.env;
			const path = configPath(env);
			const file = readConfigFile(path);
			const cwd = ctx.cwd ?? process.cwd();
			const project = rawProjectName(cwd);
			const projectKey = projectNameFor(cwd);
			const set = args.positional[0];
			// --machine <name> is the machine-wide set form: a valued flag that implies set, since
			// --machine is already a valued global override flag in the shared grammar. A positional
			// name alongside it is ambiguous — refuse instead of silently preferring one layer.
			const machineWide = args.flags["--machine"] !== undefined;
			if (machineWide && set) {
				throw new UsageError("pass either herald label <name> (this project) or herald label --machine <name> (machine default), not both");
			}
			if (!set && !machineWide) {
				// This invocation's own --label participates, exactly as it would in a write.
				const flags = { agentLabel: args.flags["--label"] };
				const config = readConfig(env, { cwd, configFile: path, flags });
				const { layers, winner } = labelLayers({ cwd, flags, env, file });
				for (const line of labelShowLines({ identity: config.identity, project, machine: config.machine, layers, winner })) log(line);
				return 0;
			}
			if (machineWide) {
				const { values, lines } = labelSet({ name: args.flags["--machine"]!, machineWide: true, project, projectKey, file, path });
				writeConfigFile(path, values);
				for (const line of lines) log(line);
				const after = readConfig(env, { cwd, configFile: path, flags: {} });
				log(`  writes will carry ${after.identity}${after.agentLabel !== args.flags["--machine"]! ? ` (not "${args.flags["--machine"]!}": an override wins — herald label shows the chain)` : ""}`);
				return 0;
			}
			const { values, lines } = labelSet({ name: set, machineWide: false, project, projectKey, file, path });
			writeConfigFile(path, values);
			for (const line of lines) log(line);
			// Resolve the identity the way any later command will: through the full precedence chain
			// against the just-written file. An environment label still wins, and the receipt must
			// say what a write would ACTUALLY carry, not the name just written.
			const after = readConfig(env, { cwd, configFile: path, flags: {} });
			log(`  writes will carry ${after.identity}${after.agentLabel !== set ? ` (not "${set}": an override wins — herald label shows the chain)` : ""}`);
			return 0;
		}
		const config = readConfig(ctx.env, {
			cwd: ctx.cwd,
			configFile: configPath(ctx.env),
			flags: { hostUrl: args.flags["--host"], agentLabel: args.flags["--label"], machine: args.flags["--machine"] },
		});
		if (args.command === "doctor") {
			const urlProblem = config.hostUrl ? baseUrlProblem(config.hostUrl) : undefined;
			const host =
				ctx.host ??
				(config.hostUrl && !urlProblem
					? new ArtifactHost(config.hostUrl, undefined, { agentLabel: config.agentLabel })
					: undefined);
			const lines = await doctorLines({ config, board: args.board, shape: DEFAULT_BOARD, host, now, env: ctx.env });
			for (const line of lines) log(line);
			return 0;
		}
		// A write carries this session's identity onto the board. Say so, once, on stderr — never ask.
		if (WRITE_VERBS.has(args.command)) {
			for (const warning of identityWarnings(config)) warn(`herald: ${warning}`);
		}
		// check reads this machine's journal and nothing else: no host, no network, no waiting.
		if (args.command === "check") {
			const sessionId = sessionIdFromEnv(ctx.env);
			const result = await check({ boards: args.boards, all: args.all, sessionId, paths: checkPaths(ctx.env) });
			for (const line of result.lines) log(line);
			return 0;
		}
		let host = ctx.host;
		if (!host) {
			if (!config.hostUrl) {
				warn("herald: no host URL — set HERALD_HOST_URL (ARTIFACT_HOST_URL also works)");
				return 2;
			}
			host = new ArtifactHost(config.hostUrl, undefined, { agentLabel: config.agentLabel, sessionId: sessionIdFromEnv(ctx.env) });
		}
		await dispatch(args, { host, config, board: args.board, shape: DEFAULT_BOARD, now, log });
		return 0;
	} catch (error) {
		if (error instanceof UsageError) {
			warn(error.message);
			warn(USAGE);
			return 1;
		}
		if (error instanceof ArtifactHostError) {
			warn(`herald: ${error.message}`);
			return 1;
		}
		warn(`herald: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
}

/**
 * The usage text, or the one verb's line. `herald help <verb>` reads the same `VERBS` map that
 * builds `USAGE`, so a new verb cannot be documented in one place and missing from the other.
 * An unknown verb is a usage error, which prints the whole list after the message.
 */
function helpLines(verb: string | undefined, log: (line: string) => void): void {
	if (!verb) {
		for (const line of USAGE.split("\n")) log(line);
		return;
	}
	const line = VERBS[verb];
	if (!line) throw new UsageError(`no verb "${verb}"`);
	log(`usage: ${line}`);
}

async function dispatch(args: Args, io: BoardIo): Promise<void> {
	const { host, config, shape, log, now } = io;
	const me = config.identity;

	/** §8 attribution: the mirror row says who ran the pen, not who sent the envelope. */
	const writeMirror = async (id: string, cells: Record<string, unknown>): Promise<void> => {
		const state = (cells.state as AcpState) ?? "open";
		const row: Record<string, unknown> = { acp: 1, id, mirrored_by: me, mirrored_at: now().toISOString() };
		// The row's own cells win over the stamps, as pi-pack writes them.
		Object.assign(row, cells);
		await host.setDataRow(io.board, shape.table, mirrorKey(state, id), row);
	};

	/** A store collection's rows, whatever the answer's other fields are. */
	const rowsOf = async (
		slug: string,
		collection: string,
		options: { prefix?: string; limit?: number } = {},
	): Promise<Array<{ key: string; value: Record<string, unknown> }>> => {
		const answer = (await host.dataCollection(slug, collection, options)) as {
			items?: Array<{ key: string; value: Record<string, unknown> }>;
		};
		return answer.items ?? [];
	};

	/** The board's records, read out of the database table `shape.table` names. */
	const recordsOf = async (): Promise<Array<{ id: string; cells: Record<string, unknown> }>> => {
		const content = await host.content(io.board);
		const parsed = JSON.parse(content.body) as {
			tables?: Array<{ id: string; records: Array<{ id: string; cells: Record<string, unknown> }> }>;
		};
		const table = parsed.tables?.find((candidate) => candidate.id === shape.table);
		if (!table) throw new Error(`no table ${shape.table} on ${io.board}`);
		return table.records;
	};

	const recordOf = async (id: string): Promise<{ id: string; cells: Record<string, unknown> }> => {
		const record = (await recordsOf()).find((candidate) => candidate.id === id);
		if (!record) throw new Error(`no record ${id} on ${io.board}`);
		return record;
	};

	/** Mirror the CURRENT row for `id`: the state move alone is not an envelope (§8 needs both sides). */
	const mirrorFromRow = async (id: string): Promise<void> => {
		const record = await recordOf(id);
		await writeMirror(id, record.cells);
	};

	/** The id the host minted for a new record. A host that answers none is an error, not an empty id. */
	const mintedId = (posted: { ids?: unknown }): string => {
		const ids = Array.isArray(posted.ids) ? posted.ids : [];
		const id = ids[0];
		if (typeof id !== "string" || !id) throw new Error("the host did not answer the new record's id");
		return id;
	};

	/** Where a delivery goes: the recipient's registered private inbox when they have one, else the shared inbox. */
	const inboxTargetFor = async (to: string): Promise<string> => {
		const rows = await rowsOf(REGISTRY_SLUG, REGISTRY_COLLECTION, { prefix: inboxRecordKey(to) });
		const record = rows.find((row) => row.key === inboxRecordKey(to))?.value as { slug?: string } | undefined;
		return record?.slug ?? INBOX_SLUG;
	};

	/** One delivery: a row in the recipient's inbox collection, keyed so rows sort in write order. */
	const deliver = async (to: string, envelope: Envelope, key?: string): Promise<void> => {
		const rowKey = key ?? messageKeyStamp(now());
		const row: Record<string, unknown> = { acp: 1, id: rowKey, written_by: me };
		Object.assign(row, envelope, { state: "open" });
		await host.setDataRow(await inboxTargetFor(to), inboxKey(to), rowKey, row);
	};

	/** Members of a registered crew, or undefined when <name> is not a crew (so it is a plain address). */
	const crewMembers = async (name: string): Promise<string[] | undefined> => {
		const memberRows = await rowsOf(REGISTRY_SLUG, REGISTRY_COLLECTION, { prefix: `crewmember.${sanitize(name)}.` });
		if (memberRows.length > 0) {
			return memberRows.map((row) => String((row.value as { identity?: unknown }).identity ?? row.key.slice(row.key.lastIndexOf(".") + 1)));
		}
		const crewRows = await rowsOf(REGISTRY_SLUG, REGISTRY_COLLECTION, { prefix: crewKey(name) });
		const record = crewRows.find((row) => row.key === crewKey(name))?.value as { members?: string[] } | undefined;
		return record ? record.members ?? [] : undefined;
	};

	const listOf = (value: string | undefined): string[] =>
		(value ?? "")
			.split(",")
			.map((part) => part.trim())
			.filter(Boolean);

	switch (args.command) {
		case "read": {
			const boardRows = await rowsOf(io.board, shape.table);
			const one = args.positional[0];
			if (one) {
				// Every store key begins with the state (`open.<id>`), so a prefix read cannot find an
				// id on its own: match the id inside the key instead.
				const exact = boardRows.find((row) => row.key.slice(row.key.indexOf(".") + 1) === one);
				if (!exact) {
					log(`read-one ${one}: no envelope with that id on ${io.board}`);
					return;
				}
				const dot = exact.key.indexOf(".");
				const cells: Record<string, unknown> = { ...exact.value, state: exact.key.slice(0, dot) };
				const expired = isExpired(cells, now()) ? " [EXPIRED]" : "";
				log(`[${one}] ${cells.type} from:${cells.from} to:${cells.to} re:${cells.re ?? "-"}${expired}`);
				log(`    ${String(cells.body ?? "").replace(/\n/g, " ").slice(0, 160)}`);
				return;
			}
			const acks = new Map<string, string[]>();
			for (const row of boardRows) {
				if (!row.key.startsWith("ack.")) continue;
				// An ack key is `ack.<envelope id>.<aker>`; the envelope id carries no dot.
				const envelopeId = row.key.slice(4).split(".")[0]!;
				const by = String(row.value.by ?? "?");
				acks.set(envelopeId, [...(acks.get(envelopeId) ?? []), by]);
			}
			const wanted = args.state === "all" ? null : args.state;
			// --since filters the sweep: a key is `<state>.<stamp or id>`, so an ISO date truncates to the
			// key's compact form and the comparison stays a plain string compare. The state is the key's
			// own prefix, never a hardcoded `open.`: one spelling dropped every `answered.` row.
			const since = args.flags["--since"];
			const sinceStamp = since ? since.replace(/[-:T]/g, "").slice(0, 14) : undefined;
			const at = now();
			for (const row of boardRows) {
				if (row.key.startsWith("ack.")) continue;
				const dot = row.key.indexOf(".");
				const rowState = row.key.slice(0, dot);
				const id = row.key.slice(dot + 1);
				if (wanted && rowState !== wanted) continue;
				if (sinceStamp && id < sinceStamp) continue;
				const cells: Record<string, unknown> = { ...row.value, state: rowState };
				const who = acks.get(id);
				const expired = isExpired(cells, at) ? " [EXPIRED]" : "";
				log(
					`[${id}] ${cells.type} from:${cells.from} to:${cells.to} re:${cells.re ?? "-"}${expired}${who ? ` acks:${who.join(",")}` : ""}`,
				);
				log(`    ${String(cells.body ?? "").replace(/\n/g, " ").slice(0, 160)}`);
			}
			return;
		}
		case "ask":
		case "request":
		case "announce": {
			// announce names no recipient, so its body comes first and the address is `all` unless
			// --to says otherwise. (pi-pack's CLI read `announce <body>` as `to` and then failed.)
			const announce = args.command === "announce";
			const to = announce ? args.flags["--to"] ?? "all" : args.positional[0];
			const body = announce ? args.positional[0] : args.positional[1];
			if (!to || !body) throw new UsageError(`herald ${args.command} needs ${announce ? "<body>" : "<to> <body>"}`);
			const envelope = composeEnvelope({
				type: args.command as AcpType,
				from: me,
				to,
				topic: args.flags["--topic"] ?? "acp",
				re: args.flags["--re"],
				body,
				ttl: args.flags["--ttl"],
				notes: args.flags["--notes"],
				now: now(),
			});
			const posted = await host.appendRecords(io.board, shape.table, [{ cells: envelopeToCells(envelope, shape) }]);
			const id = mintedId(posted);
			await writeMirror(id, { ...envelope, state: "open" });
			log(`${args.command} ${id} posted and mirrored`);
			return;
		}
		case "answer":
		case "decision": {
			const [re, body] = args.positional;
			if (!re || !body) throw new UsageError(`herald ${args.command} needs <id> <body>`);
			const envelope = composeEnvelope({
				type: args.command as AcpType,
				from: me,
				to: args.flags["--to"] ?? "all",
				topic: args.flags["--topic"] ?? "acp",
				re,
				body,
				now: now(),
			});
			await host.setRecord(io.board, shape.table, re, { state: "answered" });
			// The mirror moves with the state; the old open. key must not linger as an orphan.
			await host.deleteDataRow(io.board, shape.table, mirrorKey("open", re)).catch(() => {});
			await mirrorFromRow(re);
			const posted = await host.appendRecords(io.board, shape.table, [{ cells: envelopeToCells(envelope, shape) }]);
			const id = mintedId(posted);
			await writeMirror(id, { ...envelope, state: "answered" });
			log(`${args.command} on ${re}, posted ${id}, both mirrored`);
			return;
		}
		case "ack": {
			const id = args.positional[0];
			if (!id) throw new UsageError("herald ack needs <id>");
			const note = args.flags["--note"];
			const key = `ack.${id}.${sanitize(me)}`;
			await host.setDataRow(io.board, shape.table, key, {
				acp: 1,
				ack: 1,
				id,
				by: me,
				at: now().toISOString(),
				...(note ? { note } : {}),
			});
			log(`acknowledged ${id} (${key})`);
			return;
		}
		case "mirror": {
			const id = args.positional[0];
			if (!id) throw new UsageError("herald mirror needs <id>");
			await mirrorFromRow(id);
			log(`mirrored ${id}`);
			return;
		}
		case "state": {
			const [id, state] = args.positional;
			if (!id || !state) throw new UsageError("herald state needs <id> <state>");
			if (!(ACP_STATES as readonly string[]).includes(state)) {
				throw new Error(`unknown state "${state}"; the vocabulary is ${ACP_STATES.join("/")}`);
			}
			await host.setRecord(io.board, shape.table, id, { state });
			// One breath, two surfaces (§8): the row moved, so the mirror key must move too.
			for (const other of ACP_STATES) {
				if (other !== state) await host.deleteDataRow(io.board, shape.table, mirrorKey(other, id)).catch(() => {});
			}
			await mirrorFromRow(id);
			log(`${id} -> ${state} (row + mirror moved)`);
			return;
		}
		case "expire": {
			const openRows = await rowsOf(io.board, shape.table, { prefix: "open." });
			const at = now();
			for (const row of openRows) {
				if (isExpired(row.value, at)) log(`[EXPIRED] ${row.key.slice("open.".length)}`);
			}
			return;
		}
		case "backfill": {
			const mirrorRows = await rowsOf(io.board, shape.table);
			let fixed = 0;
			for (const row of mirrorRows) {
				if (row.value.mirrored_by && row.value.mirrored_at) continue;
				await host.setDataRow(io.board, shape.table, row.key, {
					...row.value,
					mirrored_by: me,
					mirrored_at: now().toISOString(),
				});
				fixed++;
			}
			log(`backfilled ${fixed} of ${mirrorRows.length} mirror rows with ${me}`);
			return;
		}
		case "register": {
			// Descriptors are store rows: an idempotent upsert under a deterministic key, so a re-run
			// renews the descriptor instead of duplicating it.
			const problem = identityProblem(me);
			if (problem) throw new Error(`cannot register "${me}": ${problem}`);
			const renewed = now().toISOString();
			const tags = listOf(args.flags["--tags"]);
			const caps = listOf(args.flags["--cap"]);
			const roles = listOf(args.flags["--role"]);
			const wake = args.flags["--wake"];
			if (wake && !/^(?:session:)?[a-z0-9][a-z0-9-]*$/.test(wake)) {
				throw new Error(`--wake must be a machine name or session:<name> (lowercase, hyphens), got "${wake}"`);
			}
			await host.setDataRow(REGISTRY_SLUG, REGISTRY_COLLECTION, agentKey(me), {
				acp: 1,
				registry: 1,
				identity: me,
				model: args.flags["--model"],
				tags,
				...(wake ? { wake } : {}),
				status: "active",
				renewed_at: renewed,
			});
			if (roles.length > 0) {
				await host.setDataRow(REGISTRY_SLUG, REGISTRY_COLLECTION, ownerKey(me), {
					acp: 1,
					registry: 1,
					identity: me,
					kind: "agent",
					roles,
					renewed_at: renewed,
				});
			}
			for (const role of roles) {
				await host.setDataRow(REGISTRY_SLUG, REGISTRY_COLLECTION, roleKey(role, me), { acp: 1, registry: 1, identity: me, role, renewed_at: renewed });
			}
			for (const tag of tags) {
				await host.setDataRow(REGISTRY_SLUG, REGISTRY_COLLECTION, tagKey(tag, me), { acp: 1, registry: 1, identity: me, tag, renewed_at: renewed });
			}
			for (const cap of caps) {
				await host.setDataRow(REGISTRY_SLUG, REGISTRY_COLLECTION, capKey(cap, me), { acp: 1, registry: 1, identity: me, capability: cap, renewed_at: renewed });
			}
			log(`registered ${me} (${tags.length} tags, ${caps.length} capabilities, ${roles.length} roles)`);
			return;
		}
		case "who": {
			const cap = args.flags["--cap"];
			const tag = args.flags["--tag"];
			const role = args.flags["--role"];
			const crew = args.flags["--crew"];
			const prefix = cap ? `cap.${cap}.` : tag ? `tag.${tag}.` : role ? `role.${role}.` : crew ? `crewmember.${crew}.` : "agent.";
			const registryRows = await rowsOf(REGISTRY_SLUG, REGISTRY_COLLECTION, { prefix });
			if (registryRows.length === 0) {
				log("nobody matches (registry empty or no claims under that filter)");
				return;
			}
			for (const row of registryRows) {
				const value = row.value;
				if (cap) log(`cap ${cap}: ${value.identity} (renewed ${value.renewed_at})`);
				else if (tag) log(`tag ${tag}: ${value.identity}`);
				else if (role) log(`role ${role}: ${value.identity} (renewed ${value.renewed_at})`);
				else if (crew) log(`crew ${crew}: ${value.identity} (renewed ${value.renewed_at})`);
				else log(`${value.identity} model:${value.model ?? "-"} tags:${(value.tags as string[] | undefined)?.join(",") ?? "-"} wake:${value.wake ?? "-"} renewed:${value.renewed_at}`);
			}
			return;
		}
		case "send": {
			// The address IS the inbox collection name. One row per send, keyed so rows sort in write order.
			const [to, body] = args.positional;
			if (!to || !body) throw new UsageError("herald send needs <to> <body>");
			const envelope = composeEnvelope({
				type: "handoff",
				from: me,
				to,
				topic: args.flags["--topic"] ?? "a2a",
				re: args.flags["--re"],
				body,
				ttl: args.flags["--ttl"],
				now: now(),
			});
			// A crew address fans out: `crew.<name>` (or a registered crew's bare name) resolves to one
			// delivery per member. The crew record stays the authority; a crew with no members is an
			// error, not a silent drop.
			const crewName = to.startsWith("crew.") ? to.slice("crew.".length) : to;
			const targets = await crewMembers(crewName);
			if (targets === undefined) {
				await deliver(to, envelope);
				log(`sent to ${to}'s inbox`);
				return;
			}
			if (targets.length === 0) throw new Error(`crew ${crewName} has no members to deliver to`);
			for (const member of targets) await deliver(member, envelope);
			log(`sent to crew ${crewName}: ${targets.join(", ")}`);
			return;
		}
		case "inbox-init": {
			// An address can own a RESTRICTED inbox artifact, shared with the logins it names. Grants are
			// per artifact, so the owner creates it and lists who may write.
			const allow = listOf(args.flags["--allow"]);
			const slug = privateInboxSlug(me);
			const page = `<!doctype html><meta charset="utf-8"><title>${me} inbox</title><p>Private inbox for ${me}. Delivered rows live in the collection named after the address.`;
			await host.put(slug, page, {
				contentType: "text/html",
				kind: "page",
				visibility: allow.length > 0 ? "restricted" : "everyone",
				...(allow.length > 0 ? { allow } : {}),
			});
			await host.setDataRow(REGISTRY_SLUG, REGISTRY_COLLECTION, inboxRecordKey(me), {
				acp: 1,
				registry: 1,
				identity: me,
				slug,
				visibility: allow.length > 0 ? "restricted" : "everyone",
				allow,
				renewed_at: now().toISOString(),
			});
			log(`${me}'s inbox is ${slug} (${allow.length > 0 ? `restricted to ${allow.join(", ")}` : "everyone"})`);
			return;
		}
		case "inbox": {
			// Read my inbox in key order and dedupe by the seen ledger: the ledger is the guarantee, so a
			// row that was already read stays read even if the delivery is replayed.
			const myInbox = inboxKey(me);
			const privateSlug = await inboxTargetFor(me);
			const inboxRows = [
				...(privateSlug !== INBOX_SLUG ? await rowsOf(privateSlug, myInbox) : []),
				...(await rowsOf(INBOX_SLUG, myInbox)),
			];
			const seenKeys = new Set((await rowsOf(INBOX_SLUG, "seen")).map((row) => row.key));
			const fresh = inboxRows.filter((row) => !seenKeys.has(seenKeyFor(myInbox, row.key)));
			if (fresh.length === 0) {
				log("inbox empty (all rows seen)");
				return;
			}
			for (const row of fresh) {
				const written = String(row.value.written_by ?? "?");
				const claimed = String(row.value.from ?? "?");
				const mismatch = written !== claimed ? ` [from:${claimed} written_by:${written} — MISMATCH]` : "";
				log(`[${row.key}] ${row.value.type} from:${claimed}${mismatch}`);
				log(`    ${String(row.value.body ?? "").replace(/\n/g, " ").slice(0, 160)}`);
				// seen-before-act: write the ledger entry NOW; acting is the caller's turn.
				await host.setDataRow(INBOX_SLUG, "seen", seenKeyFor(myInbox, row.key), { at: now().toISOString(), by: me });
			}
			log(`(${fresh.length} new; seen-ledger updated — act on them, and the ledger keeps them from showing again)`);
			return;
		}
		default:
			throw new UsageError(`unknown verb "${args.command}"`);
	}
}

const invoked = process.argv[1];
if (invoked && import.meta.url === pathToFileURL(invoked).href) {
	process.exitCode = await run(process.argv.slice(2));
}

/**
 * The interactive answerer: one question at a time, from stdin, asynchronously — a blocking wait
 * would stop the stdin events that carry the answer from ever being processed. Blank takes the
 * first option (the default). A test injects `answers` instead of ever reaching this.
 */
function interactiveAnswers(): (question: string, options: string[]) => Promise<string> {
	// Raw stdin, no readline: readline's line editor re-delivers buffered lines when a prompt is
	// written outside it, which made answers lag one question behind in a real pty. Splitting the
	// raw stream on newlines is one rule with no editor behind it.
	const queue: string[] = [];
	let buffer = "";
	let ended = false;
	let waiter: (() => void) | undefined;
	const wake = () => {
		const pending = waiter;
		waiter = undefined;
		pending?.();
	};
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (chunk: string) => {
		if (envDebug()) console.error(`herald: [stdin] raw chunk: ${JSON.stringify(chunk)}`);
		buffer += chunk;
		let newlineAt = buffer.indexOf("\n");
		while (newlineAt !== -1) {
			// A pty delivers \n for Enter (the \r is the return key's carriage half); strip it.
			let line = buffer.slice(0, newlineAt);
			if (line.endsWith("\r")) line = line.slice(0, -1);
			buffer = buffer.slice(newlineAt + 1);
			if (envDebug()) console.error(`herald: [stdin] line event: ${JSON.stringify(line)}`);
			queue.push(line);
			newlineAt = buffer.indexOf("\n");
		}
		wake();
	});
	process.stdin.on("end", () => {
		ended = true;
		if (buffer !== "") queue.push(buffer); // a last line without its newline still counts
		buffer = "";
		wake();
	});
	process.stdin.on("error", () => {
		ended = true;
		wake();
	});
	const nextLine = async (): Promise<string> => {
		while (queue.length === 0) {
			if (ended) {
				// The answer stream ended (a script that piped fewer lines than questions): take the
				// question's default rather than dying mid-setup.
				return "";
			}
			// Sleep on an event, not a spin: the data/end handlers resolve the pending waiter, so an
			// idle prompt costs no CPU.
			await new Promise<void>((resolve) => {
				waiter = resolve;
			});
		}
		return queue.shift()!;
	};
	const answer = async (question: string, options: string[]) => {
		process.stdout.write(`${question}${options.length > 0 ? ` [${options[0]}]` : ""} `);
		const line = (await nextLine()).trim();
		return line || options[0]!;
	};
	// Expose the closer so the CLI can end stdin's only active handle when setup is done —
	// otherwise the process hangs after its receipt, waiting on an interface nobody reads.
	(answer as AnswerWithClose).close = () => process.stdin.pause();
	return answer;
}

/** An interactive answerer that can be closed when the run that opened it is over. */
interface AnswerWithClose {
	(question: string, options: string[]): Promise<string>;
	close?: () => void;
}

/** The CLI file setup resolves its skill source from: this running file, symlinks resolved, so
 * an npm bin link (a shim at /usr/local/bin/herald) finds the package's real dist/ and skills/. */
function cliFileUrl(): string {
	const entry = process.argv[1];
	const raw = entry ?? fileURLToPath(new URL("./cli.js", import.meta.url));
	try {
		return realpathSync(raw);
	} catch {
		return raw;
	}
}

/** Debug logging for the interactive answerer's stdin events: set HERALD_DEBUG to see them. */
function envDebug(): boolean {
	return process.env.HERALD_DEBUG === "1" || process.env.HERALD_DEBUG === "true";
}
