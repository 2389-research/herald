/**
 * `herald init`: capture the configuration a shell already carries into
 * `~/.config/2389/herald/config.toml`.
 *
 * It asks nothing. A headless run has nobody to answer a question, so the values come from the
 * environment and the machine, and what is missing is an error that names the export to set. Values
 * a person passed as a flag are per-invocation and are never written: the file records the setup,
 * not the one command that ran.
 *
 * An existing file is a base, not a permanent decision: a re-run keeps its values unless the
 * environment overrides them. `--force` is the only way past the refusal.
 */

import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { agentLabelFromEnv, hostUrlFromEnv, machineFromEnv, nonEmpty, normalizeHostUrl } from "./config.ts";
import { readConfigFile, writeConfigFile, type HeraldConfigFile } from "./config-file.ts";
import { labelProblem } from "./core.ts";
import { baseUrlProblem } from "./host.ts";
import { configPath } from "./paths.ts";

export interface InitOptions {
	env?: Record<string, string | undefined>;
	/** The file to write. Defaults to `configPath(env)`. */
	path?: string;
	/** Overwrite a file that is already there. */
	force?: boolean;
}

/** The characters a machine part may carry, so the identity it joins stays a key the host mints. */
const MACHINE_PART = /^[A-Za-z0-9._:-]+$/;

/**
 * Write the config file and answer the lines to print: what was written, where it came from, and
 * how to override it without editing it. Throws (with the path or the export to fix) instead of
 * writing a file Herald would refuse to read.
 */
export function initConfigFile(options: InitOptions = {}): string[] {
	const env = options.env ?? process.env;
	const path = options.path ?? configPath(env);
	const exists = existsSync(path);
	if (exists && !options.force) {
		throw new Error(`a config file is already at ${path}; run "herald init --force" to rewrite it`);
	}
	// `--force` overwrites a file even when it does not parse: the user asked for it to be replaced,
	// and refusing to read it would only block that.
	let existing: HeraldConfigFile = {};
	if (exists) {
		try {
			existing = readConfigFile(path);
		} catch {
			existing = {};
		}
	}

	const envHost = hostUrlFromEnv(env);
	const host = normalizeHostUrl(envHost ?? nonEmpty(existing.host) ?? "");
	if (!host) {
		throw new Error("no host to write: set HERALD_HOST_URL (ARTIFACT_HOST_URL also works), then run herald init");
	}
	const hostProblem = baseUrlProblem(host);
	if (hostProblem) throw new Error(hostProblem);

	const envLabel = agentLabelFromEnv(env);
	const label = envLabel ?? nonEmpty(existing.label);
	if (!label) {
		throw new Error("no label to write: set HERALD_AGENT_LABEL (PI_AGENT_LABEL also works), then run herald init");
	}
	const labelRule = labelProblem(label);
	if (labelRule) throw new Error(labelRule);

	const envMachine = machineFromEnv(env);
	const fileMachine = nonEmpty(existing.machine);
	const machine = envMachine ?? fileMachine ?? hostname();
	if (!MACHINE_PART.test(machine)) {
		throw new Error(`the machine "${machine}" has a character an identity cannot carry; use letters, digits, dot, dash, underscore or colon`);
	}

	writeConfigFile(path, { host, label, machine });
	return [
		`herald: wrote ${path}`,
		`  host    = "${host}"   (${envHost ? "from the environment" : "kept from the existing file"})`,
		`  label   = "${label}"   (${envLabel ? "from the environment" : "kept from the existing file"})`,
		`  machine = "${machine}"   (${envMachine ? "from the environment" : fileMachine ? "kept from the existing file" : "derived from this host's name"})`,
		"  per-invocation: --host, --label and --machine beat this file; so does any HERALD_* variable",
	];
}
