import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readConfig, type HeraldConfig } from "../src/config.ts";
import { parseConfigFile, readConfigFile, serializeConfigFile } from "../src/config-file.ts";
import { initConfigFile } from "../src/init.ts";
import { configPath } from "../src/paths.ts";
import { run } from "../src/cli.ts";

const CWD = "/home/someone/code/herald";

/** A temp `$XDG_CONFIG_HOME`, so no test reads or writes the developer's real config file. */
function tmpHome(): string {
	return mkdtempSync(join(tmpdir(), "herald-config-"));
}

/** The config file under one temp home. */
function fileIn(home: string): string {
	return configPath({ XDG_CONFIG_HOME: home });
}

/** Put `text` where a config file lives, making the directory it needs. */
function writeConfig(home: string, text: string): string {
	const path = fileIn(home);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
	return path;
}

const LABELLED = { HERALD_HOST_URL: "https://artifacts.example.ts.net", HERALD_AGENT_LABEL: "herald-test", HERALD_MACHINE: "laptop" };

describe("the config file: three flat keys, hand-read", () => {
	it("round-trips through the writer and the reader", () => {
		const text = serializeConfigFile({ host: "https://artifacts.example.ts.net", label: "herald-test", machine: "laptop" });
		assert.deepEqual(parseConfigFile(text, "/x/config.toml"), {
			host: "https://artifacts.example.ts.net",
			label: "herald-test",
			machine: "laptop",
		});
	});

	it("reads comments and blank lines as nothing, and leaves absent keys out", () => {
		const values = parseConfigFile('# a comment\n\n  host = "https://h.example"  \n\n', "/x/config.toml");
		assert.deepEqual(values, { host: "https://h.example" });
	});

	it("refuses an unknown key, naming the line", () => {
		assert.throws(() => parseConfigFile('host = "https://h.example"\nboard = "acp-board"\n', "/x/config.toml"), (error: Error) => {
			assert.match(error.message, /^\/x\/config\.toml:2: unknown key "board"; this file has host, label, machine/);
			return true;
		});
	});

	it("refuses a section header, because this file has none", () => {
		assert.throws(() => parseConfigFile('[identity]\nlabel = "x"\n', "/x/config.toml"), /:1: the only sections are \[project\.<name>\]/);
	});

	it("refuses a line that is not key = \"value\", naming the line", () => {
		assert.throws(() => parseConfigFile('machine = laptop\n', "/x/config.toml"), /:1: "machine = laptop" is not a key = "value" line/);
		assert.throws(() => parseConfigFile('label = "a b" trailing\n', "/x/config.toml"), /:1: .* is not a key = "value" line/);
	});

	it("refuses the same key twice instead of silently keeping one", () => {
		assert.throws(() => parseConfigFile('label = "a"\nlabel = "b"\n', "/x/config.toml"), /:2: "label" is set twice/);
	});

	it("reads a missing file as no config, and writes what the writer wrote", () => {
		const home = tmpHome();
		assert.deepEqual(readConfigFile(fileIn(home)), {});
		const path = writeConfig(home, serializeConfigFile({ host: "https://h.example", label: "me" }));
		assert.deepEqual(readConfigFile(path), { host: "https://h.example", label: "me" });
	});
});

describe("herald init: capture the environment, ask nothing", () => {
	it("writes the three keys and says where each value came from", () => {
		const home = tmpHome();
		const lines = initConfigFile({ env: { XDG_CONFIG_HOME: home, ...LABELLED } });
		const path = fileIn(home);
		assert.equal(lines[0], `herald: wrote ${path}`);
		assert.deepEqual(readConfigFile(path), {
			host: "https://artifacts.example.ts.net",
			label: "herald-test",
			machine: "laptop",
		});
		assert.match(lines.join("\n"), /host .*from the environment/);
		assert.match(lines.join("\n"), /machine = "laptop".*from the environment/);
		assert.match(lines.at(-1)!, /--host, --label and --machine beat this file/);
	});

	it("derives the machine from this host's name when nothing names it", () => {
		const home = tmpHome();
		const lines = initConfigFile({ env: { XDG_CONFIG_HOME: home, HERALD_HOST_URL: "https://h.example", HERALD_AGENT_LABEL: "me" } });
		assert.deepEqual(readConfigFile(fileIn(home)), { host: "https://h.example", label: "me", machine: hostname() });
		assert.match(lines.join("\n"), /machine = ".*".*derived from this host's name/);
		// Derived once, it is a file value from then on: no more identity warning about the machine.
		assert.equal(readConfig({ XDG_CONFIG_HOME: home }, { cwd: CWD }).machineSource, "file");
	});

	it("refuses to overwrite an existing file, and names it", () => {
		const home = tmpHome();
		const path = writeConfig(home, 'label = "old"\n');
		assert.throws(() => initConfigFile({ env: { XDG_CONFIG_HOME: home, ...LABELLED } }), (error: Error) => {
			assert.match(error.message, /a config file is already at .*config\.toml; run "herald init --force"/);
			return true;
		});
		assert.equal(readFileSync(path, "utf8"), 'label = "old"\n', "the refused run wrote nothing");
	});

	it("--force rewrites the file, keeping a value the environment does not override", () => {
		const home = tmpHome();
		writeConfig(home, serializeConfigFile({ host: "https://old.example", label: "old", machine: "oldbox" }));
		initConfigFile({ env: { XDG_CONFIG_HOME: home, HERALD_HOST_URL: "https://new.example", HERALD_AGENT_LABEL: "new" }, force: true });
		assert.deepEqual(readConfigFile(fileIn(home)), { host: "https://new.example", label: "new", machine: "oldbox" });
	});

	it("refuses a host that is not a URL, and a label the host would reject", () => {
		const home = tmpHome();
		assert.throws(
			() => initConfigFile({ env: { XDG_CONFIG_HOME: home, HERALD_HOST_URL: "artifacts.example.ts.net", HERALD_AGENT_LABEL: "me" } }),
			/the host URL must be a URL/,
		);
		assert.throws(
			() => initConfigFile({ env: { XDG_CONFIG_HOME: home, HERALD_HOST_URL: "https://h.example", HERALD_AGENT_LABEL: "Me Agent" } }),
			/the label "Me Agent" must be lowercase \[a-z0-9._-\], 32 characters max/,
		);
		assert.deepEqual(readConfigFile(fileIn(home)), {}, "a refused run writes no file");
	});

	it("says which export to set when the environment names no host or no label", () => {
		const home = tmpHome();
		assert.throws(() => initConfigFile({ env: { XDG_CONFIG_HOME: home, HERALD_AGENT_LABEL: "me" } }), /set HERALD_HOST_URL/);
		assert.throws(() => initConfigFile({ env: { XDG_CONFIG_HOME: home, HERALD_HOST_URL: "https://h.example" } }), /set HERALD_AGENT_LABEL/);
	});

	it("keeps a flag out of the file: a flag is one invocation, not a setting", async () => {
		const home = tmpHome();
		const lines: string[] = [];
		const code = await run(["init", "--host", "https://flag.example", "--label", "flagged"], {
			env: { XDG_CONFIG_HOME: home, ...LABELLED },
			cwd: CWD,
			log: (line) => lines.push(line),
		});
		assert.equal(code, 0, lines.join("\n"));
		assert.deepEqual(readConfigFile(fileIn(home)), {
			host: "https://artifacts.example.ts.net",
			label: "herald-test",
			machine: "laptop",
		});
	});

	it("answers exit 1 with the refusal when the file is already there", async () => {
		const home = tmpHome();
		writeConfig(home, serializeConfigFile({ host: "https://h.example", label: "me" }));
		const lines: string[] = [];
		const code = await run(["init"], { env: { XDG_CONFIG_HOME: home, ...LABELLED }, cwd: CWD, log: (line) => lines.push(line) });
		assert.equal(code, 1);
		assert.match(lines[0]!, /already at .*config\.toml/);
	});
});

describe("precedence: flag, then env, then file, then derived", () => {
	/** A config file naming one machine, one host and one label, as `herald init` would write it. */
	function homeWithFile(): string {
		const home = tmpHome();
		writeConfig(home, serializeConfigFile({ host: "https://file.example", label: "file-label", machine: "filebox" }));
		return home;
	}

	it("a flag beats the environment and the file", () => {
		const home = homeWithFile();
		const config: HeraldConfig = readConfig(
			{ XDG_CONFIG_HOME: home, HERALD_HOST_URL: "https://env.example", HERALD_AGENT_LABEL: "env-label", HERALD_MACHINE: "envbox" },
			{ cwd: CWD, flags: { hostUrl: "https://flag.example", agentLabel: "flag-label", machine: "flagbox" } },
		);
		assert.equal(config.hostUrl, "https://flag.example");
		assert.equal(config.agentLabel, "flag-label");
		assert.equal(config.machine, "flagbox");
		assert.equal(config.machineSource, "flag");
	});

	it("the environment beats the file", () => {
		const home = homeWithFile();
		const config = readConfig({ XDG_CONFIG_HOME: home, ...LABELLED }, { cwd: CWD });
		assert.equal(config.hostUrl, "https://artifacts.example.ts.net");
		assert.equal(config.agentLabel, "herald-test");
		assert.equal(config.machine, "laptop");
		assert.equal(config.machineSource, "env");
	});

	it("the file beats what the machine derives", () => {
		const home = homeWithFile();
		const config = readConfig({ XDG_CONFIG_HOME: home }, { cwd: CWD });
		assert.equal(config.hostUrl, "https://file.example");
		assert.equal(config.agentLabel, "file-label");
		assert.equal(config.machine, "filebox", "not this host's name");
		assert.equal(config.machineSource, "file");
		assert.equal(config.identity, "file-label@herald@filebox");
	});

	it("derivation is the floor: this host's name, and no label at all", () => {
		const config = readConfig({ XDG_CONFIG_HOME: tmpHome() }, { cwd: CWD });
		assert.equal(config.hostUrl, "");
		assert.equal(config.agentLabel, undefined);
		assert.equal(config.machine, hostname());
		assert.equal(config.machineSource, "hostname");
	});

	it("a blank variable counts as unset, so the file still answers", () => {
		const home = homeWithFile();
		const config = readConfig({ XDG_CONFIG_HOME: home, HERALD_HOST_URL: "  ", HERALD_AGENT_LABEL: "" }, { cwd: CWD });
		assert.equal(config.hostUrl, "https://file.example");
		assert.equal(config.agentLabel, "file-label");
	});

	it("a config file that does not parse names its line instead of half-applying", () => {
		const home = tmpHome();
		const path = writeConfig(home, 'host = "https://h.example"\nnot a line\n');
		assert.throws(() => readConfig({ XDG_CONFIG_HOME: home }, { cwd: CWD }), new RegExp(`${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:2:`));
	});
});

describe("the config file: project label sections", () => {
	it("parses a [project.<name>] section's label and round-trips it through the writer", () => {
		const values = parseConfigFile('host = "https://h.example"\n[project.mediaserver]\nlabel = "clint-media"\n', "/x/config.toml");
		assert.equal(values.host, "https://h.example");
		assert.deepEqual(Object.assign({}, values.projects), { mediaserver: "clint-media" });
		const round = parseConfigFile(serializeConfigFile(values), "/x/config.toml");
		assert.equal(round.host, values.host);
		assert.deepEqual(Object.assign({}, round.projects), Object.assign({}, values.projects));
	});

	it("carries several project sections and preserves unknown keys on rewrite", () => {
		const text = 'host = "https://h.example"\nlabel = "x"\n\n[project.a]\nlabel = "a-label"\n[project.b]\nlabel = "b-label"\n';
		const out = serializeConfigFile(parseConfigFile(text, "/x/config.toml"));
		assert.match(out, /\[project\.a\]\nlabel = "a-label"/);
		assert.match(out, /\[project\.b\]\nlabel = "b-label"/);
		assert.match(out, /^host = /m, "machine-wide keys come first");
	});

	it("drops a section header with no label line under it", () => {
		const values = parseConfigFile('host = "https://h.example"\n[project.empty]\n', "/x/config.toml");
		assert.deepEqual(values, { host: "https://h.example" });
	});

	it("refuses a project key outside the encoder's image, naming the fix", () => {
		// The encoder never emits a literal space or a malformed escape: storing such a key would
		// be a silent no-op section that matches no directory, forever.
		assert.throws(
			() => parseConfigFile('[project.my repo]\nlabel = "x"\n', "/x"),
			/a project key carries only letters, digits, dot, dash, underscore, or a %XX escape/,
		);
		assert.throws(() => parseConfigFile('[project.%ZZ]\nlabel = "x"\n', "/x"), /%XX escape/);
		assert.throws(() => parseConfigFile('[project.%2G]\nlabel = "x"\n', "/x"), /%XX escape/);
		assert.throws(() => parseConfigFile('[project.]\nlabel = "x"\n', "/x"), /project key/);
	});

	it("still accepts every key the encoder emits", () => {
		for (const key of ["newrepo", "my%20repo", "c%2B%2B", "a.b-c_d"]) {
			const values = parseConfigFile(`[project.${key}]\nlabel = "x"\n`, "/x");
			assert.equal(values.projects?.[key], "x");
		}
	});

	it("refuses a key a project section does not carry, and a label set twice there", () => {
		assert.throws(() => parseConfigFile('[project.a]\nhost = "https://h.example"\n', "/x"), /a \[project\.\*\] section carries only "label"/);
		assert.throws(() => parseConfigFile('[project.a]\nlabel = "x"\nlabel = "y"\n', "/x"), /label" is set twice in \[project\.a\]/);
		assert.throws(() => parseConfigFile('[project.a]\nlabel = "x"\n[project.a]\nlabel = "y"\n', "/x"), /appears twice/);
		assert.throws(() => parseConfigFile('[project.a]\nlabel = ""\nlabel = "y"\n', "/x"), /"label" is set twice in \[project\.a\]/);
	});

	it("refuses a section header that is not [project.<name>]", () => {
		assert.throws(() => parseConfigFile('[identity]\nlabel = "x"\n', "/x"), /:1: the only sections are \[project\.<name>\]/);
		assert.throws(() => parseConfigFile('[project]\nlabel = "x"\n', "/x"), /the only sections are/);
	});

	it("this project's label beats the machine default, and another project's does not", () => {
		const home = tmpHome();
		writeConfig(
			home,
			serializeConfigFile({ host: "https://h.example", label: "machine-default", projects: { herald: "project-label", other: "elsewhere" } }),
		);
		const here = readConfig({ XDG_CONFIG_HOME: home }, { cwd: "/home/someone/code/herald" });
		assert.equal(here.agentLabel, "project-label");
		assert.equal(here.identity, "project-label@herald@" + hostname());
		const there = readConfig({ XDG_CONFIG_HOME: home }, { cwd: "/home/someone/code/other-repo" });
		assert.equal(there.agentLabel, "machine-default");
	});

	it("a flag and an environment variable still beat the project section", () => {
		const home = tmpHome();
		writeConfig(home, serializeConfigFile({ label: "machine-default", projects: { herald: "project-label" } }));
		assert.equal(readConfig({ XDG_CONFIG_HOME: home, HERALD_AGENT_LABEL: "env-label" }, { cwd: CWD }).agentLabel, "env-label");
		assert.equal(
			readConfig({ XDG_CONFIG_HOME: home }, { cwd: CWD, flags: { agentLabel: "flag-label" } }).agentLabel,
			"flag-label",
		);
	});

	it("a project label joins the identity the same way any label does", () => {
		const home = tmpHome();
		writeConfig(home, serializeConfigFile({ host: "https://h.example", machine: "laptop", projects: { herald: "proj-x" } }));
		const config = readConfig({ XDG_CONFIG_HOME: home }, { cwd: "/home/someone/code/herald" });
		assert.equal(config.identity, "proj-x@herald@laptop");
	});
});
