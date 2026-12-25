// Pi extension: a per-session scratchpad, and scratch_bash to run commands sandboxed inside it.
import { dirname } from "node:path";
import {
	createBashToolDefinition,
	type ExtensionAPI,
	type ExtensionContext,
	isToolCallEventType,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	DEFAULT_BASE,
	directorySize,
	isScratchDirTrusted,
	leavesThroughSymlink,
	listUnusedScratchDirs,
	openScratchDir,
	ROOT_NAME,
	removeScratchDir,
	scratchDirPath,
} from "./scratch-dir.ts";
import { resolveProjectDir } from "./project-dir.ts";
import { isSandboxAvailable, prepareSandbox, sandboxEnv, sandboxedCommand } from "./sandbox.ts";

const DEFAULT_CLEAN_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

const scratchBashSchema = Type.Object({
	command: Type.String({ description: "Shell command to execute in the scratchpad" }),
	timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (optional, no default timeout)" })),
	network: Type.Optional(
		Type.Boolean({
			description:
				"Set to true only if the command needs the network (a download or upload). The user approves each such command separately.",
		}),
	),
});

export default function scratchpadExtension(pi: ExtensionAPI, base = DEFAULT_BASE) {
	const sandboxed = isSandboxAvailable();
	/** undefined asks for each command; true or false applies to every command in this session. */
	let networkAllowed: boolean | undefined;
	/** Confirmation dialogs appear one at a time. */
	let approvalQueue: Promise<void> = Promise.resolve();

	const scratchDirOf = (ctx: ExtensionContext) => scratchDirPath(ctx.sessionManager.getSessionId(), base);
	const openScratchDirOf = (ctx: ExtensionContext) => openScratchDir(ctx.sessionManager.getSessionId(), base);

	const showStatus = (ctx: ExtensionContext) => {
		ctx.ui.setStatus("scratchpad", `scratch: ${describeSandbox(sandboxed, networkAllowed)}`);
	};

	const approveNetwork = (command: string, ctx: ExtensionContext): Promise<boolean> => {
		if (networkAllowed !== undefined) return Promise.resolve(networkAllowed);
		if (!ctx.hasUI) return Promise.resolve(false);
		const answer = approvalQueue.then(() =>
			ctx.ui.confirm(
				"Allow network access for this command?",
				`Only this command is allowed. Every scratch_bash command that needs the network asks again. Change it with /scratchpad network on|off. Requested by:\n\n${command}`,
			),
		);
		approvalQueue = answer.then(
			() => undefined,
			() => undefined,
		);
		return answer;
	};

	pi.on("session_start", (_event, ctx) => {
		openScratchDirOf(ctx);
		showStatus(ctx);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		ctx.ui.setStatus("scratchpad", undefined);
	});

	pi.on("before_agent_start", (event, ctx) => {
		const dir = scratchDirOf(ctx);
		if (!isScratchDirTrusted(dir)) return;
		const text = promptSection(dir, sandboxed);
		event.systemPromptOptions.sections.scratchpad = text;
		// A forced prompt replaces all sections, so it needs its own copy.
		if (event.systemPromptOptions.forceSystemPrompt !== undefined) {
			event.systemPromptOptions.forceSystemPrompt += `\n\n<scratchpad>\n${text}\n</scratchpad>`;
		}
	});

	pi.on("tool_call", async (event, ctx) => {
		if (
			isToolCallEventType("read", event) ||
			isToolCallEventType("write", event) ||
			isToolCallEventType("edit", event)
		) {
			if (event.input.path.includes(ROOT_NAME) && !isScratchDirTrusted(scratchDirOf(ctx))) {
				return { block: true, reason: "The scratchpad directory belongs to someone else. Do not use it." };
			}
			if (leavesThroughSymlink(scratchDirOf(ctx), ctx.cwd, event.input.path)) {
				return { block: true, reason: `${event.input.path} is a symlink that leads out of the scratchpad.` };
			}
			return;
		}
		if (sandboxed && isToolCallEventType("bash", event) && event.input.command.includes(ROOT_NAME)) {
			const allowed =
				ctx.hasUI &&
				(await ctx.ui.confirm(
					"Run outside the sandbox?",
					`This command uses the scratchpad:\n\n${event.input.command}`,
				));
			if (!allowed) {
				return { block: true, reason: "Commands that use the scratchpad must run with scratch_bash, not bash." };
			}
		}
	});

	if (sandboxed) registerScratchBash(pi, openScratchDirOf, approveNetwork);

	pi.registerCommand("scratchpad", {
		description: "Show the scratchpad; network on|off|ask; clean [days] deletes unused ones",
		handler: async (args, ctx) => {
			const [action, value] = args.trim().split(/\s+/);
			if (action === "clean") {
				await cleanScratchpads(scratchDirOf(ctx), value, ctx);
			} else if (sandboxed && action === "network" && (value === "on" || value === "off" || value === "ask")) {
				networkAllowed = value === "ask" ? undefined : value === "on";
				showStatus(ctx);
			} else if (action === "") {
				const dir = openScratchDirOf(ctx);
				const size = formatSize(await directorySize(dir));
				ctx.ui.notify(`${dir}\nSize: ${size}\nSandbox: ${describeSandbox(sandboxed, networkAllowed)}`, "info");
			} else {
				ctx.ui.notify("Usage: /scratchpad, /scratchpad network on|off|ask, or /scratchpad clean [days]", "warning");
			}
		},
	});
}

function registerScratchBash(
	pi: ExtensionAPI,
	openScratchDirOf: (ctx: ExtensionContext) => string,
	approveNetwork: (command: string, ctx: ExtensionContext) => Promise<boolean>,
): void {
	const builtin = createBashToolDefinition(process.cwd());
	pi.registerTool({
		...builtin,
		name: "scratch_bash",
		label: "scratch_bash",
		description:
			"Execute a bash command in the session's scratchpad, inside a sandbox. It can write only to the scratchpad, " +
			"can read the project but not the rest of the home directory, and has no network unless `network` is true and the user approves this command. " +
			"Long output is truncated and saved in full to a file that only the read tool can open, not scratch_bash.",
		promptSnippet: "Execute bash commands sandboxed in the scratchpad",
		promptGuidelines: [
			"Use scratch_bash, not bash, for throwaway scripts, experiments, and code cloned or installed only to inspect or test it.",
		],
		parameters: scratchBashSchema,
		renderCall: (args, theme, context) => {
			const label = args?.network ? "[scratch, network]" : "[scratch]";
			const command = typeof args?.command === "string" ? `${label} ${args.command}` : args?.command;
			return builtin.renderCall!({ ...args, command }, theme, context);
		},
		async execute(toolCallId, { command, timeout, network = false }, signal, onUpdate, ctx) {
			if (network && !(await approveNetwork(command, ctx))) {
				throw new Error(
					"The user has not allowed network access. Continue without it, or tell them what needs it; they can retry with approval, or allow it for the session with /scratchpad network on.",
				);
			}
			const scratchDir = openScratchDirOf(ctx);
			prepareSandbox();
			const tool = createBashToolDefinition(ctx.cwd, {
				exposeSessionEnvironment: false,
				spawnHook: ({ command, cwd, env }) => ({
					command: sandboxedCommand({ command, scratchDir, projectDir: resolveProjectDir(cwd), network }),
					cwd: scratchDir,
					env: sandboxEnv(env, scratchDir),
				}),
			});
			return tool.execute(toolCallId, { command, timeout }, signal, onUpdate, ctx);
		},
	});
}

async function cleanScratchpads(current: string, daysArg: string | undefined, ctx: ExtensionContext): Promise<void> {
	const days = daysArg === undefined ? DEFAULT_CLEAN_DAYS : Number(daysArg);
	if (!Number.isFinite(days) || days < 0) {
		ctx.ui.notify("Days must be a number, 0 or more.", "warning");
		return;
	}
	if (!isScratchDirTrusted(current)) {
		ctx.ui.notify(`${dirname(current)} belongs to someone else. Nothing was deleted.`, "error");
		return;
	}
	const unused = await listUnusedScratchDirs(current, new Date(Date.now() - days * DAY_MS));
	if (unused.length === 0) {
		ctx.ui.notify(`No other scratchpad has been unused for ${days} days.`, "info");
		return;
	}
	const sizes = await Promise.all(unused.map(directorySize));
	const total = formatSize(sizes.reduce((sum, size) => sum + size, 0));
	const confirmed = await ctx.ui.confirm(
		`Delete ${unused.length} scratchpads (${total})?`,
		`They are in ${dirname(current)}, belong to other sessions and were last used more than ${days} days ago. This cannot be undone.`,
	);
	if (!confirmed) return;

	const results = await Promise.allSettled(unused.map(removeScratchDir));
	const failed = unused.filter((_, index) => results[index]?.status === "rejected");
	if (failed.length > 0) {
		ctx.ui.notify(`Could not delete:\n${failed.join("\n")}`, "error");
	} else {
		ctx.ui.notify(`Deleted ${unused.length} scratchpads (${total}).`, "info");
	}
}

function promptSection(dir: string, sandboxed: boolean): string {
	const lines = [
		`Scratchpad directory of this session: ${dir}`,
		"Use it for everything temporary that does not belong in the project: throwaway scripts, a library cloned only to read, intermediate results. Do not put these in the project tree or elsewhere in the temporary folder.",
		"Name files in it by their complete absolute path. It can be cleared at any time, so put anything the user wants to keep elsewhere.",
	];
	if (sandboxed) {
		lines.push(
			"Run commands there with scratch_bash. It starts in the scratchpad ($PI_SCRATCHPAD_DIR), can read the project, and can write only to the scratchpad. Set network to true for commands that download, such as git clone or npm install.",
			"To copy a result into the project, use the write tool.",
		);
	}
	return lines.join("\n");
}

function describeSandbox(sandboxed: boolean, networkAllowed: boolean | undefined): string {
	if (!sandboxed) return "no sandbox on this system";
	if (networkAllowed === true) return "sandboxed, network allowed";
	if (networkAllowed === false) return "sandboxed, network off";
	return "sandboxed, network asks per command";
}

function formatSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
	if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
	return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}
