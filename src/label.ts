/**
 * `herald label`: the one command that answers "who am I on the board", and the knob that
 * changes it.
 *
 * The read side re-walks the same precedence chain `readConfig` walks (flag, env, this
 * project's [project.<dir>] label, the machine default) and names each layer it passed, so a
 * surprising identity is diagnosable in one command. The write side edits the config file's
 * project section (or the machine default), refusing a label the host would reject. Collision
 * detection against the registry lives in `herald setup` (the only path that holds a host
 * client); this verb stays offline by design.
 */

import { agentLabelFromEnv, nonEmpty, type HeraldConfigFile } from "./config-deps.ts";
import { projectNameFor } from "./setup.ts";

import type { ConfigSource } from "./config.ts";
import { labelProblem, fromIdentity } from "./core.ts";

/** One layer of the label resolution, in the order readConfig walks them. */
export interface LabelLayer {
	source: ConfigSource;
	/** What this layer would have answered; absent means the layer had nothing. */
	value?: string;
	/** Where the layer was read from, for the line a user reads. */
	detail: string;
}

/** The layers the label came from, strongest first, plus the winner. */
export function labelLayers(options: {
	cwd: string;
	flags: { agentLabel?: string };
	env: Record<string, string | undefined>;
	file: HeraldConfigFile;
}): { layers: LabelLayer[]; winner?: LabelLayer } {
	const projectKey = projectNameFor(options.cwd);
	const layers: LabelLayer[] = [
		{
			source: "flag",
			value: options.flags.agentLabel?.trim() || undefined,
			detail: "--label on this command",
		},
		{
			source: "env",
			value: agentLabelFromEnv(options.env),
			detail: "HERALD_AGENT_LABEL (PI_AGENT_LABEL also works)",
		},
		{
			source: "file",
			// The diagnostic walks the same values readConfig consumes: blank counts as unset and
			// nonblank values are trimmed, so the chain and the identity always agree.
			value: nonEmpty(options.file.projects?.[projectKey]),
			detail: `[project.${projectKey}] in the config file (this directory only)`,
		},
		{
			source: "file",
			value: nonEmpty(options.file.label),
			detail: "label in the config file (this machine's default)",
		},
	];
	const winner = layers.find((layer) => layer.value !== undefined);
	return { layers, winner };
}

/** The lines `herald label` prints when asked to show, not set. */
export function labelShowLines(options: {
	identity: string;
	project: string;
	machine: string;
	layers: LabelLayer[];
	winner?: LabelLayer;
}): string[] {
	const lines = [`label: ${options.winner?.value ?? "(none — writes go out under the bare login)"}`];
	for (const layer of options.layers) {
		const mark = layer === options.winner ? " <- wins" : "";
		lines.push(`  ${layer.source.padEnd(5)} ${layer.value ? `"${layer.value}"` : "(nothing)"} — ${layer.detail}${mark}`);
	}
	lines.push(`identity: ${options.identity}   # label@${options.project}@${options.machine}`);
	if (!options.winner) {
		lines.push(`set one: herald label <name>          # this project`);
		lines.push(`        herald label --machine <name> # every project on this machine`);
	}
	return lines;
}

/** Why `herald label <name>` would refuse the name, or undefined when it accepts it. */
export function labelSetProblem(name: string | undefined): string | undefined {
	if (!name) return "herald label needs a name to set, or no argument to show how the label resolves";
	return labelProblem(name);
}

/** Apply a set: the new file values, and the lines to print. */
export function labelSet(options: {
	name: string;
	machineWide: boolean;
	project: string;
	projectKey: string;
	file: HeraldConfigFile;
	path: string;
}): { values: HeraldConfigFile; lines: string[] } {
	const problem = labelProblem(options.name);
	if (problem) throw new Error(problem);
	const values: HeraldConfigFile = { ...options.file, projects: options.file.projects ? { ...options.file.projects } : undefined };	if (options.machineWide) {
		values.label = options.name;
		return {
			values,
			lines: [`label: set the machine default to "${options.name}" (${options.path})`],
		};
	}
	values.projects = { ...(values.projects ?? Object.create(null)), [options.projectKey]: options.name };
	return {
		values,
		lines: [
			`label: set [project.${options.projectKey}] to "${options.name}" (${options.path})`,
			`  other directories on this machine keep their own labels`,
		],
	};
}

/** The identity a set label will produce, for the confirmation line. */
export function labelIdentityAfter(name: string, project: string, machine: string): string {
	return fromIdentity({ label: name, project, machine });
}
