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
	addProjectAllowedDomain,
	globalConfigPath,
	loadConfig,
	loadGlobalConfig,
	projectConfigPath,
	resolveExtraReadPaths,
	saveGlobalConfig,
	type NetworkMode,
	type ScratchpadConfig,
} from "./config.ts";
import { extractHosts, matchesAny } from "./network.ts";
import { resolveProjectDir } from "./project-dir.ts";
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

interface NetworkApproval {
	allowed: boolean;
	reason?: string;
}

export default function scratchpadExtension(pi: ExtensionAPI, base = DEFAULT_BASE) {
	const sandboxed = isSandboxAvailable();
	pi.registerFlag("no-scratchpad", {
		description: "Disable the scratchpad extension for this session",
		type: "boolean",
		default: false,
	});

	/** Session overrides; undefined follows the config file. */
	let sessionNetworkMode: NetworkMode | undefined;
	let sessionEnabled: boolean | undefined;
	const sessionDomains = new Set<string>();
	/** Confirmation dialogs appear one at a time. */
	let approvalQueue: Promise<void> = Promise.resolve();

	const scratchDirOf = (ctx: ExtensionContext) => scratchDirPath(ctx.sessionManager.getSessionId(), base);
	const openScratchDirOf = (ctx: ExtensionContext) => openScratchDir(ctx.sessionManager.getSessionId(), base);
	const trusted = (ctx: ExtensionContext) =>
		typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : false;
	const configOf = (ctx: ExtensionContext) => loadConfig(ctx.cwd, trusted(ctx));
	const enabledNow = (ctx: ExtensionContext): boolean => {
		if (pi.getFlag("no-scratchpad") === true) return false;
		if (sessionEnabled !== undefined) return sessionEnabled;
		return configOf(ctx).enabled;
	};
	const networkModeOf = (ctx: ExtensionContext): NetworkMode => sessionNetworkMode ?? configOf(ctx).network.mode;

	const showStatus = (ctx: ExtensionContext) => {
		ctx.ui.setStatus("scratchpad", `scratch: ${describeSandbox(sandboxed, enabledNow(ctx), networkModeOf(ctx))}`);
	};

	const serializeApproval = <T>(task: () => Promise<T>): Promise<T> => {
		const answer = approvalQueue.then(task);
		approvalQueue = answer.then(
			() => undefined,
			() => undefined,
		);
		return answer;
	};

	const approveNetwork = (command: string, ctx: ExtensionContext): Promise<NetworkApproval> => {
		const config = configOf(ctx);
		const mode = networkModeOf(ctx);
		if (mode === "off") {
			return Promise.resolve({
				allowed: false,
				reason:
					"The user has not allowed network access: network is off for this session. Use /scratchpad network on to allow it.",
			});
		}
		const hosts = extractHosts(command);
		const denied = hosts.filter((host) => matchesAny(host, config.network.deniedDomains));
		if (denied.length > 0) {
			return Promise.resolve({
				allowed: false,
				reason: `Network access to denied domain(s) is blocked: ${denied.join(", ")}.`,
			});
		}
		if (mode === "on") return Promise.resolve({ allowed: true });
		const allowedPatterns = [...config.network.allowedDomains, ...sessionDomains];
		if (hosts.length > 0 && hosts.every((host) => matchesAny(host, allowedPatterns))) {
			return Promise.resolve({ allowed: true });
		}
		if (!ctx.hasUI) {
			return Promise.resolve({
				allowed: false,
				reason:
					"The user has not allowed network access. Continue without it, or tell them what needs it; they can allow it with /scratchpad network on.",
			});
		}

		const projectTrusted = trusted(ctx);
		const choices =
			hosts.length > 0
				? [
						"Abort (keep blocked)",
						"Allow this command only",
						"Allow these hosts for this session",
						...(projectTrusted ? ["Allow these hosts for this project"] : []),
					]
				: ["Abort (keep blocked)", "Allow this command only", "Allow all network for this session"];
		const details = [
			hosts.length > 0 ? `Hosts: ${hosts.join(", ")}` : "No literal http(s) hosts found in the command.",
			`Allowed domains: ${config.network.allowedDomains.join(", ") || "(none)"}`,
			`Denied domains: ${config.network.deniedDomains.join(", ") || "(none)"}`,
			`Command:\n${command}`,
		].join("\n");
		return serializeApproval(() => ctx.ui.select(`Allow network for this command?\n${details}`, choices)).then(
			(choice) => {
				if (!choice || choice.startsWith("Abort")) {
					return {
						allowed: false,
						reason:
							"The user has not allowed network access. Continue without it, or tell them what needs it; they can retry with approval, or allow it for the session with /scratchpad network on.",
					};
				}
				if (choice === "Allow this command only") return { allowed: true };
				if (choice === "Allow these hosts for this session") {
					for (const host of hosts) sessionDomains.add(host);
					return { allowed: true };
				}
				if (choice === "Allow these hosts for this project") {
					let added = false;
					for (const host of hosts) {
						added = addProjectAllowedDomain(ctx.cwd, host, projectTrusted) || added;
					}
					if (!added) ctx.ui.notify("Could not write .pi/scratchpad.json.", "warning");
					return { allowed: true };
				}
				if (choice === "Allow all network for this session") {
					sessionNetworkMode = "on";
					showStatus(ctx);
					return { allowed: true };
				}
				return { allowed: false, reason: "Network access was not allowed." };
			},
		);
	};

	const statusText = async (ctx: ExtensionContext): Promise<string> => {
		const config = configOf(ctx);
		const enabled = enabledNow(ctx);
		const mode = networkModeOf(ctx);
		const dir = scratchDirOf(ctx);
		const size = isScratchDirTrusted(dir) ? formatSize(await directorySize(dir)) : "unavailable";
		const backend =
			process.platform === "darwin" ? "seatbelt" : process.platform === "linux" ? "bubblewrap" : "unavailable";
		const extraRead = resolveExtraReadPaths(config, ctx.cwd);
		return [
			`Scratchpad: ${dir}`,
			`Size: ${size}`,
			`Enabled: ${enabled}`,
			`Sandbox: ${sandboxed ? backend : "unavailable"} (network: ${mode})`,
			`Allowed domains: ${config.network.allowedDomains.join(", ") || "(none)"}`,
			`Denied domains: ${config.network.deniedDomains.join(", ") || "(none)"}`,
			...(sessionDomains.size > 0 ? [`Session domains: ${[...sessionDomains].join(", ")}`] : []),
			`Extra readable paths: ${extraRead.join(", ") || "(none)"}`,
			`Limits: CPU ${config.limits.cpuSeconds}s, file ${config.limits.fileSizeBlocks} blocks`,
			`Secrets: ${config.filesystem.secrets.join(", ")}`,
			`Config: ${globalConfigPath()}${trusted(ctx) ? `, ${projectConfigPath(ctx.cwd)} (project)` : ""}`,
		].join("\n");
	};

	const showStatusInfo = async (ctx: ExtensionContext) => {
		ctx.ui.notify(await statusText(ctx), "info");
	};

	const editList = async (ctx: ExtensionContext, title: string, current: string[]): Promise<string[] | undefined> => {
		const input = await ctx.ui.input(`${title} (comma-separated)`, current.join(", "));
		if (input === undefined) return undefined;
		return input
			.split(",")
			.map((value) => value.trim())
			.filter(Boolean);
	};

	const editNumber = async (ctx: ExtensionContext, title: string, current: number): Promise<number | undefined> => {
		const input = await ctx.ui.input(title, String(current));
		if (input === undefined) return undefined;
		const value = Number(input.trim());
		if (!Number.isFinite(value) || value <= 0) {
			ctx.ui.notify(`${title} must be a positive number.`, "warning");
			return undefined;
		}
		return value;
	};

	const editNetworkMode = async (ctx: ExtensionContext): Promise<NetworkMode | undefined> => {
		const choice = await ctx.ui.select("Default network mode", ["ask", "on", "off"]);
		return choice === "ask" || choice === "on" || choice === "off" ? choice : undefined;
	};

	const openSettings = async (ctx: ExtensionContext): Promise<void> => {
		if (!ctx.hasUI) {
			await showStatusInfo(ctx);
			return;
		}
		for (;;) {
			const config = loadGlobalConfig();
			const choice = await ctx.ui.select("Scratchpad settings (global)", [
				`Enabled: ${config.enabled}`,
				`Default network mode: ${config.network.mode}`,
				`Allowed domains (${config.network.allowedDomains.length})`,
				`Denied domains (${config.network.deniedDomains.length})`,
				`Extra readable paths (${config.filesystem.allowRead.length})`,
				`Extra env names (${config.env.allow.length})`,
				`Secret patterns (${config.filesystem.secrets.length})`,
				`CPU limit: ${config.limits.cpuSeconds}s`,
				`File size limit: ${config.limits.fileSizeBlocks} blocks`,
				"Clean old scratchpads",
				"Done",
			]);
			if (!choice || choice === "Done") return;
			if (choice.startsWith("Enabled:")) {
				config.enabled = !config.enabled;
				saveGlobalConfig(config);
				showStatus(ctx);
			} else if (choice.startsWith("Default network mode:")) {
				const mode = await editNetworkMode(ctx);
				if (mode) {
					config.network.mode = mode;
					saveGlobalConfig(config);
					showStatus(ctx);
				}
			} else if (choice.startsWith("Allowed domains")) {
				const list = await editList(ctx, "Allowed domains", config.network.allowedDomains);
				if (list) {
					config.network.allowedDomains = list;
					saveGlobalConfig(config);
				}
			} else if (choice.startsWith("Denied domains")) {
				const list = await editList(ctx, "Denied domains", config.network.deniedDomains);
				if (list) {
					config.network.deniedDomains = list;
					saveGlobalConfig(config);
				}
			} else if (choice.startsWith("Extra readable paths")) {
				const list = await editList(ctx, "Extra readable paths", config.filesystem.allowRead);
				if (list) {
					config.filesystem.allowRead = list;
					saveGlobalConfig(config);
				}
			} else if (choice.startsWith("Extra env names")) {
				const list = await editList(ctx, "Extra env names", config.env.allow);
				if (list) {
					config.env.allow = list;
					saveGlobalConfig(config);
				}
			} else if (choice.startsWith("Secret patterns")) {
				const list = await editList(ctx, "Secret patterns", config.filesystem.secrets);
				if (list) {
					config.filesystem.secrets = list;
					saveGlobalConfig(config);
				}
			} else if (choice.startsWith("CPU limit")) {
				const value = await editNumber(ctx, "CPU limit (seconds)", config.limits.cpuSeconds);
				if (value !== undefined) {
					config.limits.cpuSeconds = value;
					saveGlobalConfig(config);
				}
			} else if (choice.startsWith("File size limit")) {
				const value = await editNumber(ctx, "File size limit (blocks of 1024 bytes)", config.limits.fileSizeBlocks);
				if (value !== undefined) {
					config.limits.fileSizeBlocks = value;
					saveGlobalConfig(config);
				}
			} else if (choice === "Clean old scratchpads") {
				await cleanScratchpads(scratchDirOf(ctx), undefined, ctx);
			}
			ctx.ui.notify(`Saved ${globalConfigPath()}`, "info");
		}
	};

	pi.on("session_start", (_event, ctx) => {
		if (enabledNow(ctx)) openScratchDirOf(ctx);
		showStatus(ctx);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		ctx.ui.setStatus("scratchpad", undefined);
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (!enabledNow(ctx)) return;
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
		if (event.toolName === "scratch_bash" && !enabledNow(ctx)) {
			return { block: true, reason: "The scratchpad is disabled. Use /scratchpad enable to turn it on." };
		}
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
		}
	});

	if (sandboxed) {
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
				"Use scratch_bash for git clones and downloads; do not use fetch_content to inspect GitHub repositories.",
			],
			parameters: scratchBashSchema,
			renderCall: (args, theme, context) => {
				const label = args?.network ? "[scratch, network]" : "[scratch]";
				const command = typeof args?.command === "string" ? `${label} ${args.command}` : args?.command;
				return builtin.renderCall!({ ...args, command }, theme, context);
			},
			async execute(toolCallId, { command, timeout, network = false }, signal, onUpdate, ctx) {
				if (!enabledNow(ctx)) {
					throw new Error("The scratchpad is disabled. Use /scratchpad enable to turn it on.");
				}
				const config = configOf(ctx);
				if (network) {
					const approval = await approveNetwork(command, ctx);
					if (!approval.allowed) throw new Error(approval.reason ?? "Network access was not allowed.");
				}
				const scratchDir = openScratchDirOf(ctx);
				prepareSandbox();
				const options = {
					allowRead: resolveExtraReadPaths(config, ctx.cwd),
					extraEnv: config.env.allow,
					secretPatterns: config.filesystem.secrets,
					cpuSeconds: config.limits.cpuSeconds,
					fileSizeBlocks: config.limits.fileSizeBlocks,
				};
				const tool = createBashToolDefinition(ctx.cwd, {
					exposeSessionEnvironment: false,
					spawnHook: ({ command, cwd, env }) => ({
						command: sandboxedCommand({
							command,
							scratchDir,
							projectDir: resolveProjectDir(cwd),
							network,
							options,
						}),
						cwd: scratchDir,
						env: sandboxEnv(env, scratchDir, config.env.allow),
					}),
				});
				return tool.execute(toolCallId, { command, timeout }, signal, onUpdate, ctx);
			},
		});
	}

	pi.registerTool({
		name: "scratch_status",
		label: "scratch_status",
		description: "Report current scratchpad settings, sandbox backend, limits, readable paths, and network rules.",
		promptSnippet: "Inspect scratchpad settings and sandbox limits",
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const config: ScratchpadConfig = configOf(ctx);
			const payload = {
				enabled: enabledNow(ctx),
				sandboxed,
				backend: process.platform === "darwin" ? "seatbelt" : process.platform === "linux" ? "bubblewrap" : "none",
				scratchpad: scratchDirOf(ctx),
				config: {
					global: globalConfigPath(),
					project: projectConfigPath(ctx.cwd),
					projectTrusted: trusted(ctx),
				},
				limits: config.limits,
				secrets: config.filesystem.secrets,
				env: config.env.allow,
				extraRead: resolveExtraReadPaths(config, ctx.cwd),
				network: {
					mode: networkModeOf(ctx),
					allowedDomains: config.network.allowedDomains,
					deniedDomains: config.network.deniedDomains,
					sessionDomains: [...sessionDomains],
				},
			};
			return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], details: undefined };
		},
	});

	pi.registerCommand("scratchpad", {
		description: "Scratchpad status/settings; network on|off|ask; enable|disable; clean [days]",
		getArgumentCompletions: (prefix: string) => {
			const tokens = prefix.trimStart().split(/\s+/);
			const subs = ["clean", "network", "enable", "disable", "settings", "status"];
			if (tokens.length <= 1) {
				return subs.filter((s) => s.startsWith(prefix.trim())).map((s) => ({ value: s, label: s }));
			}
			if (tokens[0] === "network" && tokens.length === 2) {
				return ["on", "off", "ask"]
					.filter((v) => v.startsWith(tokens[1] ?? ""))
					.map((v) => ({ value: `network ${v}`, label: v }));
			}
			return null;
		},
		handler: async (args, ctx) => {
			const [action, value] = args.trim().split(/\s+/);
			if (action === "clean") {
				await cleanScratchpads(scratchDirOf(ctx), value, ctx);
			} else if (sandboxed && action === "network" && (value === "on" || value === "off" || value === "ask")) {
				sessionNetworkMode = value;
				showStatus(ctx);
			} else if (action === "enable") {
				sessionEnabled = true;
				openScratchDirOf(ctx);
				showStatus(ctx);
			} else if (action === "disable") {
				sessionEnabled = false;
				showStatus(ctx);
			} else if (action === "settings" || (action === "" && ctx.hasUI)) {
				await openSettings(ctx);
			} else if (action === "status" || action === "") {
				await showStatusInfo(ctx);
			} else {
				ctx.ui.notify(
					"Usage: /scratchpad [status|settings|enable|disable], /scratchpad network on|off|ask, or /scratchpad clean [days]",
					"warning",
				);
			}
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
			"Run commands there with scratch_bash. It starts in the scratchpad ($PI_SCRATCHPAD_DIR), can read the project, and can write only to the scratchpad. To inspect an external repository, run `git clone <url>` inside the scratchpad with scratch_bash (network: true); do not use fetch_content or similar web tools to clone repos. Set network to true only for commands that download or upload.",
			"To copy a result into the project, use the write tool. Call scratch_status to see current limits, readable paths, and network rules.",
		);
	}
	return lines.join("\n");
}

function describeSandbox(sandboxed: boolean, enabled: boolean, networkMode: NetworkMode): string {
	if (!sandboxed) return "no sandbox on this system";
	if (!enabled) return "disabled";
	if (networkMode === "on") return "sandboxed, network allowed";
	if (networkMode === "off") return "sandboxed, network off";
	return "sandboxed, network asks per command";
}

function formatSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
	if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
	return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}
