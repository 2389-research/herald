/**
 * Herald's configuration: flags, then the environment, then the config file, then what the machine
 * derives.
 *
 * Ported from 2389-pi-pack: `scripts/lib/artifact-host.ts` (`hostFromEnv`, `agentLabelFromEnv`)
 * and `extensions/acp/index.ts` (the sender identity: label, project, machine).
 *
 * Herald names its own variables and reads pi-pack's as the fallback, so a machine that already
 * runs pi-pack talks to the same host under the same label without a second setup step. The file
 * `herald init` writes sits under the environment and above derivation: a shell that stops
 * exporting variables keeps working, and one `HERALD_*` export still overrides the file for an
 * afternoon's experiment. A blank variable counts as unset at every layer.
 */

import { hostname } from "node:os";
import { fromIdentity } from "./core.ts";
import { readConfigFile } from "./config-file.ts";
import { configPath } from "./paths.ts";
import { projectNameFor, rawProjectName } from "./setup.ts";

/** Where one value came from, strongest first. */
export type ConfigSource = "flag" | "env" | "file" | "hostname";

export interface HeraldConfig {
	/** The artifact host's base URL, trimmed, without a trailing slash. Empty when nothing is set. */
	hostUrl: string;
	/** The label this session writes under. Absent means "write as the login". */
	agentLabel?: string;
	/** Where the label came from, when one is set: flag, env, or the config file. */
	labelSource?: ConfigSource;
	/** The working repo, from the current directory's name. */
	project: string;
	machine: string;
	/** Where `machine` came from: a flag, an env var, the config file, or this host's name. */
	machineSource: ConfigSource;
	/** What envelopes carry as `from` and mirror rows as `mirrored_by`: label@project@machine. */
	identity: string;
}

/** The per-invocation flags, the top of the precedence. Never persisted: `herald init` ignores them. */
export interface ConfigFlags {
	hostUrl?: string;
	agentLabel?: string;
	machine?: string;
}

export interface ReadConfigOptions {
	cwd?: string;
	flags?: ConfigFlags;
	/** The config file to read. Defaults to `configPath(env)`; tests point it inside their temp home. */
	configFile?: string;
}

/** A value with its padding removed, or `undefined` when it is blank: blank counts as unset. */
export function nonEmpty(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

/** The host URL the environment names, `HERALD_HOST_URL` first, pi-pack's name as the fallback. */
export function hostUrlFromEnv(env: Record<string, string | undefined>): string | undefined {
	return nonEmpty(env.HERALD_HOST_URL) ?? nonEmpty(env.ARTIFACT_HOST_URL);
}

/** The label the environment names, `HERALD_AGENT_LABEL` first, pi-pack's name as the fallback. */
export function agentLabelFromEnv(env: Record<string, string | undefined>): string | undefined {
	return nonEmpty(env.HERALD_AGENT_LABEL) ?? nonEmpty(env.PI_AGENT_LABEL);
}

/** The machine the environment names, `HERALD_MACHINE` first, pi-pack's name as the fallback. */
export function machineFromEnv(env: Record<string, string | undefined>): string | undefined {
	return nonEmpty(env.HERALD_MACHINE) ?? nonEmpty(env.PI_SESSION_MACHINE);
}

/** A host URL without its padding or its trailing slash: the one spelling every reader stores. */
export function normalizeHostUrl(value: string): string {
	return value.trim().replace(/\/+$/, "");
}

/**
 * The effective configuration: flag, then env, then file, then derived, value by value.
 *
 * The file layer is read whenever `configFile` names one (the CLI always passes `configPath(env)`);
 * a file that is absent is an empty layer, and a file that does not parse raises with its line
 * number rather than being half-applied.
 */
export function readConfig(
	env: Record<string, string | undefined> = process.env,
	options: ReadConfigOptions = {},
): HeraldConfig {
	const cwd = options.cwd ?? process.cwd();
	const flags = options.flags ?? {};
	const file = readConfigFile(options.configFile ?? configPath(env));

	const hostUrl = normalizeHostUrl(nonEmpty(flags.hostUrl) ?? hostUrlFromEnv(env) ?? nonEmpty(file.host) ?? "");
	// The identity's project part is the directory's own name — the identity charset is what
	// identityProblem accepts (it includes + and :), never the section key's encoding. The
	// encoded key is only for reading and writing [project.<key>] sections.
	const project = rawProjectName(cwd);
	// Label precedence: flag, env, this project's [project.<dir>] label, the machine default.
	const projectKey = projectNameFor(cwd);
	const projectLabel = file.projects?.[projectKey];
	let agentLabel = nonEmpty(flags.agentLabel);
	let labelSource: ConfigSource | undefined = agentLabel ? "flag" : undefined;
	if (!agentLabel) {
		agentLabel = agentLabelFromEnv(env);
		if (agentLabel) labelSource = "env";
	}
	if (!agentLabel && nonEmpty(projectLabel)) {
		agentLabel = nonEmpty(projectLabel);
		labelSource = "file";
	}
	if (!agentLabel && nonEmpty(file.label)) {
		agentLabel = nonEmpty(file.label);
		labelSource = "file";
	}

	let machine = hostname();
	let machineSource: ConfigSource = "hostname";
	const fileMachine = nonEmpty(file.machine);
	const envMachine = machineFromEnv(env);
	const flagMachine = nonEmpty(flags.machine);
	if (fileMachine) {
		machine = fileMachine;
		machineSource = "file";
	}
	if (envMachine) {
		machine = envMachine;
		machineSource = "env";
	}
	if (flagMachine) {
		machine = flagMachine;
		machineSource = "flag";
	}

	return {
		hostUrl,
		agentLabel,
		labelSource,
		project,
		machine,
		machineSource,
		identity: fromIdentity({ label: agentLabel, project, machine }),
	};
}

/**
 * Why this session's identity is not the one its peers will expect, in the order a user can fix
 * them. Empty when the configuration — flag, environment or file — names both parts.
 *
 * A bare shell resolves to `label@project@hostname`. That host name is not the one the pi session
 * registered under, so mirror attribution splits and mail addressed to the session's identity lands
 * in an inbox no session reads. The warning makes that visible; one env var (`herald init` writes
 * the file that replaces it) repairs it.
 */
export function identityWarnings(config: HeraldConfig): string[] {
	const warnings: string[] = [];
	if (!config.agentLabel) {
		warnings.push(
			`no label: writing as "${config.identity}" — set HERALD_AGENT_LABEL to keep this identity, or two agents at one login share it`,
		);
	}
	if (config.machineSource === "hostname") {
		warnings.push(
			`machine unset: writing as "${config.identity}" with this host's name — set HERALD_MACHINE so mirror rows and inboxes match your session`,
		);
	}
	return warnings;
}
