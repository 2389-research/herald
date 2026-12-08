import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseConfigFile, readConfigFile, writeConfigFile } from "../src/config-file.ts";
import { labelLayers, labelSet, labelShowLines, labelIdentityAfter } from "../src/label.ts";
import { configPath } from "../src/paths.ts";
import { run } from "../src/cli.ts";

const CWD = "/home/someone/code/herald";

function tmpHome(): string {
	return mkdtempSync(join(tmpdir(), "herald-label-"));
}

function fileIn(home: string): string {
	return configPath({ XDG_CONFIG_HOME: home });
}

function writeConfig(home: string, text: string): string {
	const path = fileIn(home);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
	return path;
}

describe("labelLayers: the precedence chain, named", () => {
	it("lists every layer in order and marks the winner", () => {
		const file = parseConfigFile('label = "machine-default"\n[project.mediaserver]\nlabel = "project-label"\n', "/x");
		const { layers, winner } = labelLayers({
			cwd: "/home/someone/code/mediaserver",
			flags: {},
			env: {},
			file,
		});
		assert.deepEqual(layers.map((layer) => layer.source), ["flag", "env", "file", "file"]);
		assert.equal(winner?.value, "project-label", "the project section wins over the machine default");
		assert.match(winner!.detail, /\[project\.mediaserver\]/);
	});

	it("a flag wins over everything, and an env var beats the file", () => {
		const file = parseConfigFile('label = "machine-default"\n', "/x");
		const flagged = labelLayers({ cwd: CWD, flags: { agentLabel: "flag" }, env: { HERALD_AGENT_LABEL: "env" }, file });
		assert.equal(flagged.winner?.source, "flag");
		const envOnly = labelLayers({ cwd: CWD, flags: {}, env: { HERALD_AGENT_LABEL: "env" }, file });
		assert.equal(envOnly.winner?.value, "env");
	});

	it("no layer set means no winner", () => {
		const { winner } = labelLayers({ cwd: CWD, flags: {}, env: {}, file: {} });
		assert.equal(winner, undefined);
	});
});

describe("labelSet: writing the config file", () => {
	it("sets this project's section and leaves other projects alone", () => {
		const file = parseConfigFile('label = "machine-default"\n[project.other]\nlabel = "kept"\n', "/x");
		const { values, lines } = labelSet({ name: "new-label", machineWide: false, project: "herald", projectKey: "herald", file, path: "/x/config.toml" });
		assert.equal(values.projects!.herald, "new-label");
		assert.equal(values.projects!.other, "kept");
		assert.equal(values.label, "machine-default");
		assert.match(lines[0]!, /\[project\.herald\] to "new-label"/);
	});

	it("--machine sets the machine default and touches no project section", () => {
		const file = parseConfigFile('[project.other]\nlabel = "kept"\n', "/x");
		const { values, lines } = labelSet({ name: "machine-label", machineWide: true, project: "herald", projectKey: "herald", file, path: "/x/config.toml" });
		assert.equal(values.label, "machine-label");
		assert.deepEqual(values.projects, { other: "kept" });
		assert.match(lines[0]!, /machine default to "machine-label"/);
	});

	it("refuses a label the host would reject", () => {
		assert.throws(() => labelSet({ name: "Bad Label!", machineWide: false, project: "p", projectKey: "p", file: {}, path: "/x" }), /lowercase \[a-z0-9\._-\]/);
	});

	it("the written file parses back to the same values", () => {
		const home = tmpHome();
		const path = fileIn(home);
		const file = readConfigFile(path);
		const { values } = labelSet({ name: "round-trip", machineWide: false, project: "herald", projectKey: "herald", file, path });
		writeConfigFile(path, values);
		const reread = readConfigFile(path);
		assert.deepEqual({ ...reread, projects: reread.projects ? { ...reread.projects } : undefined }, { ...values, projects: values.projects ? { ...values.projects } : undefined });
	});
});

describe("labelShowLines and the identity a set produces", () => {
	it("names the winner and shows the set commands when nothing is set", () => {
		const lines = labelShowLines({ identity: "x@herald@laptop", project: "herald", machine: "laptop", layers: [{ source: "env", detail: "env var" }], winner: undefined });
		assert.match(lines[0]!, /label: \(none/);
		assert.match(lines.at(-2)!, /herald label <name>/);
	});

	it("the identity after a set is label@project@machine", () => {
		assert.equal(labelIdentityAfter("clint-media", "mediaserver", "laptop"), "clint-media@mediaserver@laptop");
	});
});

describe("the label verb, end to end", () => {
	it("shows the resolution chain", async () => {
		const home = tmpHome();
		writeConfig(home, 'label = "machine-default"\n[project.herald]\nlabel = "project-label"\n');
		const lines: string[] = [];
		const code = await run(["label"], { env: { XDG_CONFIG_HOME: home }, cwd: CWD, log: (line) => lines.push(line) });
		assert.equal(code, 0);
		assert.match(lines[0]!, /label: project-label/);
		assert.equal(lines.filter((line) => line.includes("wins")).length, 1);
		assert.equal(lines.filter((line) => line.includes("(nothing)")).length, 2, "flag and env layers show as empty");
	});

	it("sets a project label, and a later readConfig resolves it", async () => {
		const home = tmpHome();
		const lines: string[] = [];
		const code = await run(["label", "fresh-agent"], { env: { XDG_CONFIG_HOME: home }, cwd: CWD, log: (line) => lines.push(line) });
		assert.equal(code, 0);
		assert.match(lines[0]!, /\[project\.herald\] to "fresh-agent"/);
		const file = parseConfigFile(readFileSync(fileIn(home), "utf8"), "written");
		assert.equal(file.projects!.herald, "fresh-agent");
	});

	it("refuses a bad label with the usage error, exit 1", async () => {
		const home = tmpHome();
		const lines: string[] = [];
		const code = await run(["label", "NOT VALID"], { env: { XDG_CONFIG_HOME: home }, cwd: CWD, log: (line) => lines.push(line) });
		assert.equal(code, 1);
		assert.match(lines.join("\n"), /lowercase/);
	});

	it("--machine <name> sets the machine default (valued flag implies set)", async () => {
		const home = tmpHome();
		writeConfig(home, '[project.other]\nlabel = "kept"\n');
		const lines: string[] = [];
		const code = await run(["label", "--machine", "box-agent"], { env: { XDG_CONFIG_HOME: home }, cwd: CWD, log: (line) => lines.push(line) });
		assert.equal(code, 0);
		assert.match(lines[0]!, /machine default to "box-agent"/);
		const file = parseConfigFile(readFileSync(fileIn(home), "utf8"), "written");
		assert.equal(file.label, "box-agent");
		assert.deepEqual({ ...file.projects }, { other: "kept" }, "no project section is touched");
	});

	it("refuses a positional name and --machine <name> together", async () => {
		const home = tmpHome();
		const lines: string[] = [];
		const code = await run(["label", "mine", "--machine", "theirs"], { env: { XDG_CONFIG_HOME: home }, cwd: CWD, log: (line) => lines.push(line) });
		assert.equal(code, 1);
		assert.match(lines.join("\n"), /not both/);
		const file = readConfigFile(fileIn(home));
		assert.equal(file.label, undefined, "nothing was written");
	});
});

it("the show path honors --label on this invocation", async () => {
	const home = tmpHome();
	writeConfig(home, 'label = "machine-default"\n');
	const lines: string[] = [];
	await run(["label", "--label", "flag-agent"], { env: { XDG_CONFIG_HOME: home, HERALD_AGENT_LABEL: "env-agent" }, cwd: CWD, log: (line) => lines.push(line) });
	assert.match(lines.join("\n"), /label: flag-agent/);
	assert.match(lines.join("\n"), /identity: flag-agent@herald@/);
});

it("a blank file value counts as unset: the machine default wins the chain", async () => {
	const home = tmpHome();
	writeConfig(home, 'label = "machine-label"\n[project.herald]\nlabel = "   "\n');
	const lines: string[] = [];
	await run(["label"], { env: { XDG_CONFIG_HOME: home }, cwd: CWD, log: (line) => lines.push(line) });
	assert.match(lines.join("\n"), /label: machine-label/);
});
