/**
 * `~/.config/2389/herald/config.toml`: three flat keys, so a shell can stop exporting variables.
 *
 * A hand-rolled reader and writer, because the file is three `key = "value"` lines and a TOML
 * dependency would own more code than the file does. Structured TOML arrives when a second
 * section ever becomes justified; until then a section header, an array, a number, a bare word
 * or a second setting of one key is refused with the line number that broke it — never guessed at.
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
}

/** The keys the file may set, in the order the writer writes them. */
const KEYS = ["host", "label", "machine"] as const;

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
	const lines = text.split(/\r?\n/);
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index]!.trim();
		if (line === "" || line.startsWith("#")) continue;
		const where = `${path}:${index + 1}`;
		if (line.startsWith("[")) {
			throw new ConfigFileError(`${where}: this file has no sections, only the keys ${KEYS.join(", ")} — remove "[${line.replace(/^\[+|\]+$/g, "")}]"`);
		}
		const match = VALUE_LINE.exec(line);
		if (!match) throw new ConfigFileError(`${where}: "${line}" is not a key = "value" line (plain values only: no escapes, no arrays, no trailing words)`);
		const key = match[1]!;
		if (!(KEYS as readonly string[]).includes(key)) {
			throw new ConfigFileError(`${where}: unknown key "${key}"; this file has ${KEYS.join(", ")}`);
		}
		if (values[key as keyof HeraldConfigFile] !== undefined) throw new ConfigFileError(`${where}: "${key}" is set twice`);
		values[key as keyof HeraldConfigFile] = match[2]!;
	}
	return values;
}

/**
 * The file as text. A key with no value is left out rather than written empty, so a reader cannot
 * mistake an empty string for a setting.
 */
export function serializeConfigFile(values: HeraldConfigFile): string {
	const header = [
		"# Herald's config. One value wins over another in this order:",
		"#   --host / --label / --machine flags, then HERALD_* variables, then this file,",
		"#   then what this machine derives by itself.",
		"#",
		"# Values are plain: no escapes, no sections. Edit by hand or re-run `herald init --force`.",
		"",
	];
	const body: string[] = [];
	for (const key of KEYS) {
		const value = values[key];
		if (value !== undefined && value.trim() !== "") body.push(`${key} = "${value}"`);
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
