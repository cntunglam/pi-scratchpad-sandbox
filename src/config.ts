// Scratchpad configuration: safe defaults plus global and trusted project scratchpad.json files.
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CPU_SECONDS, DEFAULT_FILE_SIZE_BLOCKS } from "./limits.ts";
import { isInside } from "./scratch-dir.ts";

export type NetworkMode = "ask" | "on" | "off";

export interface ScratchpadConfig {
	enabled: boolean;
	network: { mode: NetworkMode; allowedDomains: string[]; deniedDomains: string[] };
	filesystem: { allowRead: string[]; secrets: string[] };
	env: { allow: string[] };
	limits: { cpuSeconds: number; fileSizeBlocks: number };
}

export const DEFAULT_SECRET_PATTERNS = ["*.pem", "*.key", "*.p12", "*.pfx"];

export const DEFAULT_CONFIG: ScratchpadConfig = {
	enabled: true,
	network: { mode: "ask", allowedDomains: [], deniedDomains: [] },
	filesystem: { allowRead: [], secrets: [...DEFAULT_SECRET_PATTERNS] },
	env: { allow: [] },
	limits: { cpuSeconds: DEFAULT_CPU_SECONDS, fileSizeBlocks: DEFAULT_FILE_SIZE_BLOCKS },
};

interface ConfigLayer {
	enabled?: boolean;
	network?: { mode?: NetworkMode; allowedDomains?: string[]; deniedDomains?: string[] };
	filesystem?: { allowRead?: string[]; secrets?: string[] };
	env?: { allow?: string[] };
	limits?: { cpuSeconds?: number; fileSizeBlocks?: number };
}

function record(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function strings(value: unknown): string[] | undefined {
	return Array.isArray(value) && value.every((item) => typeof item === "string") ? (value as string[]) : undefined;
}

function positive(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function readJson(path: string): unknown {
	try {
		return JSON.parse(readFileSync(path, "utf-8"));
	} catch {
		return undefined;
	}
}

export function parseConfigLayer(value: unknown): ConfigLayer {
	const root = record(value);
	if (!root) return {};
	const layer: ConfigLayer = {};
	if (typeof root.enabled === "boolean") layer.enabled = root.enabled;
	const network = record(root.network);
	if (network) {
		layer.network = {};
		if (network.mode === "ask" || network.mode === "on" || network.mode === "off") {
			layer.network.mode = network.mode;
		}
		const allowed = strings(network.allowedDomains);
		const denied = strings(network.deniedDomains);
		if (allowed) layer.network.allowedDomains = allowed;
		if (denied) layer.network.deniedDomains = denied;
	}
	const filesystem = record(root.filesystem);
	if (filesystem) {
		layer.filesystem = {};
		const allowRead = strings(filesystem.allowRead);
		const secrets = strings(filesystem.secrets);
		if (allowRead) layer.filesystem.allowRead = allowRead;
		if (secrets) layer.filesystem.secrets = secrets;
	}
	const env = record(root.env);
	if (env) {
		const allow = strings(env.allow);
		if (allow) layer.env = { allow };
	}
	const limits = record(root.limits);
	if (limits) {
		layer.limits = {};
		const cpuSeconds = positive(limits.cpuSeconds);
		const fileSizeBlocks = positive(limits.fileSizeBlocks);
		if (cpuSeconds !== undefined) layer.limits.cpuSeconds = cpuSeconds;
		if (fileSizeBlocks !== undefined) layer.limits.fileSizeBlocks = fileSizeBlocks;
	}
	return layer;
}

function unique(values: string[]): string[] {
	return [...new Set(values)];
}

function mergeLayers(layers: ConfigLayer[]): ScratchpadConfig {
	const config: ScratchpadConfig = {
		enabled: DEFAULT_CONFIG.enabled,
		network: { ...DEFAULT_CONFIG.network },
		filesystem: { ...DEFAULT_CONFIG.filesystem },
		env: { allow: [...DEFAULT_CONFIG.env.allow] },
		limits: { ...DEFAULT_CONFIG.limits },
	};
	const allowedDomains: string[] = [];
	const deniedDomains: string[] = [];
	const allowRead: string[] = [];
	const secrets: string[] = [...DEFAULT_CONFIG.filesystem.secrets];
	const envAllow: string[] = [];
	for (const layer of layers) {
		if (layer.enabled !== undefined) config.enabled = layer.enabled;
		if (layer.network) {
			if (layer.network.mode) config.network.mode = layer.network.mode;
			if (layer.network.allowedDomains) allowedDomains.push(...layer.network.allowedDomains);
			if (layer.network.deniedDomains) deniedDomains.push(...layer.network.deniedDomains);
		}
		if (layer.filesystem) {
			if (layer.filesystem.allowRead) allowRead.push(...layer.filesystem.allowRead);
			if (layer.filesystem.secrets) secrets.push(...layer.filesystem.secrets);
		}
		if (layer.env?.allow) envAllow.push(...layer.env.allow);
		if (layer.limits?.cpuSeconds !== undefined) config.limits.cpuSeconds = layer.limits.cpuSeconds;
		if (layer.limits?.fileSizeBlocks !== undefined) config.limits.fileSizeBlocks = layer.limits.fileSizeBlocks;
	}
	config.network.allowedDomains = unique(allowedDomains);
	config.network.deniedDomains = unique(deniedDomains);
	config.filesystem.allowRead = unique(allowRead);
	config.filesystem.secrets = unique(secrets);
	config.env.allow = unique(envAllow).filter((name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name));
	return config;
}

export function globalConfigPath(agentDir = getAgentDir()): string {
	return join(agentDir, "scratchpad.json");
}

export function projectConfigPath(cwd: string): string {
	return join(cwd, ".pi", "scratchpad.json");
}

export function loadConfig(cwd: string, projectTrusted: boolean, agentDir = getAgentDir()): ScratchpadConfig {
	const layers = [parseConfigLayer(readJson(globalConfigPath(agentDir)))];
	if (projectTrusted) layers.push(parseConfigLayer(readJson(projectConfigPath(cwd))));
	return mergeLayers(layers);
}

export function loadGlobalConfig(agentDir = getAgentDir()): ScratchpadConfig {
	return mergeLayers([parseConfigLayer(readJson(globalConfigPath(agentDir)))]);
}

export function saveGlobalConfig(config: ScratchpadConfig, agentDir = getAgentDir()): void {
	const path = globalConfigPath(agentDir);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
}

/** Adds a domain to the trusted project's `.pi/scratchpad.json`. */
export function addProjectAllowedDomain(cwd: string, domain: string, projectTrusted: boolean): boolean {
	if (!projectTrusted) return false;
	const path = projectConfigPath(cwd);
	const raw = record(readJson(path)) ?? {};
	const network = { ...(record(raw.network) ?? {}) };
	network.allowedDomains = unique([...(strings(network.allowedDomains) ?? []), domain]);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify({ ...raw, network }, null, 2)}\n`);
	return true;
}

/** Resolves configured extra readable roots; rejects home and anything containing home. */
export function resolveExtraReadPaths(config: ScratchpadConfig, cwd: string, home = realpathSync(homedir())): string[] {
	const roots: string[] = [];
	for (const entry of config.filesystem.allowRead) {
		const expanded = entry.replace(/^~(?=$|\/)/, homedir());
		const path = resolve(cwd, expanded);
		if (!existsSync(path)) continue;
		const real = realpathSync(path);
		if (isInside(real, home)) continue;
		roots.push(real);
	}
	return unique(roots);
}
