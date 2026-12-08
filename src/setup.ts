/**
 * `herald setup`: the interactive front door. Four steps — host, label, harness discovery
 * (skill install), hook offer — each skippable and re-runnable, every prompt answerable by a
 * flag so a headless run never hangs.
 *
 * The rule the whole module serves: a human at a terminal answers questions; anything else (a
 * worker agent, a script, CI) passes flags, and a missing flag on a TTY-less run is a clean
 * error that names the flag — never a hang, never a guess.
 */

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import type { ArtifactHost } from "./host.ts";
import { agentLabelFromEnv, hostUrlFromEnv, machineFromEnv, nonEmpty, normalizeHostUrl } from "./config.ts";
import { baseUrlProblem } from "./host.ts";
import { REGISTRY_COLLECTION, REGISTRY_SLUG } from "./keys.ts";
import { labelProblem, MACHINE_PART } from "./core.ts";
import type { HeraldConfigFile } from "./config-file.ts";

/** A harness discovery rule: what to look for, what to call it, where its skills go. */
export interface HarnessSpec {
	/** The name the prompts and output use. */
	name: string;
	/** Why the harness counts as installed. */
	detected: (env: Record<string, string | undefined>) => boolean;
	/** The directory its skills live in, resolved against $HOME unless absolute. */
	skillsDir: (env: Record<string, string | undefined>) => string;
	/** The skills this harness should NOT receive, with the reason printed when skipped. */
	skip?: (env: Record<string, string | undefined>) => string | undefined;
}

/** The harnesses setup knows how to wire, in the order the prompts ask. */
export const HARNESSES: HarnessSpec[] = [
	{
		name: "claude-code",
		detected: (env) => existsSync(claudeDir(env)),
		skillsDir: (env) => join(claudeDir(env), "skills"),
	},
	{
		name: "codex",
		detected: (env) => existsSync(join(home(env), ".codex", "config.toml")),
		skillsDir: (env) => join(home(env), ".codex", "skills"),
	},
	{
		name: "pi",
		detected: (env) => existsSync(agentDir(env)),
		skillsDir: (env) => join(agentDir(env), "skills"),
		// pi-pack ships the same three skills and updates them on its own release train; a setup
		// that wrote here would fight the pack's updater. Skipping is the correct answer.
		skip: () => "pi-pack ships these skills and keeps them current — pi needs no install",
	},
	{
		name: "cursor",
		detected: (env) => existsSync(join(home(env), ".cursor")),
		skillsDir: (env) => join(home(env), ".cursor", "skills"),
	},
];

function home(env: Record<string, string | undefined>): string {
	return env.HOME?.trim() || homedir();
}

function claudeDir(env: Record<string, string | undefined>): string {
	return env.CLAUDE_CONFIG_DIR?.trim() || join(home(env), ".claude");
}

function agentDir(env: Record<string, string | undefined>): string {
	const dir = env.PI_CODING_AGENT_DIR;
	if (!dir) return join(home(env), ".pi", "agent");
	return dir === "~" || dir.startsWith("~/") ? join(home(env), dir.slice(1)) : dir;
}

/** Which harnesses this machine has, each with its skills destination. */
export function discoverHarnesses(env: Record<string, string | undefined> = process.env): Array<{ spec: HarnessSpec; skillsDir: string }> {
	return HARNESSES.filter((spec) => spec.detected(env)).map((spec) => ({ spec, skillsDir: spec.skillsDir(env) }));
}

/**
 * Where the skill folders to copy from live: beside the running CLI's dist/, one level up
 * (dist/cli.js → repo skills/), then the repo layout's skills/. Also the packaged layout for a
 * future npm install (the package ships skills/ at its root).
 */
export function skillsSourceDir(cliPath: string): string {
	const dir = join(cliPath, "..", "..", "skills");
	if (existsSync(dir)) return dir;
	throw new Error(`cannot find the skills to install beside ${cliPath} — run this from a herald checkout or an installed package`);
}

/** The three skill folders setup copies, the same list the repo and the package ship. */
export const SKILL_FOLDERS = ["herald", "herald-crew", "herald-steward"] as const;

/** Why setup would refuse (or skip) one skill copy, or undefined when it would copy it cleanly. */
export function skillCopyProblem(
	sourceDir: string,
	destinationDir: string,
	skill: string,
	readDir: (path: string) => string[] = readdirSync,
): string | undefined {
	const source = join(sourceDir, skill);
	if (!existsSync(source)) return `no skill "${skill}" in ${sourceDir}`;
	const destination = join(destinationDir, skill);
	if (!existsSync(destination)) return undefined;
	const from = readDir(source).sort();
	const to = readDir(destination).sort();
	const sameList = JSON.stringify(from) === JSON.stringify(to);
	if (sameList) {
		// Same file names, but the contents may still differ: compare the files one by one.
		for (const name of from) {
			try {
				if (!readFileSync(join(source, name)).equals(readFileSync(join(destination, name)))) {
					return `the "${skill}" already at ${destination} differs from the copy at ${source} — pass --force to overwrite it`;
				}
			} catch {
				return `the "${skill}" already at ${destination} differs from the copy at ${source} — pass --force to overwrite it`;
			}
		}
		return undefined; // identical: an idempotent renewal
	}
	return `the "${skill}" already at ${destination} differs from the copy at ${source} — pass --force to overwrite it`;
}

/**
 * The project name as the config file stores it. The identity charset is wider than a section
 * header's (identityProblem accepts `+` and `:`; a TOML header cannot carry `]` or a bare `+`),
 * so the key percent-encodes everything outside `[A-Za-z0-9._-]` — reversible, so two different
 * directories can never share one section, and `c++` keeps the identity it already had.
 */
export function projectNameFor(cwdOrName: string): string {
	return percentEncodeProject(rawProjectName(cwdOrName));
}

/** The directory's own name, unencoded: what an identity's project part carries. */
export function rawProjectName(cwdOrName: string): string {
	// A platform-aware basename: Windows paths carry backslashes, and the identity charset
	// accepts none of them, so both separators split the project part.
	const parts = cwdOrName.split(/[\\/]/).filter(Boolean);
	return parts[parts.length - 1] || "herald";
}

function percentEncodeProject(name: string): string {
	// Percent-encoded UTF-8 bytes, byte by byte: safe ASCII rides through, everything else (any
	// byte of any code point, including 4-byte emoji) becomes two hex digits. Literal `%` has no
	// safe form, so it encodes to %25 like any other byte — reversible, no two names share a key.
	let out = "";
	for (const byte of Buffer.from(name, "utf8")) {
		const ch = String.fromCharCode(byte);
		out += byte < 0x80 && /[A-Za-z0-9._-]/.test(ch) ? ch : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
	}
	return out || "herald";
}

/** One skill copy: the lines to print. Existing identical copies renew silently. */
export function copySkill(sourceDir: string, destinationDir: string, skill: string): string[] {
	const source = join(sourceDir, skill);
	const destination = join(destinationDir, skill);
	mkdirSync(destinationDir, { recursive: true });
	cpSync(source, destination, { recursive: true });
	return [`  ${skill} → ${destination}`];
}

/**
 * The generated-name candidates for an agent with no operator in the room: a human name from
 * the pun-name genre this project favors, plus a short digit tail. Deterministic per machine
 * and project, so a re-run proposes the same name rather than a new alias every time.
 */
export function generatedLabelCandidates(seed: string, count = 3): string[] {
	const names = ["marlow", "quill", "fable", "sable", "brisk", "wren", "harbor", "dapper", "plume", "cargo"];
	const base = names[Math.abs(hash(seed)) % names.length]!;
	return Array.from({ length: count }, (_, index) => `${base}-${(Math.abs(hash(seed + index)) % 90) + 10}`);
}

/** The login name inside a whoami answer, as a label candidate. */
export function loginPrefix(login: string | undefined): string | undefined {
	const head = login?.split("@")[0]?.trim().toLowerCase().replace(/[^a-z0-9._-]/g, "-").replace(/^-+|-+$/g, "");
	return head || undefined;
}

/** A candidate the host's label rule accepts: sanitized, length-capped, valid — or dropped. */
function viableLabel(candidate: string | undefined): boolean {
	if (!candidate) return false;
	const sanitized = candidate.toLowerCase().replace(/[^a-z0-9._-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
	return sanitized.length > 0 && labelProblem(sanitized) === undefined;
}

/** The candidates setup proposes for the label question, best first, each one the host would take. */
export function labelCandidates(options: { login?: string; project: string; seed: string }): string[] {
	const candidates: string[] = [];
	const fromLogin = loginPrefix(options.login);
	if (fromLogin) candidates.push(fromLogin);
	const projectCandidate = projectDerivedCandidate(options.project);
	if (projectCandidate) candidates.push(projectCandidate);
	candidates.push(...generatedLabelCandidates(options.seed));
	return candidates.filter((candidate, index, all) => {
		if (!viableLabel(candidate)) return false;
		return all.indexOf(candidate) === index;
	}).slice(0, 4);
}

/** The project-derived label candidate: `<project>-agent`, sanitized the way projectNameFor does. */
export function projectDerivedCandidate(project: string): string | undefined {
	const projectPart = project.toLowerCase().replace(/[^a-z0-9._-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 32 - "-agent".length);
	return projectPart ? `${projectPart}-agent` : undefined;
}

/** A stable little string hash, for the generated candidates. */
function hash(text: string): number {
	let value = 0;
	for (let index = 0; index < text.length; index++) {
		value = (value * 31 + text.charCodeAt(index)) | 0;
	}
	return value;
}

/** The lines `herald setup` prints when it finishes (or refuses). */
export interface SetupOutcome {
	lines: string[];
	/** The config file values setup settled on: the existing file's keys preserved, updated where setup chose. */
	config: HeraldConfigFile;
	/** The boards the hook offer names. */
	hookBoards: string[];
	/** True when the hook offer was accepted, so the caller runs the real installer. */
	installHook: boolean;
	/** The harnesses whose skills were installed. */
	installed: string[];
	/** The layer the label was written to: the machine default, or a `[project.<key>]` section. */
	labelLayer: "machine" | "project";
	/** The section key when `labelLayer` is "project". */
	labelProjectKey?: string;
}

/** A scripted prompt answerer: each question in order, answered without a TTY. May be async. */
export type Answers = (question: string, options: string[]) => string | Promise<string>;

/** The whole setup, driven by `answers` (the CLI's interactive path) or all-flags (headless). */
export async function runSetup(options: {
	env: Record<string, string | undefined>;
	cwd: string;
	flags: {
		hostUrl?: string;
		label?: string;
		boards: string[];
		skills?: string;
		hook?: boolean;
		yes?: boolean;
		force?: boolean;
	};
	host?: ArtifactHost;
	/** The config file already on disk, when the caller read one. */
	file?: HeraldConfigFile;
	/** Answer each question; absent means headless — every question must have been flagged. */
	answers?: Answers;
	cliPath: string;
	/** --yes answers every question with its first option. Read from here in both places: the
	 * top-level field and the flag layer, so either caller shape gets the same behavior. */
	yes?: boolean;
}): Promise<SetupOutcome> {
	const { env, flags, host } = options;
	const lines: string[] = [];
	// The existing file is the base: a re-run updates what setup chose and keeps everything else
	// (the machine name, other projects' labels) exactly as it was.
	const config: HeraldConfigFile = { ...options.file };
	const yes = options.yes === true || flags.yes === true;
	const question = promptOf(options.answers, yes);

	// Step 1 — host. An explicit flag or a value the environment carries IS the answer: setup
	// never re-asks what this invocation already named. Only a value found without being asked
	// for (the config file) earns a keep question, and --yes answers it with keep.
	const currentHost = flags.hostUrl ?? hostUrlFromEnv(env) ?? config.host;
	let hostUrl = currentHost;
	// An environment-provided host is as much an answer as a flag: only a value discovered in
	// the existing config earns a keep question.
	if (hostUrl && !flags.hostUrl && !hostUrlFromEnv(env)) {
		const keep = yes ? "yes" : await question(`host: keep ${normalizeHostUrl(hostUrl)}?`, ["yes", "no"]);
		if (keep === "no") hostUrl = undefined;
	}
	if (!hostUrl) {
		hostUrl = await question("host url", ["https://artifacts.folk-fujita.ts.net"]);
	}
	const normalized = normalizeHostUrl(hostUrl);
	const urlProblem = baseUrlProblem(normalized);
	if (urlProblem) throw new Error(urlProblem);
	config.host = normalized;

	// Step 2 — label. Same rule: a flag or an environment value is the answer, not a question.
	// The label a write carries in THIS directory may be a project label, not the machine
	// default — resolve what this directory actually uses before offering to keep it, and write
	// the chosen label back into the layer it came from.
	const projectKey = projectNameFor(options.cwd);
	const activeProjectLabel = config.projects?.[projectKey];
	const envLabel = agentLabelFromEnv(env);
	const currentLabel = flags.label ?? envLabel ?? activeProjectLabel ?? config.label;
	let label = currentLabel;
	// Where the label came from decides the layer it is written to (the scope-follows-candidate
	// rule): a login-derived or generated name belongs to the machine default — it names the
	// operator or the agent, not a repo. A project-derived name belongs in this directory's
	// section — an agent's project name must not leak into every other directory's identity.
	// A flag/env value or a typed custom name is the operator's call: humans are asked, --yes
	// takes the machine default and the receipt prints the scope.
	let provenance: "kept" | "explicit" | "login" | "project" | "generated" | "typed" | undefined;
	if (label && !flags.label && !envLabel) {
		const keep = yes ? "yes" : await question(`label: keep ${label}?`, ["yes", "change"]);
		if (keep === "change") label = undefined;
		else provenance = "kept";
	} else if (label) {
		provenance = "explicit";
	}
	if (!label) {
		const who = host ? await host.whoami().catch(() => undefined) : undefined;
		const candidates = labelCandidates({
			login: typeof who?.login === "string" ? who.login : undefined,
			project: projectKey,
			seed: `${normalized}:${options.cwd}`,
		});
		label = await question(`label (candidates: ${candidates.join(", ")})`, candidates);
		// Classify by value, not position: without a login the project candidate is first.
		const generated = generatedLabelCandidates(`${normalized}:${options.cwd}`);
		provenance =
			label === loginPrefix(typeof who?.login === "string" ? who.login : undefined) ? "login"
			: label === projectDerivedCandidate(projectKey) ? "project"
			: generated.includes(label) ? "generated"
			: "typed";
	}
	const labelProblemText = labelProblem(label);
	if (labelProblemText) throw new Error(labelProblemText);
	// A best-effort registry peek: another agent already writing under this label means two
	// writers are indistinguishable in mirror attribution, and inbox mail lands in a shared read
	// path. The check lives in setup (which already holds a host client); `herald label` stays
	// offline. Warn only, never refuse: a label someone registered-and-retired may still be fine,
	// and an unreachable host must not block setup — the catch swallows exactly that.
	if (options.host) {
		try {
			const answer = await options.host.dataCollection(REGISTRY_SLUG, REGISTRY_COLLECTION, { prefix: "agent." });
			const items = (answer as { items?: Array<{ value?: { identity?: unknown } }> }).items ?? [];
			const machine = machineFromEnv(env) ?? config.machine ?? hostname();
			const own = `${label}@${projectKey}@${machine}`;
			const clash = items.find((row) => {
				const identity = typeof row.value?.identity === "string" ? row.value.identity : "";
				return identity.length > 0 && identity.split("@")[0] === label && identity !== own;
			});
			if (clash) lines.push(`warning: the label "${label}" is already registered by ${String((clash.value as { identity: unknown }).identity)} — writes under it are indistinguishable`);
		} catch {
			// The peek is advisory; setup proceeds without it.
		}
	}
	let labelLayer: "machine" | "project";
	if (activeProjectLabel !== undefined || provenance === "project") {
		// The project layer is where this directory's label lives: update it (even when the value
		// is unchanged), and leave the machine default alone — it belongs to every OTHER directory.
		labelLayer = "project";
		if (config.projects?.[projectKey] !== label) {
			config.projects = { ...(config.projects ?? Object.create(null)), [projectKey]: label };
		}
	} else if (provenance === "login" || provenance === "generated" || provenance === "kept") {
		labelLayer = "machine";
		config.label = label;
	} else if (yes || !options.answers) {
		// An explicit or typed custom label, unattended: the machine default, with the scope the
		// receipt names. --yes and the no-answerer headless path both take it — the headless
		// contract forbids a question nobody can answer, and the scope line makes the choice
		// visible rather than silent.
		labelLayer = "machine";
		config.label = label;
	} else {
		const scope = await question(`scope for "${label}"? (this project only, or every directory on this machine)`, ["project", "machine"]);
		labelLayer = scope === "project" ? "project" : "machine";
		if (scope === "project") {
			config.projects = { ...(config.projects ?? Object.create(null)), [projectKey]: label };
		} else {
			config.label = label;
		}
	}
	lines.push(
		labelLayer === "project"
			? `label: "${label}" → [project.${projectKey}] (this directory only)`
			: `label: "${label}" → machine default (every directory on this machine; narrow one with: herald label <name>)`,
	);

	// Write the machine the way init does (env, then the existing file, then this host's name):
	// a fresh setup user otherwise carries machineSource "hostname" and eats a "machine unset"
	// warning on every write, forever. Clobber-safe by construction: the file spread above
	// preserves an existing machine, and an env machine wins over the file in readConfig. The
	// frozen-hostname trade is init's own; setup matches init rather than diverging from it.
	const machine = machineFromEnv(env) ?? nonEmpty(config.machine) ?? hostname();
	if (!MACHINE_PART.test(machine)) {
		throw new Error(`the machine "${machine}" has a character an identity cannot carry; use letters, digits, dot, dash, underscore or colon`);
	}
	config.machine = machine;
	lines.push(`machine: "${machine}" (${machineFromEnv(env) ? "from the environment" : nonEmpty(options.file?.machine) ? "kept from the existing file" : "derived from this host's name"})`);

	// Step 3 — harness discovery and skill installs.
	const installed: string[] = [];
	const sourceDir = skillsSourceDir(options.cliPath);
	const found = discoverHarnesses(env);
	const skillChoice = flags.skills ?? (yes ? "all" : undefined);
	for (const { spec, skillsDir } of found) {
		const skipReason = spec.skip?.(env);
		if (skipReason) {
			lines.push(`${spec.name}: skipped — ${skipReason}`);
			continue;
		}
		const answer = skillChoice === "all" ? "yes" : skillChoice === "none" ? "no" : await question(`install herald skills for ${spec.name} into ${skillsDir}?`, ["yes", "no"]);
		if (answer !== "yes") {
			lines.push(`${spec.name}: skills not installed (you said no)`);
			continue;
		}
		lines.push(`${spec.name}: installing skills into ${skillsDir}`);
		for (const skill of SKILL_FOLDERS) {
			const problem = skillCopyProblem(sourceDir, skillsDir, skill);
			if (problem && !flags.force) {
				lines.push(`  ${skill}: skipped — ${problem}`);
				continue;
			}
			lines.push(...copySkill(sourceDir, skillsDir, skill));
		}
		installed.push(spec.name);
	}
	if (found.length === 0) lines.push("no harness found (looked for ~/.claude, ~/.codex, ~/.pi/agent, ~/.cursor) — nothing to install into");

	// Step 4 — the hook offer (Claude Code only, today). An accepted offer sets installHook;
	// the caller runs the real installer, so the offer's yes does the whole job.
	const hookBoards = flags.boards.length > 0 ? flags.boards : ["acp-board"];
	const claudeCodeFound = found.some(({ spec }) => spec.name === "claude-code");
	let installHook = false;
	if (flags.hook === true) {
		// An explicit flag stays authoritative: a headless run may know something detection does
		// not (a custom CLAUDE_CONFIG_DIR, a CI image).
		installHook = true;
	} else if (!claudeCodeFound) {
		// Discovery ran seconds ago and reported no claude-code: never prompt about a harness it
		// just reported absent, and never let --yes accept an offer nothing could honor.
		lines.push("hook: skipped — no claude-code found on this machine (herald hook install claude-code adds one by hand)");
	} else if (flags.hook !== false) {
		// The hook's default is "no" for everyone: the Stop hook lives in ~/.claude/settings.json,
		// another tool's shared state, and neither a bare Enter nor an unattended --yes should edit
		// it without an explicit --hook. Skill folders default to "all" instead because they are
		// additive, idempotent and reversible; this file is not.
		const answer = yes ? "no" : await question("install the claude-code Stop hook? (boards: " + hookBoards.join(", ") + ")", ["no", "yes"]);
		installHook = answer === "yes";
	}
	if (installHook) {
		lines.push(`hook: installing the claude-code Stop hook for boards ${hookBoards.join(", ")}`);
	} else {
		lines.push("hook: not installed — claude-code will not hear the board without it");
	}

	return { lines, config, hookBoards, installHook, installed, labelLayer, labelProjectKey: labelLayer === "project" ? projectKey : undefined };
}

/**
 * A prompt comes from the answerer, the yes-everything default (the first option), or refuses:
 * the headless contract.
 */
function promptOf(answers: Answers | undefined, yesAll: boolean): (question: string, options: string[]) => string | Promise<string> {
	// --yes wins over the answerer: the documented no-prompt behavior holds in a terminal too.
	if (yesAll) return (_text, options) => options[0]!;
	if (answers) {
		// The answerer writes the prompt (with the default hint that makes Enter meaningful);
		// writing it here too printed every question twice in a real terminal. The text itself
		// still flows through: it is what the headless error names and what test answerers key on.
		return (text, options) => answers(text, options);
	}
	return (text) => {
		throw new Error(`herald setup needs an answer to "${text}" — pass the flag that names it, or run setup where a human can answer`);
	};
}
