/**
 * Herald's configuration, read from the environment.
 *
 * Ported from 2389-pi-pack: `scripts/lib/artifact-host.ts` (`hostFromEnv`, `agentLabelFromEnv`)
 * and `extensions/acp/index.ts` (the sender identity: label, project, machine).
 *
 * Herald names its own variables and reads pi-pack's as the fallback, so a machine that already
 * runs pi-pack talks to the same host under the same label without a second setup step.
 */

import { hostname } from "node:os";
import { basename } from "node:path";
import { fromIdentity } from "./core.ts";

export interface HeraldConfig {
	/** The artifact host's base URL, trimmed, without a trailing slash. Empty when nothing is set. */
	hostUrl: string;
	/** The label this session writes under. Absent means "write as the login". */
	agentLabel?: string;
	/** The working repo, from the current directory's name. */
	project: string;
	machine: string;
	/** Where `machine` came from: an env var, or this host's name as the fallback. */
	machineSource: "env" | "hostname";
	/** What envelopes carry as `from` and mirror rows as `mirrored_by`: label@project@machine. */
	identity: string;
}

export function readConfig(env: Record<string, string | undefined> = process.env, cwd = process.cwd()): HeraldConfig {
	const hostUrl = (env.HERALD_HOST_URL ?? env.ARTIFACT_HOST_URL ?? "").trim().replace(/\/+$/, "");
	const agentLabel = (env.HERALD_AGENT_LABEL ?? env.PI_AGENT_LABEL ?? "").trim() || undefined;
	const project = basename(cwd) || "herald";
	const machineEnv = (env.HERALD_MACHINE ?? env.PI_SESSION_MACHINE ?? "").trim();
	const machine = machineEnv || hostname();
	return {
		hostUrl,
		agentLabel,
		project,
		machine,
		machineSource: machineEnv ? "env" : "hostname",
		identity: fromIdentity({ label: agentLabel, project, machine }),
	};
}

/**
 * Why this session's identity is not the one its peers will expect, in the order a user can fix
 * them. Empty when the environment names both parts.
 *
 * A bare shell resolves to `label@project@hostname`. That host name is not the one the pi session
 * registered under, so mirror attribution splits and mail addressed to the session's identity lands
 * in an inbox no session reads. The warning makes that visible; one env var repairs it.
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
