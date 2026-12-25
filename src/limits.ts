// Default CPU time and file size limits applied inside the sandboxed shell.
export const DEFAULT_CPU_SECONDS = 600;
/** Blocks of 1024 bytes (bash's ulimit -f unit). */
export const DEFAULT_FILE_SIZE_BLOCKS = 2 * 1024 * 1024;

export interface ResourceLimits {
	cpuSeconds?: number;
	fileSizeBlocks?: number;
}

/** Prefixes `command` with ulimit calls so the whole process tree inherits the limits. */
export function withResourceLimits(command: string, limits: ResourceLimits = {}): string {
	const cpuSeconds = limits.cpuSeconds ?? DEFAULT_CPU_SECONDS;
	const fileSizeBlocks = limits.fileSizeBlocks ?? DEFAULT_FILE_SIZE_BLOCKS;
	return [
		`ulimit -t ${cpuSeconds} 2>/dev/null || true`,
		`ulimit -f ${fileSizeBlocks} 2>/dev/null || true`,
		command,
	].join("\n");
}
