import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	WAKE_PREFIX,
	claudeCodeHookCommand,
	claudeCodeStopScriptPath,
	claudeSettingsPath,
	hookLines,
} from "../src/hooks.ts";
import { run } from "../src/cli.ts";

const CWD = "/home/someone/code/herald";
/** The built CLI: a hook runs the same file a global install runs, so the wrapper test uses it. */
const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

/** One throwaway home for Herald's files and one for Claude Code's own directory. */
function homes(): { env: Record<string, string>; settings: string; script: string } {
	const env = {
		XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), "herald-hook-config-")),
		CLAUDE_CONFIG_DIR: mkdtempSync(join(tmpdir(), "herald-hook-claude-")),
	};
	return { env, settings: claudeSettingsPath(env), script: claudeCodeStopScriptPath(env) };
}

/** A settings file as another tool left it: a permission mode, another event, another Stop hook. */
const OTHER_SETTINGS = {
	permissions: { defaultMode: "auto" },
	hooks: {
		PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "prettier --write" }] }],
		Stop: [{ hooks: [{ type: "command", command: "some-other-tool" }] }],
	},
};

/** The parsed settings file, as JSON the assertions can walk. */
function readJson(path: string): any {
	return JSON.parse(readFileSync(path, "utf8"));
}

describe("herald hook install claude-code", () => {
	it("adds one Stop entry and leaves every other key and hook alone", () => {
		const { env, settings, script } = homes();
		mkdirSync(join(settings, ".."), { recursive: true });
		writeFileSync(settings, `${JSON.stringify(OTHER_SETTINGS, null, 2)}\n`);

		const lines = hookLines("install", "claude-code", { env, boards: ["acp-board"], cliPath: CLI });
		assert.match(lines[0]!, /^herald: installed the Claude Code Stop hook$/);

		const after = readJson(settings);
		assert.deepEqual(after.permissions, OTHER_SETTINGS.permissions, "another tool's settings are untouched");
		assert.deepEqual(after.hooks.PostToolUse, OTHER_SETTINGS.hooks.PostToolUse);
		assert.deepEqual(after.hooks.Stop[0], OTHER_SETTINGS.hooks.Stop[0], "the other Stop hook stays first");
		assert.equal(after.hooks.Stop.length, 2);
		assert.deepEqual(after.hooks.Stop[1], { hooks: [{ type: "command", command: claudeCodeHookCommand(script) }] });
		assert.ok(existsSync(script), "the wrapper script is written");
	});

	it("writes a wrapper that runs herald check for the boards, sets no HERALD_* variable, and answers a Stop hook", () => {
		const { env, script } = homes();
		hookLines("install", "claude-code", { env, boards: ["acp-board", "acp-crew"], cliPath: "/opt/herald/dist/cli.js" });
		const text = readFileSync(script, "utf8");

		assert.match(text, /^#!\/bin\/sh\n/);
		assert.ok(text.includes('cli="/opt/herald/dist/cli.js"'), "the CLI it runs is the one that installed it");
		assert.ok(
			text.includes('out=$(node "$cli" check --board acp-board --board acp-crew)'),
			"the boards it watches are in the check line",
		);
		assert.ok(text.includes(`"reason":"${WAKE_PREFIX}%s"`), "the feedback carries the wake prefix");
		assert.ok(!/^\s*(export\s+)?HERALD_[A-Z_]+\s*=/m.test(text), "no HERALD_* variable is set: herald resolves its own config");
	});

	it("is idempotent: a second install is one entry, not two", () => {
		const { env, settings } = homes();
		hookLines("install", "claude-code", { env, boards: ["acp-board"], cliPath: CLI });
		const lines = hookLines("install", "claude-code", { env, boards: ["acp-board"], cliPath: CLI });
		assert.match(lines[0]!, /^herald: renewed the Claude Code Stop hook$/);
		assert.equal(readJson(settings).hooks.Stop.length, 1);
	});

	it("refuses a file it cannot parse, and rewrites nothing", () => {
		const { env, settings } = homes();
		mkdirSync(join(settings, ".."), { recursive: true });
		writeFileSync(settings, '{"hooks": {');
		assert.throws(
			() => hookLines("install", "claude-code", { env, boards: ["acp-board"], cliPath: CLI }),
			/settings\.json is not valid JSON/,
		);
		assert.equal(readFileSync(settings, "utf8"), '{"hooks": {', "the malformed file is byte-identical");
	});

	it("refuses a hook that would watch nothing, or a board a shell would split", () => {
		const { env } = homes();
		assert.throws(() => hookLines("install", "claude-code", { env, cliPath: CLI }), /needs --board <slug>/);
		assert.throws(() => hookLines("install", "claude-code", { env, boards: [], cliPath: CLI }), /needs --board <slug>/);
		assert.throws(() => hookLines("install", "claude-code", { env, boards: ["a b"], cliPath: CLI }), /not a board slug/);
	});

	it("refuses a harness it does not wire", () => {
		const { env } = homes();
		assert.throws(
			() => hookLines("install", "codex", { env, boards: ["acp-board"], cliPath: CLI }),
			/needs a harness: claude-code \(got "codex"\)/,
		);
		assert.throws(() => hookLines("bogus", undefined, { env }), /needs install, uninstall or list/);
	});
});

describe("herald hook uninstall claude-code", () => {
	it("removes only herald's entry, keeping the other Stop hook and the other events", () => {
		const { env, settings, script } = homes();
		mkdirSync(join(settings, ".."), { recursive: true });
		writeFileSync(settings, `${JSON.stringify(OTHER_SETTINGS, null, 2)}\n`);
		hookLines("install", "claude-code", { env, boards: ["acp-board"], cliPath: CLI });

		const lines = hookLines("uninstall", "claude-code", { env });
		assert.match(lines[0]!, /^herald: removed the Claude Code Stop hook from .*settings\.json/);

		assert.deepEqual(readJson(settings), OTHER_SETTINGS, "everything that was there before the install is there after");
		assert.ok(!existsSync(script), "the generated script is gone too");
	});

	it("leaves no empty hooks or Stop key behind", () => {
		const { env, settings } = homes();
		hookLines("install", "claude-code", { env, boards: ["acp-board"], cliPath: CLI });
		hookLines("uninstall", "claude-code", { env });
		assert.deepEqual(readJson(settings), {}, 'an empty object, not {"hooks":{"Stop":[]}}');
	});

	it("says so when there is nothing of hers to remove", () => {
		const { env, settings } = homes();
		mkdirSync(join(settings, ".."), { recursive: true });
		writeFileSync(settings, `${JSON.stringify(OTHER_SETTINGS, null, 2)}\n`);
		const lines = hookLines("uninstall", "claude-code", { env });
		assert.match(lines[0]!, /no herald Stop hook in .* — nothing to remove/);
		assert.deepEqual(readJson(settings), OTHER_SETTINGS, "the file is untouched");
	});
});

describe("herald hook list", () => {
	it("says it is not installed, then which boards it watches", () => {
		const { env } = homes();
		const before = hookLines("list", undefined, { env });
		assert.equal(before.length, 1);
		assert.match(before[0]!, /^claude-code: not installed — run "herald hook install claude-code --board <slug>"/);

		hookLines("install", "claude-code", { env, boards: ["acp-board", "acp-crew"], cliPath: CLI });
		const after = hookLines("list", undefined, { env }).join("\n");
		assert.match(after, /^claude-code: installed — Stop runs sh ".*claude-code-stop\.sh"/m);
		assert.match(after, /boards: {3}acp-board, acp-crew/);
	});

	it("reports a settings file it cannot read instead of failing", () => {
		const { env, settings } = homes();
		mkdirSync(join(settings, ".."), { recursive: true });
		writeFileSync(settings, "not json");
		assert.match(hookLines("list", undefined, { env })[0]!, /^claude-code: unknown — cannot read it: .*not valid JSON/);
	});
});

describe("the generated wrapper, run for real", () => {
	it(
		"is silent with no news, then answers a Stop hook with the wake lines",
		{ skip: !existsSync(CLI) && "dist/cli.js is not built" },
		() => {
			const { env, script } = homes();
			const agentDir = mkdtempSync(join(tmpdir(), "herald-hook-agent-"));
			const journalDir = join(agentDir, "artifacts-doorbell");
			const journal = join(journalDir, "journal.jsonl");
			mkdirSync(journalDir, { recursive: true });
			const entry = (id: string): string =>
				`${JSON.stringify({
					at: "2026-12-02T10:00:00.000Z",
					event: "changed",
					slug: "acp-board",
					changes: [`+ open.${id}`],
					own: false,
					writer: { login: "harper" },
				})}\n`;
			writeFileSync(journal, entry("acpold1"));
			hookLines("install", "claude-code", { env, boards: ["acp-board"], cliPath: CLI });

			const runHook = (): string =>
				execFileSync("sh", [script], {
					encoding: "utf8",
					env: { ...process.env, ...env, PI_CODING_AGENT_DIR: agentDir },
				});

			// The first check baselines at the journal's end: history is not news.
			assert.equal(runHook(), "");

			appendFileSync(journal, entry("acpnew2"));
			const output = runHook();
			const answer = JSON.parse(output) as { decision: string; reason: string };
			assert.equal(answer.decision, "block");
			assert.ok(answer.reason.startsWith(WAKE_PREFIX), answer.reason);
			assert.match(answer.reason, /acp-board: changed by harper/);
			assert.match(answer.reason, /read the current state before acting on it/);

			assert.equal(runHook(), "", "the same wake is not delivered twice");
		},
	);
});

describe("herald hook through the CLI", () => {
	it("installs from a command line and prints what it wrote", async () => {
		const { env, settings } = homes();
		const lines: string[] = [];
		const code = await run(["hook", "install", "claude-code", "--board", "acp-board"], {
			env,
			cwd: CWD,
			log: (line) => lines.push(line),
		});
		assert.equal(code, 0, lines.join("\n"));
		assert.ok(existsSync(settings), "the settings file is created when Claude Code has none yet");
		assert.equal(readJson(settings).hooks.Stop.length, 1);
	});

	it("answers exit 1 and a clear message when the install would watch nothing", async () => {
		const { env } = homes();
		const lines: string[] = [];
		const code = await run(["hook", "install", "claude-code"], { env, cwd: CWD, log: (line) => lines.push(line) });
		assert.equal(code, 1);
		assert.match(lines[0]!, /needs --board <slug>/);
	});
});
