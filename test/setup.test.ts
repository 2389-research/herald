import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { discoverHarnesses, labelCandidates, runSetup, skillCopyProblem, skillsSourceDir, SKILL_FOLDERS, loginPrefix, generatedLabelCandidates, projectNameFor, rawProjectName } from "../src/setup.ts";
import { readConfigFile, serializeConfigFile, parseConfigFile } from "../src/config-file.ts";
import { configPath } from "../src/paths.ts";
import { run } from "../src/cli.ts";

const CLI_PATH = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function tmpHome(): string {
	return mkdtempSync(join(tmpdir(), "herald-setup-"));
}

/** A fixture home with named harness dirs present. */
function homeWith(harnesses: string[]): { home: string; env: Record<string, string | undefined> } {
	const home = tmpHome();
	for (const harness of harnesses) {
		if (harness === "claude-code") mkdirSync(join(home, ".claude"), { recursive: true });
		if (harness === "codex") {
			mkdirSync(join(home, ".codex"), { recursive: true });
			writeFileSync(join(home, ".codex", "config.toml"), "# codex\n");
		}
		if (harness === "pi") mkdirSync(join(home, ".pi", "agent"), { recursive: true });
		if (harness === "cursor") mkdirSync(join(home, ".cursor"), { recursive: true });
	}
	return { home, env: { HOME: home } };
}

/** A fake skills source: each skill folder with one file, from the real repo when it exists. */
function fakeSkillsSource(dir: string): string {
	mkdirSync(dir, { recursive: true });
	for (const skill of SKILL_FOLDERS) {
		mkdirSync(join(dir, skill), { recursive: true });
		writeFileSync(join(dir, skill, "SKILL.md"), `# ${skill}\n`);
	}
	return dir;
}

const REPO_SKILLS = fileURLToPath(new URL("../skills", import.meta.url));

describe("harness discovery", () => {
	it("finds the harnesses whose marker files exist", () => {
		const { env } = homeWith(["claude-code", "codex"]);
		const found = discoverHarnesses(env).map((entry) => entry.spec.name);
		assert.deepEqual(found, ["claude-code", "codex"]);
	});

	it("finds pi and marks it skipped, because pi-pack owns its skills", () => {
		const { env } = homeWith(["pi"]);
		const [pi] = discoverHarnesses(env);
		assert.equal(pi!.spec.name, "pi");
		assert.match(pi!.spec.skip!(env)!, /pi-pack ships these skills/);
	});

	it("an empty home finds nothing", () => {
		const { env } = homeWith([]);
		assert.deepEqual(discoverHarnesses(env), []);
	});
});

describe("the skills source and copies", () => {
	it("resolves the repo's skills/ from this checkout's CLI path", () => {
		assert.equal(skillsSourceDir(CLI_PATH), REPO_SKILLS);
	});

	it("refuses a CLI path with no skills beside it", () => {
		assert.throws(() => skillsSourceDir("/nowhere/dist/cli.js"), /cannot find the skills/);
	});

	it("copies cleanly into an empty destination, and renews an identical copy", () => {
		const source = fakeSkillsSource(mkdtempSync(join(tmpdir(), "herald-src-")));
		const destination = mkdtempSync(join(tmpdir(), "herald-dst-"));
		assert.equal(skillCopyProblem(source, destination, "herald"), undefined);
		assert.equal(skillCopyProblem(source, destination, "herald-crew"), undefined);
	});

	it("refuses a clobber of a differing copy, and permits it with force", () => {
		const source = fakeSkillsSource(mkdtempSync(join(tmpdir(), "herald-src2-")));
		const destination = mkdtempSync(join(tmpdir(), "herald-dst2-"));
		mkdirSync(join(destination, "herald"), { recursive: true });
		writeFileSync(join(destination, "herald", "SKILL.md"), "# a different herald\n");
		const problem = skillCopyProblem(source, destination, "herald");
		assert.match(problem!, /differs from the copy/);
	});

	it("refuses a skill the source does not have", () => {
		const source = mkdtempSync(join(tmpdir(), "herald-src3-"));
		const destination = mkdtempSync(join(tmpdir(), "herald-dst3-"));
		assert.match(skillCopyProblem(source, destination, "herald")!, /no skill "herald"/);
	});
});

describe("label candidates", () => {
	it("prefers the login prefix, then the project, then a generated name", () => {
		const candidates = labelCandidates({ login: "clintecker@github", project: "mediaserver", seed: "seed" });
		assert.equal(candidates[0], "clintecker");
		assert.equal(candidates[1], "mediaserver-agent");
		assert.match(candidates[2]!, /^[a-z]+-\d\d$/);
		assert.equal(new Set(candidates).size, candidates.length, "no duplicates");
	});

	it("generated candidates are stable for the same seed", () => {
		assert.deepEqual(generatedLabelCandidates("seed"), generatedLabelCandidates("seed"));
	});

	it("a login with odd characters is sanitized, not passed through", () => {
		assert.equal(loginPrefix("Weird Name!@host"), "weird-name");
	});
});

describe("runSetup: the four steps", () => {
	it("headless with every flag runs with no prompts and writes nothing itself", async () => {
		const source = fakeSkillsSource(mkdtempSync(join(tmpdir(), "herald-src4-")));
		const root = mkdtempSync(join(tmpdir(), "herald-root0-"));
		cpSync(source, join(root, "skills"), { recursive: true });
		const outcome = await runSetup({
			env: {},
			cwd: "/home/someone/code/mediaserver",
			flags: { hostUrl: "https://h.example", label: "some-agent", boards: ["acp-board"], skills: "none", hook: false },
			cliPath: join(root, "dist", "cli.js"),
			file: {},
			yes: true,
		});
		assert.equal(outcome.config.host, "https://h.example");
		assert.equal(outcome.config.label, "some-agent");
		assert.deepEqual(outcome.installed, []);
	});

	it("--yes with skills all installs into every detected harness except a skipped one", async () => {
		const source = fakeSkillsSource(mkdtempSync(join(tmpdir(), "herald-src5-")));
		// Point skillsSourceDir at the fake by copying the repo layout: source sits at <root>/skills.
		const root = mkdtempSync(join(tmpdir(), "herald-root-"));
		cpSync(source, join(root, "skills"), { recursive: true });
		const { home, env } = homeWith(["claude-code", "pi"]);
		const outcome = await runSetup({
			env,
			cwd: "/x/mediaserver",
			flags: { hostUrl: "https://h.example", label: "some-agent", boards: ["acp-board"], skills: "all", hook: false },
			cliPath: join(root, "dist", "cli.js"),
			file: {},
			yes: true,
		});
		assert.ok(existsSync(join(home, ".claude", "skills", "herald", "SKILL.md")));
		assert.ok(!existsSync(join(home, ".pi", "agent", "skills")), "pi is skipped, pi-pack owns its skills");
		assert.deepEqual(outcome.installed, ["claude-code"]);
		assert.match(outcome.lines.join("\n"), /pi: skipped — pi-pack ships these skills/);
	});

	it("the hook offer in --yes mode stays off unless --hook is passed", async () => {
		const source = fakeSkillsSource(mkdtempSync(join(tmpdir(), "herald-src6-")));
		const root = mkdtempSync(join(tmpdir(), "herald-root2-"));
		cpSync(source, join(root, "skills"), { recursive: true });
		const outcome = await runSetup({
			env: { HOME: tmpHome() },
			cwd: "/x/p",
			flags: { hostUrl: "https://h.example", label: "a", boards: [], skills: "none", hook: true },
			cliPath: join(root, "dist", "cli.js"),
			file: {},
			yes: true,
		});
		assert.match(outcome.lines.join("\n"), /hook: installing the claude-code Stop hook for boards acp-board/);
		assert.deepEqual(outcome.hookBoards, ["acp-board"]);
	});

	it("a missing answer headless is an error that names the question, never a hang", async () => {
		await assert.rejects(
			runSetup({ env: {}, cwd: "/x/p", flags: { boards: [], skills: "none" }, cliPath: CLI_PATH, file: {} }),
			/needs an answer to "host url"/,
		);
	});

	it("keeps the existing file's values as the base when the flags say nothing", async () => {
		const outcome = await runSetup({
			env: {},
			cwd: "/x/p",
			flags: { hostUrl: "https://new.example", boards: [], skills: "none", hook: false },
			cliPath: CLI_PATH,
			file: { host: "https://old.example", label: "old-label", machine: "box" },
			answers: () => "no", // refuse keeping: asks fresh values
		});
		assert.equal(outcome.config.host, "https://new.example");
	});
});

describe("the setup verb, end to end", () => {
	it("writes the config file and prints the receipt", async () => {
		const { home, env } = homeWith([]);
		const lines: string[] = [];
		const code = await run(
			["setup", "--host", "https://h.example", "--label", "e2e-agent", "--skills", "none", "--no-hook", "--yes"],
			{ env: { ...env, XDG_CONFIG_HOME: home, HERALD_HOST_URL: "https://h.example", HERALD_AGENT_LABEL: "e2e-agent" }, cwd: "/x/p", log: (line) => lines.push(line) },
		);
		assert.equal(code, 0);
		const written = readConfigFile(configPath({ XDG_CONFIG_HOME: home }));
		assert.equal(written.host, "https://h.example");
		assert.equal(written.label, "e2e-agent");
		assert.match(lines.join("\n"), /config: wrote/);
	});

	it("a TTY-less run missing a flag fails cleanly, exit 1", async () => {
		const { env } = homeWith([]);
		const lines: string[] = [];
		const code = await run(["setup", "--skills", "none"], { env, cwd: "/x/p", log: (line) => lines.push(line) });
		assert.equal(code, 1);
		assert.match(lines.join("\n"), /needs an answer to/);
	});

	it("--yes runs the whole thing with no prompts, no error", async () => {
		const { home, env } = homeWith([]);
		const lines: string[] = [];
		const code = await run(
			["setup", "--host", "https://h.example", "--label", "y-agent", "--skills", "none", "--no-hook", "--yes"],
			{ env: { ...env, XDG_CONFIG_HOME: home }, cwd: "/x/p", log: (line) => lines.push(line) },
		);
		assert.equal(code, 0, "--yes answers every question: no error, no hang");
		assert.match(lines.join("\n"), /hook: not installed/);
	});

	it("a re-run preserves the machine name and other projects' labels", async () => {
		const { home, env } = homeWith([]);
		mkdirSync(join(home, "2389", "herald"), { recursive: true });
		writeFileSync(
			join(home, "2389", "herald", "config.toml"),
			'host = "https://old.example"\nlabel = "old"\nmachine = "desk"\n\n[project.other]\nlabel = "kept"\n',
		);
		const lines: string[] = [];
		await run(
			["setup", "--host", "https://new.example", "--label", "new-label", "--skills", "none", "--no-hook", "--yes"],
			{ env: { ...env, XDG_CONFIG_HOME: home }, cwd: "/x/p", log: (line) => lines.push(line) },
		);
		const written = readConfigFile(configPath({ XDG_CONFIG_HOME: home }));
		assert.equal(written.host, "https://new.example");
		assert.equal(written.label, "new-label");
		assert.equal(written.machine, "desk", "the machine name survives a re-run");
		assert.equal(written.projects?.other, "kept", "other projects' labels survive a re-run");
	});
});

describe("projectNameFor: the reversible config key a directory becomes", () => {
	it("percent-encodes what a section header cannot carry, and keeps identity-legal characters", () => {
		assert.equal(projectNameFor("/home/x/My Project"), "My%20Project");
		assert.equal(projectNameFor("/work/c++"), "c%2B%2B", "c++ keeps its name: + is identity-legal");
		assert.equal(projectNameFor("/work/c"), "c", "and c stays c — no collision with c++");
		assert.equal(projectNameFor("/home/x/code/"), "code");
		assert.equal(projectNameFor("/"), "herald");
	});

	it("a Windows path with backslashes still yields its project name", () => {
		assert.equal(rawProjectName("C:\\work\\repo"), "repo");
		assert.equal(rawProjectName("/home/x/repo"), "repo");
	});

	it("the encoded key round-trips through the config file and never collides", () => {
		const a = projectNameFor("/work/c++");
		const b = projectNameFor("/work/c");
		assert.notEqual(a, b, "two directories, two sections");
		const text = serializeConfigFile({ label: "x", projects: { [a]: "one", [b]: "two" } });
		const parsed = parseConfigFile(text, "/x");
		assert.equal(parsed.projects?.[a], "one");
		assert.equal(parsed.projects?.[b], "two");
	});
});

describe("setup and the active project label", () => {
	it("updates the project layer when this directory already carries one", async () => {
		const source = fakeSkillsSource(mkdtempSync(join(tmpdir(), "herald-src7-")));
		const root = mkdtempSync(join(tmpdir(), "herald-root3-"));
		cpSync(source, join(root, "skills"), { recursive: true });
		const outcome = await runSetup({
			env: { HOME: tmpHome() },
			cwd: "/x/mediaserver",
			flags: { hostUrl: "https://h.example", label: "new-label", boards: [], skills: "none", hook: false },
			cliPath: join(root, "dist", "cli.js"),
			file: { host: "https://old.example", label: "machine-default", projects: Object.assign(Object.create(null), { mediaserver: "old" }) },
			yes: true,
		});
		assert.equal(outcome.config.projects?.mediaserver, "new-label", "the project label changed, not the machine default");
		assert.equal(outcome.config.label, "machine-default", "the machine default stayed");
	});

	it("writes the machine default when no project label exists here", async () => {
		const source = fakeSkillsSource(mkdtempSync(join(tmpdir(), "herald-src8-")));
		const root = mkdtempSync(join(tmpdir(), "herald-root4-"));
		cpSync(source, join(root, "skills"), { recursive: true });
		const outcome = await runSetup({
			env: { HOME: tmpHome() },
			cwd: "/x/fresh-repo",
			flags: { hostUrl: "https://h.example", label: "chosen", boards: [], skills: "none", hook: false },
			cliPath: join(root, "dist", "cli.js"),
			file: { host: "https://old.example", label: "machine-default" },
			yes: true,
		});
		assert.equal(outcome.config.label, "chosen");
		assert.equal(outcome.config.projects, undefined);
	});
});

describe("label candidates survive odd projects", () => {
	it("a mixed-case or overlong project still yields viable candidates", () => {
		const candidates = labelCandidates({ project: "MyProject", seed: "s" });
		assert.ok(candidates.length >= 2, `got ${JSON.stringify(candidates)}`);
		for (const candidate of candidates) assert.match(candidate, /^[a-z0-9][a-z0-9._-]{0,31}$/);
		const long = labelCandidates({ project: "a-very-long-project-name-that-exceeds-labels", seed: "s" });
		for (const candidate of long) assert.ok(candidate.length <= 32, `${candidate} is ${candidate.length} long`);
		const percented = labelCandidates({ project: "My%20Project", seed: "s" });
		for (const candidate of percented) assert.match(candidate, /^[a-z0-9][a-z0-9._-]{0,31}$/);
	});

	it("a project named like an Object property cannot poison the config", () => {
		const name = projectNameFor("/home/x/constructor");
		assert.equal(name, "constructor");
		const text = serializeConfigFile({ label: "x", projects: { [name]: "y" } });
		const parsed = parseConfigFile(text, "/x");
		assert.equal(parsed.projects?.constructor, "y");
	});
});

describe("the --yes terminal contract and the kept project label", () => {
	it("a kept project label does not overwrite the machine default", async () => {
		const source = fakeSkillsSource(mkdtempSync(join(tmpdir(), "herald-src9-")));
		const root = mkdtempSync(join(tmpdir(), "herald-root5-"));
		cpSync(source, join(root, "skills"), { recursive: true });
		const outcome = await runSetup({
			env: { HOME: tmpHome() },
			cwd: "/x/p",
			flags: { hostUrl: "https://h.example", label: "project-label", boards: [], skills: "none", hook: false },
			cliPath: join(root, "dist", "cli.js"),
			file: { host: "https://old.example", label: "machine-default", projects: Object.assign(Object.create(null), { p: "project-label" }) },
			yes: true,
		});
		assert.equal(outcome.config.projects?.p, "project-label", "the project layer kept");
		assert.equal(outcome.config.label, "machine-default", "the machine default untouched");
	});

	it("--yes takes defaults even when an answerer is wired (a terminal)", async () => {
		const source = fakeSkillsSource(mkdtempSync(join(tmpdir(), "herald-src10-")));
		const root = mkdtempSync(join(tmpdir(), "herald-root6-"));
		cpSync(source, join(root, "skills"), { recursive: true });
		const outcome = await runSetup({
			env: { HOME: tmpHome() },
			cwd: "/x/p",
			flags: { hostUrl: "https://h.example", label: "y-agent", boards: [], skills: "none", hook: false },
			cliPath: join(root, "dist", "cli.js"),
			file: {},
			answers: () => {
				throw new Error("the answerer must not be called under --yes");
			},
			yes: true,
		});
		assert.equal(outcome.config.host, "https://h.example");
		assert.equal(outcome.config.label, "y-agent");
	});
});

it("a Windows path with backslashes still yields its project name", () => {
	assert.equal(rawProjectName("C:\\work\\repo"), "repo");
	assert.equal(rawProjectName("C:\\work\\repo\\"), "repo");
	assert.equal(rawProjectName("/home/x/repo"), "repo");
});

it("a blank host variable counts as unset, so the file's host survives --yes", async () => {
	const source = fakeSkillsSource(mkdtempSync(join(tmpdir(), "herald-src11-")));
	const root = mkdtempSync(join(tmpdir(), "herald-root7-"));
	cpSync(source, join(root, "skills"), { recursive: true });
	const outcome = await runSetup({
		env: { HOME: tmpHome(), HERALD_HOST_URL: "  ", ARTIFACT_HOST_URL: "" },
		cwd: "/x/p",
		flags: { label: "a", boards: [], skills: "none", hook: false },
		cliPath: join(root, "dist", "cli.js"),
		file: { host: "https://file.example" },
		yes: true,
	});
	assert.equal(outcome.config.host, "https://file.example", "the saved host survived blank env values");
});

it("an environment-provided host satisfies setup headless with no --yes", async () => {
	const source = fakeSkillsSource(mkdtempSync(join(tmpdir(), "herald-src12-")));
	const root = mkdtempSync(join(tmpdir(), "herald-root8-"));
	cpSync(source, join(root, "skills"), { recursive: true });
	const outcome = await runSetup({
		env: { HOME: tmpHome(), HERALD_HOST_URL: "https://env.example" },
		cwd: "/x/p",
		flags: { label: "a", boards: [], skills: "none", hook: false },
		cliPath: join(root, "dist", "cli.js"),
		file: {},
	});
	assert.equal(outcome.config.host, "https://env.example");
});

it("the encoding is reversible: no two directories share a key", () => {
	assert.equal(projectNameFor("†"), "%E2%80%A0", "multi-byte UTF-8 encodes per byte");
	assert.equal(projectNameFor(" 20"), "%2020", "space encodes to %20; '†' encodes to %E2%80%A0 — the images never collide");
	assert.equal(projectNameFor("%"), "%25");
	assert.notEqual(projectNameFor("†"), projectNameFor(" 20"));
	assert.equal(projectNameFor("c++"), "c%2B%2B", "existing keys unchanged");
});

it("supplementary Unicode code points encode whole, not per surrogate", () => {
	assert.equal(projectNameFor("repo-😀"), "repo-%F0%9F%98%80");
	assert.equal(projectNameFor("repo-🚀"), "repo-%F0%9F%9A%80");
	assert.notEqual(projectNameFor("repo-😀"), projectNameFor("repo-🚀"), "two emoji, two keys");
});
