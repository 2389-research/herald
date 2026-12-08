/**
 * `herald doctor`: the front door. Answers "am I set up?" in one command — host, identity,
 * doorbell, visible boards — and then reports board drift the way it always has.
 *
 * Every section degrades. A machine with no host URL gets the local answer; a host that does not
 * answer is one line (each call is capped by `HOST_TIMEOUT_MS`, so doctor never hangs); a doorbell
 * log that is missing or old is a sentence, not an error. Nothing here throws for an offline
 * machine, so `herald doctor` is always the first command a new user can run.
 *
 * The identity line is the point of the command: it prints the exact `from` string a write would
 * carry, resolved the same way `readConfig` resolves it, next to what is missing to make it stable.
 */

import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { identityProblem, type AcpState, type BoardShape } from "./core.ts";
import { identityWarnings, type HeraldConfig } from "./config.ts";
import { ArtifactHost, baseUrlProblem } from "./host.ts";
import { mirrorKey } from "./keys.ts";
import { journalPath } from "./paths.ts";
import { SKILL_FOLDERS } from "./setup.ts";
import { existsSync as fileExists } from "node:fs";

/** The harnesses setup may have wired, and the marker that says one is installed. */
const HOOKED_HARNESSES: Array<{
	name: string;
	marker: (env: Record<string, string | undefined>) => string;
	/** True when the marker is a file inside the harness dir (its skills sit one level up). */
	skillsSibling: boolean;
}> = [
	{ name: "claude-code", marker: (env) => join(env.HOME?.trim() || homedir(), ".claude"), skillsSibling: false },
	{ name: "codex", marker: (env) => join(env.HOME?.trim() || homedir(), ".codex", "config.toml"), skillsSibling: true },
	{ name: "pi", marker: (env) => join(env.PI_CODING_AGENT_DIR?.trim() || join(env.HOME?.trim() || homedir(), ".pi", "agent")), skillsSibling: false },
	{ name: "cursor", marker: (env) => join(env.HOME?.trim() || homedir(), ".cursor"), skillsSibling: false },
];

/** The harness lines: which harnesses are here, and whether herald's skills landed in them. */
function harnessLines(env: Record<string, string | undefined>): string[] {
	const found = HOOKED_HARNESSES.filter((entry) => fileExists(entry.marker(env)));
	if (found.length === 0) return ["harnesses: none found — herald setup installs skills into the ones it finds"];
	return found.map((entry) => {
		const marker = entry.marker(env);
		// Codex's marker is its config.toml, so its skills dir sits beside that file, not above it:
		// one dirname for the file, then skills. Every other marker IS the harness's root directory.
		const root = entry.skillsSibling ? dirname(marker) : marker;
		const skillsDir = join(root, "skills");
		const present = SKILL_FOLDERS.filter((skill) => fileExists(join(skillsDir, skill, "SKILL.md")));
		const shown = present.length > 0 ? `${present.length}/${SKILL_FOLDERS.length} skills` : "no herald skills";
		const hint = present.length === 0 ? ` — herald setup installs them` : "";
		return `harnesses: ${entry.name} (${shown})${hint}`;
	});
}

/** How many board slugs a listing shows when the board you would write to is not among them. */
const BOARD_SLUG_SAMPLE = 12;

export interface DoctorOptions {
	config: HeraldConfig;
	/** The board this CLI would write to. */
	board: string;
	shape: BoardShape;
	/** The host client when one can be built (a test injects a canned one). Absent means offline. */
	host?: ArtifactHost;
	now: () => Date;
	env?: Record<string, string | undefined>;
}

/** Every line `herald doctor` prints, in the order a user reads them. */
export async function doctorLines(options: DoctorOptions): Promise<string[]> {
	const { config, board, shape, host } = options;
	const now = options.now();
	const lines: string[] = [];

	// 1. Where the host is, and whether it answers.
	let reachable = false;
	const urlProblem = config.hostUrl ? baseUrlProblem(config.hostUrl) : undefined;
	if (urlProblem) {
		lines.push(`host: ${config.hostUrl} — ${urlProblem}`);
	} else if (!host) {
		lines.push("host: not set — export HERALD_HOST_URL (ARTIFACT_HOST_URL also works)");
	} else {
		try {
			const who = await host.whoami();
			reachable = true;
			const login = text(who.login) ?? text(who.account);
			lines.push(`host: ${host.baseUrl} — reachable${login ? `, you are ${login}` : ""}`);
		} catch (error) {
			lines.push(`host: ${host.baseUrl} — UNREACHABLE: ${messageOf(error)}`);
		}
	}

	// 2. Who a write would say it is, and what would make that identity stable.
	lines.push(`identity: ${config.identity}   # the from string every write carries`);
	if (config.labelSource && config.agentLabel) {
		const where =
			config.labelSource === "flag"
				? "--label on this command"
				: config.labelSource === "env"
					? "HERALD_AGENT_LABEL (PI_AGENT_LABEL also works)"
					: "the config file";
		lines.push(`label: ${config.agentLabel} — from ${where}   # herald label <name> changes it`);
	}
	for (const warning of identityWarnings(config)) lines.push(`warning: ${warning}`);
	const problem = identityProblem(config.identity);
	if (problem) lines.push(`warning: register will refuse this identity: ${problem}`);

	// 3. The doorbell daemon, from its log's mtime. Best effort: another harness may not run one.
	lines.push(doorbellLine(options.env ?? process.env, now));

	// 3b. The harnesses setup wired, and the skills it can see. Local reads only.
	lines.push(...harnessLines(options.env ?? process.env));

	if (!reachable || !host) {
		lines.push("boards: skipped — nothing to ask");
		lines.push("mirrors: skipped — nothing to ask (records vs mirror rows need the board)");
		return lines;
	}

	// 4. What this login can see, and whether the board is in it.
	try {
		const slugs = artifactSlugs(await host.listArtifacts());
		const mine = slugs.includes(board);
		lines.push(`boards: ${slugs.length} visible${mine ? `, including ${board}` : ""}`);
		if (!mine) {
			lines.push(`        ${board} is NOT visible — a write there fails; --board <slug> picks another`);
			lines.push(`        first slugs: ${sampleSlugs(slugs)}`);
		}
	} catch (error) {
		lines.push(`boards: unknown — the host did not list its artifacts: ${messageOf(error)}`);
	}

	// 5. The two surfaces of one write (§8): the board's records against its mirror rows.
	try {
		const report = await boardReport(host, board, shape);
		if (report.problems.length === 0) {
			lines.push(`mirrors: clean — ${report.records} records, ${report.mirrors} mirror rows, all attributed and in step`);
		} else {
			for (const line of report.problems) lines.push(line);
		}
	} catch (error) {
		lines.push(`mirrors: unknown — could not read board ${board}: ${messageOf(error)}`);
	}
	return lines;
}

/** The daemon's journal, read as a sentence: missing, running, or old enough to doubt.
 * The JOURNAL tail is the liveness signal, not daemon.log's mtime: the log only gains
 * lines on reconnects, so a healthy quiet daemon looks stale there (found 2026-12-03:
 * the local daemon was fine; herald's first cut called it stale for 25 h). */
function doorbellLine(env: Record<string, string | undefined>, now: Date): string {
	const journal = journalPath(env);
	if (!existsSync(journal)) {
		return `doorbell: no journal at ${journal} — no daemon runs here (pi-pack's doorbell writes this journal)`;
	}
	const minutes = Math.max(0, Math.round((now.getTime() - statSync(journal).mtime.getTime()) / 60_000));
	if (minutes < 10) return `doorbell: running — its journal was written ${minutes === 0 ? "just now" : `${minutes} min ago`} (${journal})`;
	return `doorbell: stale — its journal was last written ${Math.round(minutes / 60)} h ago, so the daemon may have stopped (${journal})`;
}

/** The slugs out of the artifact list's answer, skipping entries that carry none. */
function artifactSlugs(answer: Record<string, unknown>): string[] {
	const list = Array.isArray(answer.artifacts) ? answer.artifacts : [];
	const slugs: string[] = [];
	for (const entry of list) {
		const slug = entry && typeof entry === "object" ? text((entry as Record<string, unknown>).slug) : undefined;
		if (slug) slugs.push(slug);
	}
	return slugs;
}

function sampleSlugs(slugs: string[]): string {
	const shown = slugs.slice(0, BOARD_SLUG_SAMPLE).join(", ");
	return slugs.length > BOARD_SLUG_SAMPLE ? `${shown}, …` : shown || "(none)";
}

interface BoardReport {
	problems: string[];
	records: number;
	mirrors: number;
}

/**
 * The board read both ways: the database table's records, and the store's mirror rows keyed
 * `<state>.<id>`. A missing, stale, unattributed or orphaned row is a problem; ack rows are
 * nobody's orphan, because they outlive the envelope on purpose.
 */
async function boardReport(host: ArtifactHost, board: string, shape: BoardShape): Promise<BoardReport> {
	const content = await host.content(board);
	const parsed = JSON.parse(content.body) as {
		tables?: Array<{ id: string; records: Array<{ id: string; cells: Record<string, unknown> }> }>;
	};
	const table = parsed.tables?.find((candidate) => candidate.id === shape.table);
	if (!table) throw new Error(`no table ${shape.table} on ${board}`);
	const answer = (await host.dataCollection(board, shape.table)) as {
		items?: Array<{ key: string; value: Record<string, unknown> }>;
	};
	const mirrorRows = answer.items ?? [];
	const mirrorByKey = new Map(mirrorRows.map((row) => [row.key, row.value]));

	const problems: string[] = [];
	for (const record of table.records) {
		const cells = record.cells ?? {};
		if (Object.keys(cells).length === 0) {
			problems.push(`empty record ${record.id}: no cells at all — not an envelope; decide: delete or backfill`);
			continue;
		}
		const state = String(cells.state ?? "open") as AcpState;
		const key = mirrorKey(state, record.id);
		const mirrorValue = mirrorByKey.get(key);
		if (!mirrorValue) {
			problems.push(`missing mirror: ${key} (database row exists, mirror does not)`);
			continue;
		}
		if (!mirrorValue.mirrored_by || !mirrorValue.mirrored_at) {
			problems.push(`unattributed mirror: ${key} — missing mirrored_by/mirrored_at (§8 v4)`);
		}
		for (const field of ["type", "from", "to", "topic", "body", "state"]) {
			if (cells[field] !== undefined && mirrorValue[field] !== cells[field]) {
				problems.push(`stale mirror: ${key} — field ${field} differs from the database row`);
				break;
			}
		}
	}
	const recordIds = new Set(table.records.map((record) => record.id));
	for (const key of mirrorByKey.keys()) {
		if (key.startsWith("ack.")) continue;
		const id = key.slice(key.indexOf(".") + 1);
		if (!recordIds.has(id)) problems.push(`orphan mirror: ${key} — no database record behind it`);
	}
	return { problems, records: table.records.length, mirrors: mirrorRows.length };
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
