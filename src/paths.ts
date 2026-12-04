/**
 * Where Herald's files live: the agent directory that pi-pack's doorbell and write ledger use,
 * and the small state directory `herald check` keeps its bookmark in.
 *
 * Ported from 2389-pi-pack: `scripts/lib/env-paths.ts` (`agentDir`). It resolves the way Pi's
 * `getAgentDir()` does — an empty `PI_CODING_AGENT_DIR` counts as unset, and a leading `~`
 * expands — so a machine that already runs pi-pack reads the same journal this file names.
 * Keeping the rule in one module is what stops `doctor` and `check` from tailing two files.
 */

import { homedir } from "node:os";
import { join } from "node:path";

/** The agent's state directory: `PI_CODING_AGENT_DIR` when set, else `~/.pi/agent`. */
export function agentDir(env: Record<string, string | undefined> = process.env): string {
	const dir = env.PI_CODING_AGENT_DIR;
	if (!dir) return join(homedir(), ".pi", "agent");
	return dir === "~" || dir.startsWith("~/") ? join(homedir(), dir.slice(1)) : dir;
}

/** The doorbell daemon's directory under the agent dir. */
export function doorbellDir(env: Record<string, string | undefined> = process.env): string {
	return join(agentDir(env), "artifacts-doorbell");
}

/** The doorbell daemon's journal: one JSONL line per artifact change on this machine. */
export function journalPath(env: Record<string, string | undefined> = process.env): string {
	return join(doorbellDir(env), "journal.jsonl");
}

/**
 * Herald's own directory: `$XDG_CONFIG_HOME/2389/herald`, else `~/.config/2389/herald`. The
 * bookmark, the generated hook scripts and the config file live here, and nothing in it promises
 * a format to anyone but this CLI.
 */
export function stateDir(env: Record<string, string | undefined> = process.env): string {
	const configHome = env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
	return join(configHome, "2389", "herald");
}

/**
 * The config file `herald init` writes and every verb reads: `config.toml` in the state directory.
 * It sits in the same directory as the bookmark because both are this machine's Herald files.
 */
export function configPath(env: Record<string, string | undefined> = process.env): string {
	return join(stateDir(env), "config.toml");
}

/** The directory generated hook scripts live in, beside the config they read. */
export function hooksDir(env: Record<string, string | undefined> = process.env): string {
	return join(stateDir(env), "hooks");
}
