// The project directory to expose to the sandbox: the git repository root when the session runs inside one.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isInside } from "./scratch-dir.ts";

/**
 * Returns the git repository root containing `cwd` (`.git` directory or file), or `cwd` itself when
 * there is none. Falls back to `cwd` when the root is the home directory or above it, since exposing
 * that root would open all of home.
 */
export function resolveProjectDir(cwd: string, home = homedir()): string {
	let dir = cwd;
	while (true) {
		if (existsSync(join(dir, ".git"))) return isInside(dir, home) ? cwd : dir;
		const parent = dirname(dir);
		if (parent === dir) return cwd;
		dir = parent;
	}
}
