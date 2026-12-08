/**
 * `~/.config/2389/herald/config.toml`: three flat keys plus per-project label sections, so a shell
 * can stop exporting variables.
 *
 * A hand-rolled reader and writer, because the file is three `key = "value"` lines, one optional
 * `[project.<name>]` section per project, and a TOML dependency would own more code than the file
 * does. Anything else — an array, a number, a bare word, a second setting of one key, an unknown
 * key — is refused with the line number that broke it, never guessed at.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** The whole file: every key it has, and each one optional. */
export interface HeraldConfigFile {
	/** The artifact host's base URL. */
	host?: string;
	/** The label this machine writes under. */
	label?: string;
	/** The machine name in the identity. Empty means "derive it from this host's name". */
	machine?: string;
	/** Per-project labels, keyed by directory name: `[project.<name>]` with a `label` key. */
	projects?: Record<string, string>;
}

/** The keys the file may set, in the order the writer writes them. */
const KEYS = ["host", "label", "machine"] as const;

/** A section header: `[project.<key>]`, one project per section. The key is projectNameFor's
 * reversible encoding, so percent escapes belong to the charset a header may carry. */
// The image of the section-key encoder (percentEncodeProject): letters, digits, dot, dash,
// underscore, or a %XX escape. The encoder never emits a literal space, so a hand-written
// `[project.my repo]` is refused, not stored as a key that matches no directory forever.
const PROJECT_LINE = /^\[project\.((?:[A-Za-z0-9._-]|%[0-9A-Fa-f]{2})+)\][ \t]*$/;

/** A file Herald will not read or write, with the path (and line) the user has to fix. */
export class ConfigFileError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ConfigFileError";
	}
}

/** One value line: `key = "value"`, no escapes, no trailing words. Everything else is an error. */
const VALUE_LINE = /^([a-z]+)[ \t]*=[ \t]*"([^"\\]*)"[ \t]*$/;

/**
 * The values a config file sets, or the error naming the first line that is not one of them.
 * Blank lines and `#` comments are the only other lines the file may hold.
 */
export function parseConfigFile(text: string, path: string): HeraldConfigFile {
	const values: HeraldConfigFile = {};
	const seenProjects = new Set<string>(); // every header seen, empty sections included
	let project: string | undefined;
	const lines = text.split(/\r?\n/);
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index]!.trim();
		if (line === "" || line.startsWith("#")) continue;
		const where = `${path}:${index + 1}`;
		const projectHeader = PROJECT_LINE.exec(line);
		if (projectHeader) {
			project = projectHeader[1]!;
			// One section per project: a repeated header is a duplicate whether or not its label
			// line has arrived — the seen set tracks headers, the map tracks values.
			if (seenProjects.has(project)) {
				throw new ConfigFileError(`${where}: "[project.${project}]" appears twice`);
			}
			seenProjects.add(project);
			continue;
		}
		if (line.startsWith("[project.")) {
			// A near-miss project header gets its own error: the section shape is right, the key is
			// not. Name the charset and the fix, or the reader writes another dead section.
			throw new ConfigFileError(
				`${where}: "${line}" — a project key carries only letters, digits, dot, dash, underscore, or a %XX escape (a space encodes as %20); run herald label inside the directory and it writes the right key`,
			);
		}
		if (line.startsWith("[")) {
			throw new ConfigFileError(
				`${where}: the only sections are [project.<name>], carrying a "label" key — not "[${line.replace(/^\[+|\]+$/g, "")}]"`,
			);
		}
		const match = VALUE_LINE.exec(line);
		if (!match) {
			throw new ConfigFileError(
				`${where}: "${line}" is not a key = "value" line (plain values only: no escapes, no arrays, no trailing words)`,
			);
		}
		const key = match[1]!;
		if (project !== undefined) {
			if (key !== "label") throw new ConfigFileError(`${where}: a [project.*] section carries only "label"`);
			values.projects ??= Object.create(null) as Record<string, string>;
			if (Object.prototype.hasOwnProperty.call(values.projects, project)) {
				throw new ConfigFileError(`${where}: "label" is set twice in [project.${project}]`);
			}
			values.projects![project] = match[2]!;
			continue;
		}
		if (!(KEYS as readonly string[]).includes(key)) {
			throw new ConfigFileError(
				`${where}: unknown key "${key}"; this file has ${KEYS.join(", ")} (and [project.<name>] sections)`,
			);
		}
		if (values[key as "host" | "label" | "machine"] !== undefined) {
			throw new ConfigFileError(`${where}: "${key}" is set twice`);
		}
		(values as Record<string, unknown>)[key] = match[2]!;
	}
	// A section header with no label line under it is an empty project: drop it, so a reader cannot
	// mistake it for a label of "".
	if (values.projects) {
		for (const name of Object.getOwnPropertyNames(values.projects)) {
			if (values.projects[name] === "") delete values.projects[name];
		}
		if (Object.getOwnPropertyNames(values.projects).length === 0) delete values.projects;
	}
	return values;
}

/**
 * The file as text. A key with no value is left out rather than written empty, so a reader cannot
 * mistake an empty string for a setting. Project sections come last, one header each, so a human
 * reads the machine-wide keys first.
 */
export function serializeConfigFile(values: HeraldConfigFile): string {
	const header = [
		"# Herald's config. One value wins over another in this order:",
		"#   --host / --label / --machine flags, then HERALD_* variables, then this file,",
		"#   then what this machine derives by itself.",
		"#",
		"# Values are plain: no escapes. Edit by hand or re-run `herald init --force`.",
		"",
	];
	const body: string[] = [];
	for (const key of KEYS) {
		const value = values[key];
		if (value !== undefined && value.trim() !== "") body.push(`${key} = "${value}"`);
	}
	const projects = Object.entries(values.projects ?? {});
	if (projects.length > 0) {
		body.push("");
		for (const [name, label] of projects) {
			body.push(`[project.${name}]`);
			if (label !== "") body.push(`label = "${label}"`);
		}
	}
	return `${header.join("\n")}${body.join("\n")}\n`;
}

/** The file's values. A file that is not there is an empty one: no config is not a config error. */
export function readConfigFile(path: string): HeraldConfigFile {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw new ConfigFileError(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
	return parseConfigFile(text, path);
}

/** Write the file, creating the directory it lives in. */
export function writeConfigFile(path: string, values: HeraldConfigFile): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, serializeConfigFile(values));
}
