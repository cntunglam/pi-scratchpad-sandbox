// Picks the sandbox for this platform: Seatbelt on macOS, bubblewrap on Linux.
import * as linux from "./linux.ts";
import * as seatbelt from "./seatbelt.ts";

export interface SandboxOptions {
	allowRead?: string[];
	extraEnv?: string[];
	secretPatterns?: string[];
	cpuSeconds?: number;
	fileSizeBlocks?: number;
}

export interface SandboxRequest {
	command: string;
	/** Real path of the session's scratchpad. */
	scratchDir: string;
	/** Working directory of the Pi session: readable, never writable. */
	projectDir: string;
	network: boolean;
	options?: SandboxOptions;
}

export function isSandboxAvailable(): boolean {
	if (process.platform === "darwin") return seatbelt.isSandboxAvailable();
	if (process.platform === "linux") return linux.isSandboxAvailable();
	return false;
}

/** Prepares host state the sandbox needs, before a command runs. */
export function prepareSandbox(): void {
	if (process.platform === "darwin") seatbelt.preparePnpmLocks();
}

export function sandboxedCommand(request: SandboxRequest): string {
	if (process.platform === "darwin") return seatbelt.sandboxedCommand(request);
	if (process.platform === "linux") return linux.sandboxedCommand(request);
	throw new Error(`No sandbox for this platform: ${process.platform}`);
}

export function sandboxEnv(env: NodeJS.ProcessEnv, scratchDir: string, extraEnv: string[] = []): NodeJS.ProcessEnv {
	if (process.platform === "darwin") return seatbelt.sandboxEnv(env, scratchDir, extraEnv);
	if (process.platform === "linux") return linux.sandboxEnv(env, scratchDir, extraEnv);
	throw new Error(`No sandbox for this platform: ${process.platform}`);
}
