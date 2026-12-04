/**
 * `herald hook …`: the turn-boundary wake floor for a harness that has no timer.
 *
 * pi wakes a session by itself (pi-pack's `acp-wake` tails this machine's doorbell journal). Claude
 * Code cannot be pushed into a live session — verified 2026-12-02 in pi-pack's gossip design — so
 * its floor is a Stop hook: at every turn boundary Claude Code runs a command, and what that command
 * prints can come back to the model. The command is a generated shell script that runs
 * `herald check` for the boards the install named, and answers the one thing a Stop hook can say:
 * `{"decision": "block", "reason": "ACP wake: <the pointer lines>"}`. No news prints nothing.
 *
 * Herald writes exactly one entry into the harness's settings file — read, modify, write — and
 * refuses a file it cannot parse. Everything else in that file is somebody else's setting.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hooksDir } from "./paths.ts";

/** The harnesses `herald hook` knows how to wire. One, because one has a documented Stop hook. */
const HARNESSES = ["claude-code"] as const;

/** The prefix on the feedback text, so an agent sees where it came from. */
export const WAKE_PREFIX = "ACP wake: ";

/** A board slug a `--board` flag may name: the artifact slug charset, nothing a shell would split. */
const BOARD_SLUG = /^[A-Za-z0-9._-]+$/;

/**
 * Claude Code's settings file: `$CLAUDE_CONFIG_DIR/settings.json`, else `~/.claude/settings.json`.
 * `CLAUDE_CONFIG_DIR` is honored because Claude Code itself honors it.
 */
export function claudeSettingsPath(env: Record<string, string | undefined> = process.env): string {
	const dir = env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude");
	return join(dir, "settings.json");
}

/** The generated script that runs `herald check` at every turn boundary. */
export function claudeCodeStopScriptPath(env: Record<string, string | undefined> = process.env): string {
	return join(hooksDir(env), "claude-code-stop.sh");
}

/** The command a settings file stores: the script, run through `sh` so it needs no exec bit. */
export function claudeCodeHookCommand(scriptPath: string): string {
	return `sh ${shQuote(scriptPath)}`;
}

export interface HookOptions {
	env?: Record<string, string | undefined>;
	/** The boards this hook watches: at least one, or the hook would watch nothing. */
	boards?: string[];
	/** The herald CLI the hook runs. Defaults to the CLI that is running this install. */
	cliPath?: string;
	/** The settings file to edit. Defaults to the harness's own. */
	settingsPath?: string;
}

/**
 * `herald hook install|uninstall|list [<harness>]`: the one place the sub-verbs are spelled, so the
 * usage line, the CLI and the tests cannot drift apart.
 */
export function hookLines(action: string | undefined, harness: string | undefined, options: HookOptions = {}): string[] {
	if (action === "list") return hooksList(options);
	if (action !== "install" && action !== "uninstall") {
		throw new Error("herald hook needs install, uninstall or list — \"herald help hook\" shows the line");
	}
	if (!harness || !(HARNESSES as readonly string[]).includes(harness)) {
		throw new Error(
			`herald hook ${action} needs a harness: ${HARNESSES.join(", ")}${harness ? ` (got "${harness}")` : ""}`,
		);
	}
	return action === "install" ? installClaudeCodeHook(options) : uninstallClaudeCodeHook(options);
}

/**
 * Install (or renew) the Stop hook: write the script, then add herald's one entry to the settings
 * file. Answers the lines to print. Refuses a settings file that does not parse, an empty board
 * list, and a board name the shell would split.
 */
export function installClaudeCodeHook(options: HookOptions = {}): string[] {
	const env = options.env ?? process.env;
	const boards = boardsOf(options.boards);
	const settingsPath = options.settingsPath ?? claudeSettingsPath(env);
	const scriptPath = claudeCodeStopScriptPath(env);
	const cliPath = options.cliPath ?? invokedCli();
	const command = claudeCodeHookCommand(scriptPath);

	const settings = readSettings(settingsPath);
	const groups = stopGroups(settings, settingsPath);
	const alreadyThere = groups.some((group) => groupCommands(group).includes(command));

	// The settings file was read and validated above, so a file that will not parse never gets a
	// script. The script is written before the entry that calls it, so no reader ever sees a hook
	// pointing at a file that is not there.
	mkdirSync(dirname(scriptPath), { recursive: true });
	writeFileSync(scriptPath, claudeCodeStopScript({ cliPath, boards }));
	chmodSync(scriptPath, 0o755);

	if (!alreadyThere) groups.push({ hooks: [{ type: "command", command }] });
	writeSettings(settingsPath, setStopGroups(settings, groups));

	return [
		`herald: ${alreadyThere ? "renewed" : "installed"} the Claude Code Stop hook`,
		`  script:   ${scriptPath}`,
		`  settings: ${settingsPath} (${alreadyThere ? "the existing Stop entry kept" : "Stop group added"}, the rest of the file untouched)`,
		`  boards:   ${boards.join(", ")}`,
		`  at every turn boundary it runs herald check ${boards.map((board) => `--board ${board}`).join(" ")}` +
			`; news comes back as "${WAKE_PREFIX}…", no news says nothing`,
	];
}

/**
 * Remove exactly the entry herald added (matched on its command string) and the generated script.
 * Another tool's Stop hook, and every other key in the file, stays as it was.
 */
export function uninstallClaudeCodeHook(options: HookOptions = {}): string[] {
	const env = options.env ?? process.env;
	const settingsPath = options.settingsPath ?? claudeSettingsPath(env);
	const scriptPath = claudeCodeStopScriptPath(env);
	const command = claudeCodeHookCommand(scriptPath);
	const lines: string[] = [];

	if (existsSync(settingsPath)) {
		const settings = readSettings(settingsPath);
		const groups = stopGroups(settings, settingsPath);
		const kept: unknown[] = [];
		let removed = 0;
		for (const group of groups) {
			const hooks = groupHooks(group);
			if (!hooks) {
				kept.push(group); // not a shape herald writes: leave it alone
				continue;
			}
			const remaining = hooks.filter((hook) => hookCommand(hook) !== command);
			removed += hooks.length - remaining.length;
			if (remaining.length === 0 && hooks.length !== 0) continue;
			kept.push(remaining.length === hooks.length ? group : { ...(group as Record<string, unknown>), hooks: remaining });
		}
		if (removed > 0) {
			writeSettings(settingsPath, setStopGroups(settings, kept));
			const count = removed === 1 ? "1 entry" : `${removed} entries`;
			lines.push(`herald: removed the Claude Code Stop hook from ${settingsPath} (${count}, the rest untouched)`);
		} else {
			lines.push(`herald: no herald Stop hook in ${settingsPath} — nothing to remove`);
		}
	} else {
		lines.push(`herald: no settings file at ${settingsPath} — nothing to remove`);
	}

	if (existsSync(scriptPath)) {
		rmSync(scriptPath);
		lines.push(`  removed ${scriptPath}`);
	}
	return lines;
}

/** What `herald hook list` prints: each harness, whether herald's entry is there, and its boards. */
export function hooksList(options: HookOptions = {}): string[] {
	const env = options.env ?? process.env;
	const settingsPath = options.settingsPath ?? claudeSettingsPath(env);
	const scriptPath = claudeCodeStopScriptPath(env);
	const command = claudeCodeHookCommand(scriptPath);

	let present: boolean | undefined;
	let detail = "";
	try {
		const settings = readSettings(settingsPath);
		present = stopGroups(settings, settingsPath).some((group) => groupCommands(group).includes(command));
	} catch (error) {
		detail = ` — cannot read it: ${messageOf(error)}`;
	}

	if (present === undefined) return [`claude-code: unknown${detail}`];
	if (!present) {
		return [`claude-code: not installed — run "herald hook install claude-code --board <slug>" (settings: ${settingsPath})`];
	}
	const boards = existsSync(scriptPath) ? boardsInScript(readFileSync(scriptPath, "utf8")) : [];
	const target = existsSync(scriptPath) ? scriptPath : `${scriptPath} (MISSING — re-run the install)`;
	return [
		`claude-code: installed — Stop runs ${command}`,
		`  script:   ${target}`,
		`  boards:   ${boards.length > 0 ? boards.join(", ") : "(none found — re-run the install)"}`,
		`  settings: ${settingsPath}`,
	];
}

/**
 * The generated wrapper. It sets no `HERALD_*` variable: herald resolves its own config, so the
 * hook keeps working when a session's environment does not carry the exports. Its output is the
 * pointer lines only — never a payload — because hook feedback goes straight into a model's turn.
 */
export function claudeCodeStopScript(options: { cliPath: string; boards: string[] }): string {
	return [
		"#!/bin/sh",
		"# Generated by `herald hook install claude-code`. `herald hook uninstall claude-code` removes it.",
		"#",
		"# Claude Code runs this at every turn boundary (a Stop hook). It asks `herald check` what moved",
		`# on the boards named below (${options.boards.join(", ")}), and when anything did it answers with the one`,
		"# thing a Stop hook can say to the model:",
		`#   {"decision": "block", "reason": "${WAKE_PREFIX}<the wake lines>"}`,
		"#",
		"# No news means no output and exit 0, so a quiet board costs a turn nothing. A herald failure is",
		"# quiet here too: its message goes to stderr and the turn goes on — a setup problem must never",
		"# hold a session hostage. The reason carries the pointer lines `herald check` prints (slug, who",
		"# wrote, what moved), never a payload: the model reads the board itself.",
		"#",
		"# No HERALD_* variable is set here on purpose: herald resolves its own configuration when it runs",
		"# (~/.config/2389/herald/config.toml, then the environment). To change the boards, edit the check",
		"# line below or re-run `herald hook install claude-code --board <slug>`.",
		"",
		`cli=${shQuote(options.cliPath)}`,
		`out=$(node "$cli" check ${options.boards.map((board) => `--board ${board}`).join(" ")})`,
		"",
		'if [ -z "$out" ]; then',
		"  exit 0",
		"fi",
		"",
		"# JSON holds one string: escape backslashes and quotes, then join the lines with a literal \\n.",
		String.raw`reason=$(printf '%s' "$out" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/$/\\n/' | tr -d '\n')`,
		String.raw`printf '{"decision":"block","reason":"${WAKE_PREFIX}%s"}\n' "$reason"`,
		"",
	].join("\n");
}

/** At least one board, each a slug a shell will not split: a hook that watches nothing is refused. */
function boardsOf(boards: string[] | undefined): string[] {
	if (!boards || boards.length === 0) {
		throw new Error(
			"herald hook install claude-code needs --board <slug> (miss nothing: name each board you watch). " +
				"A hook with no board watches nothing and would never speak — subscriptions are flags, never the config file",
		);
	}
	for (const board of boards) {
		if (!BOARD_SLUG.test(board)) throw new Error(`--board "${board}" is not a board slug (letters, digits, dot, dash, underscore)`);
	}
	return boards;
}

/** The CLI a hook should run: the entry point this install runs from, e.g. `<prefix>/dist/cli.js`. */
function invokedCli(): string {
	const entry = process.argv[1];
	if (entry) return entry;
	return fileURLToPath(new URL("./cli.js", import.meta.url));
}

/** The boards a generated script subs to, read back out of its check line. */
function boardsInScript(text: string): string[] {
	return [...text.matchAll(/--board ([A-Za-z0-9._-]+)/g)].map((match) => match[1]!);
}

type Settings = Record<string, unknown>;

/** The settings file's object. Missing is an empty one; unparseable is an error, never a rewrite. */
function readSettings(path: string): Settings {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw new Error(`cannot read ${path}: ${messageOf(error)}`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw new Error(`${path} is not valid JSON (${messageOf(error)}); herald will not rewrite a file it cannot read — fix it or move it aside`);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error(`${path} must hold a JSON object; herald will not rewrite it`);
	}
	return parsed as Settings;
}

function writeSettings(path: string, settings: Settings): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`);
}

/** The `hooks` object, created on demand; another tool's events stay in it untouched. */
function hooksObject(settings: Settings, path: string): Settings {
	const hooks = settings.hooks;
	if (hooks === undefined) {
		const created: Settings = {};
		settings.hooks = created;
		return created;
	}
	if (typeof hooks !== "object" || hooks === null || Array.isArray(hooks)) {
		throw new Error(`${path}: "hooks" must be an object of event names; herald will not rewrite it`);
	}
	return hooks as Settings;
}

/** The Stop event's groups. Absent is empty; anything that is not an array is refused. */
function stopGroups(settings: Settings, path: string): unknown[] {
	const stop = hooksObject(settings, path).Stop;
	if (stop === undefined) return [];
	if (!Array.isArray(stop)) throw new Error(`${path}: "hooks.Stop" must be an array of hook groups; herald will not rewrite it`);
	return stop;
}

/** Put the groups back, dropping `hooks`/`Stop` when nothing is left rather than leaving an empty one.
 * The `hooks` object has already been validated by `stopGroups` at every call site, so the path
 * below is only ever used for the "must be an object" error that cannot happen here. */
function setStopGroups(settings: Settings, groups: unknown[]): Settings {
	const hooks = hooksObject(settings, "<already read>");
	if (groups.length > 0) {
		hooks.Stop = groups;
		return settings;
	}
	delete hooks.Stop;
	if (Object.keys(hooks).length === 0) delete settings.hooks;
	return settings;
}

/** One group's hook list, or `undefined` when the group is not the shape herald writes. */
function groupHooks(group: unknown): unknown[] | undefined {
	if (typeof group !== "object" || group === null) return undefined;
	const hooks = (group as Settings).hooks;
	return Array.isArray(hooks) ? hooks : undefined;
}

/** The commands one group runs, skipping anything that is not a command hook. */
function groupCommands(group: unknown): string[] {
	return (groupHooks(group) ?? []).map(hookCommand).filter((command): command is string => command !== undefined);
}

function hookCommand(hook: unknown): string | undefined {
	if (typeof hook !== "object" || hook === null) return undefined;
	const command = (hook as Settings).command;
	return typeof command === "string" ? command : undefined;
}

/** One string for a POSIX shell's double quotes: the characters that would otherwise expand. */
function shQuote(value: string): string {
	return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "\\$").replace(/`/g, "\\`")}"`;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
