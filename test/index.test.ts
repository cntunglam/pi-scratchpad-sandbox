// The extension's hooks, tool and command, driven through a fake Pi API.
import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import scratchpadExtension from "../src/index.ts";
import { openScratchDir, scratchDirPath } from "../src/scratch-dir.ts";
import { isSandboxAvailable } from "../src/sandbox.ts";

const skip = !isSandboxAvailable();
let base: string;
let project: string;

const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
beforeEach(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "ext-")));
	project = join(base, "project");
	mkdirSync(project);
	process.env.PI_CODING_AGENT_DIR = join(base, "agent");
});
afterEach(() => {
	process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(base, { recursive: true, force: true });
});

function writeConfig(config: unknown) {
	const dir = process.env.PI_CODING_AGENT_DIR!;
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "scratchpad.json"), JSON.stringify(config));
}

/** Loads the extension. `answer` replies to dialogs; undefined means there is no UI. */
function load(answer?: boolean, options: { selectIndex?: number; flags?: Record<string, boolean> } = {}) {
	const handlers: Record<string, (event: any, ctx: any) => any> = {};
	const tools: Record<string, any> = {};
	const commands: Record<string, any> = {};
	const flags: Record<string, unknown> = {};
	const dialogs: string[] = [];
	const notices: string[] = [];
	scratchpadExtension(
		{
			on: (name: string, handler: any) => (handlers[name] = handler),
			registerTool: (tool: any) => (tools[tool.name] = tool),
			registerCommand: (name: string, command: any) => (commands[name] = command),
			registerFlag: (name: string, opts: any) => (flags[name] = options.flags?.[name] ?? opts.default),
			getFlag: (name: string) => flags[name],
		} as any,
		base,
	);
	const ctx = {
		cwd: project,
		hasUI: answer !== undefined,
		isProjectTrusted: () => true,
		sessionManager: { getSessionId: () => "session" },
		ui: {
			setStatus() {},
			notify: (message: string) => notices.push(message),
			confirm: async (title: string) => {
				dialogs.push(title);
				return answer ?? false;
			},
			select: async (title: string, choices: string[]) => {
				dialogs.push(title);
				if (answer === undefined) return undefined;
				if (options.selectIndex !== undefined) return choices[options.selectIndex];
				return answer ? (choices[1] ?? choices[0]) : choices[0];
			},
			input: async () => undefined,
		},
	};
	return {
		dialogs,
		notices,
		dir: scratchDirPath("session", base),
		emit: (name: string, event: object = {}) => handlers[name]!(event, ctx),
		scratchBash: async (args: object): Promise<string> =>
			(await tools.scratch_bash.execute("id", args, undefined, undefined, ctx)).content[0].text,
		scratchStatus: async () =>
			JSON.parse((await tools.scratch_status.execute("id", {}, undefined, undefined, ctx)).content[0].text),
		tools,
		command: (args: string) => commands.scratchpad.handler(args, ctx),
		completions: (prefix: string) => commands.scratchpad.getArgumentCompletions(prefix),
	};
}

test("scratch_bash runs in the scratchpad and cannot write to the project", { skip }, async () => {
	const pi = load();
	assert.equal((await pi.scratchBash({ command: "pwd" })).trim(), pi.dir);
	assert.match(
		await pi.scratchBash({ command: `echo x > ${project}/file` }),
		/Operation not permitted|Read-only file system/,
	);
	assert.equal(existsSync(join(project, "file")), false);
});

describe("network approval", { skip }, () => {
	const command = "true";
	test("asks for every command that needs the network", async () => {
		const pi = load(true);
		await Promise.all([pi.scratchBash({ command, network: true }), pi.scratchBash({ command, network: true })]);
		await pi.scratchBash({ command, network: true });
		assert.equal(pi.dialogs.length, 3);
	});
	test("does not ask when the command does not need the network", async () => {
		const pi = load(false);
		await pi.scratchBash({ command });
		assert.equal(pi.dialogs.length, 0);
	});
	test("remembers a no only until the next command, and session overrides skip the dialog", async () => {
		const pi = load(false);
		await assert.rejects(pi.scratchBash({ command, network: true }), /not allowed network/);
		await assert.rejects(pi.scratchBash({ command, network: true }), /not allowed network/);
		assert.equal(pi.dialogs.length, 2);
		await pi.command("network on");
		await pi.scratchBash({ command, network: true });
		await pi.command("network off");
		await assert.rejects(pi.scratchBash({ command, network: true }), /not allowed network/);
		assert.equal(pi.dialogs.length, 2);
		await pi.command("network ask");
		await assert.rejects(pi.scratchBash({ command, network: true }), /not allowed network/);
		assert.equal(pi.dialogs.length, 3);
	});
	test("is refused without a UI", async () => {
		await assert.rejects(load().scratchBash({ command, network: true }), /not allowed network/);
	});
	test("allowed domains skip the dialog and denied domains are blocked", async () => {
		writeConfig({ network: { allowedDomains: ["example.com"], deniedDomains: ["blocked.example"] } });
		const pi = load(false);
		assert.equal(
			(await pi.scratchBash({ command: "echo https://example.com", network: true })).trim(),
			"https://example.com",
		);
		assert.equal(pi.dialogs.length, 0);
		await assert.rejects(pi.scratchBash({ command: "echo https://blocked.example", network: true }), /denied domain/);
		assert.equal(pi.dialogs.length, 0);
	});
	test("can grant hosts for the session or project", async () => {
		const sessionPi = load(true, { selectIndex: 2 });
		await sessionPi.scratchBash({ command: "echo https://a.example", network: true });
		assert.equal(sessionPi.dialogs.length, 1);
		await sessionPi.scratchBash({ command: "echo https://a.example", network: true });
		assert.equal(sessionPi.dialogs.length, 1);

		const projectPi = load(true, { selectIndex: 3 });
		await projectPi.scratchBash({ command: "echo https://b.example", network: true });
		const saved = JSON.parse(readFileSync(join(project, ".pi", "scratchpad.json"), "utf8"));
		assert.deepEqual(saved.network.allowedDomains, ["b.example"]);
	});
	test("follows configured network mode", async () => {
		writeConfig({ network: { mode: "off" } });
		await assert.rejects(load(false).scratchBash({ command, network: true }), /not allowed network/i);
		writeConfig({ network: { mode: "on" } });
		const pi = load(false);
		await pi.scratchBash({ command, network: true });
		assert.equal(pi.dialogs.length, 0);
	});
});

describe("settings and status", () => {
	test("reports status and supports completions", async () => {
		const pi = load();
		const status = await pi.scratchStatus();
		assert.equal(status.enabled, true);
		assert.equal(status.sandboxed, isSandboxAvailable());
		assert.deepEqual(status.limits, { cpuSeconds: 600, fileSizeBlocks: 2 * 1024 * 1024 });
		assert.equal(status.network.mode, "ask");
		assert.ok(pi.completions("net").some((item: { value: string }) => item.value === "network"));
		assert.ok(pi.completions("network o").some((item: { value: string }) => item.value === "network on"));
	});
	test("config disabling and session toggle", async () => {
		writeConfig({ enabled: false });
		const pi = load();
		const systemPromptOptions = { sections: {} as Record<string, string> };
		pi.emit("before_agent_start", { systemPromptOptions });
		assert.equal(systemPromptOptions.sections.scratchpad, undefined);
		await assert.rejects(pi.scratchBash({ command: "true" }), /disabled/);
		await pi.command("enable");
		await pi.scratchBash({ command: "true" });
		await pi.command("disable");
		await assert.rejects(pi.scratchBash({ command: "true" }), /disabled/);
	});
	test("--no-scratchpad disables the session", async () => {
		const pi = load(undefined, { flags: { "no-scratchpad": true } });
		await assert.rejects(pi.scratchBash({ command: "true" }), /disabled/);
	});
});

describe("tool_call", () => {
	test("bash commands are not blocked when they name the scratchpad", async () => {
		const pi = load();
		assert.equal(await pi.emit("tool_call", { toolName: "bash", input: { command: "ls" } }), undefined);
		assert.equal(await pi.emit("tool_call", { toolName: "bash", input: { command: `ls ${pi.dir}` } }), undefined);
		assert.equal(pi.dialogs.length, 0);
	});
	test("file tools refuse links out of the scratchpad", async () => {
		const pi = load();
		pi.emit("session_start");
		symlinkSync(project, join(pi.dir, "out"));
		for (const toolName of ["read", "write", "edit"]) {
			const call = (path: string) => pi.emit("tool_call", { toolName, input: { path } });
			assert.equal((await call(join(pi.dir, "out", "file")))?.block, true);
			assert.equal(await call(join(pi.dir, "file")), undefined);
			assert.equal(await call("file"), undefined);
		}
	});
	test("a scratchpad root planted by someone else is not used", async () => {
		const foreign = join(base, "foreign");
		mkdirSync(foreign);
		symlinkSync(foreign, join(base, `pi-scratch-${process.getuid!()}`));
		const pi = load();
		const systemPromptOptions = { sections: {} as Record<string, string> };
		pi.emit("before_agent_start", { systemPromptOptions });
		assert.equal(systemPromptOptions.sections.scratchpad, undefined);
		const write = (path: string) => pi.emit("tool_call", { toolName: "write", input: { path } });
		mkdirSync(join(foreign, "mine"));
		utimesSync(join(foreign, "mine"), 0, 0);
		const cleaner = load(true);
		await cleaner.command("clean");
		assert.deepEqual(cleaner.dialogs, []);
		assert.match(cleaner.notices[0]!, /belongs to someone else/);
		assert.ok(existsSync(join(foreign, "mine")));
		assert.equal((await write(join(pi.dir, "file")))?.block, true);
		assert.equal(await write("file"), undefined);
	});
	test("project files stay usable when the scratchpad is broken", async () => {
		const pi = load();
		writeFileSync(join(base, `pi-scratch-${process.getuid!()}`), "");
		assert.equal(await pi.emit("tool_call", { toolName: "write", input: { path: "file" } }), undefined);
	});
});

test("the prompt section also reaches a forced prompt", () => {
	const pi = load();
	const systemPromptOptions = { sections: {} as Record<string, string>, forceSystemPrompt: "forced" };
	pi.emit("before_agent_start", { systemPromptOptions });
	assert.ok(systemPromptOptions.sections.scratchpad?.includes(pi.dir));
	assert.ok(systemPromptOptions.forceSystemPrompt.startsWith("forced\n\n<scratchpad>"));
});

describe("/scratchpad clean", () => {
	const makeOld = () => {
		const old = openScratchDir("old", base);
		const longAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
		utimesSync(old, longAgo, longAgo);
		return old;
	};
	test("deletes old scratchpads once confirmed, never the current one", async () => {
		const old = makeOld();
		const refused = load(false);
		refused.emit("session_start");
		await refused.command("clean");
		assert.ok(existsSync(old));
		const pi = load(true);
		await pi.command("clean");
		assert.equal(existsSync(old), false);
		assert.ok(existsSync(pi.dir));
	});
	test("copes with an unreadable scratchpad and a missing root", async () => {
		const old = makeOld();
		chmodSync(old, 0o000);
		const pi = load(true);
		await pi.command("clean 0");
		assert.equal(existsSync(old), false);
		rmSync(join(base, `pi-scratch-${process.getuid!()}`), { recursive: true });
		await pi.command("clean");
		assert.equal(pi.dialogs.length, 1);
	});
	test("rejects an invalid number of days", async () => {
		const old = makeOld();
		const pi = load(true);
		for (const days of ["-1", "soon"]) await pi.command(`clean ${days}`);
		assert.equal(pi.dialogs.length, 0);
		assert.ok(existsSync(old));
	});
});
