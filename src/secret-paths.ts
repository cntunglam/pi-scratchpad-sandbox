// Project files whose content the sandbox must hide, and the resolved targets of matching symlinks.
import { readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { isInside } from "./scratch-dir.ts";

function globMatches(name: string, pattern: string): boolean {
	const escaped = pattern
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replaceAll("*", ".*")
		.replaceAll("?", ".");
	return new RegExp(`^${escaped}$`).test(name);
}

/** Names that hold secrets and must not be readable outside the scratchpad. Templates stay readable. */
export function isSecretName(name: string, extraPatterns: string[] = []): boolean {
	return (
		/^\.?npmrc$/.test(name) ||
		/^\.envrc$/.test(name) ||
		(/^\.env(\..+)?$/.test(name) && !/\.(example|sample|template)$/.test(name)) ||
		extraPatterns.some((pattern) => globMatches(name, pattern))
	);
}

/**
 * Paths in the project whose content must be hidden: files matching isSecretName, and the resolved target
 * of symlinks that match (reading through a symlink would bypass the name check).
 */
export function secretPaths(project: string, scratchDir: string, extraPatterns: string[] = []): string[] {
	const hidden = new Set<string>();
	const visit = (dir: string) => {
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const path = join(dir, entry.name);
			if (!entry.isSymbolicLink() && entry.isDirectory()) {
				if (path !== scratchDir) visit(path);
				continue;
			}
			if (!isSecretName(entry.name, extraPatterns)) continue;
			if (entry.isSymbolicLink()) {
				try {
					const target = realpathSync(path);
					if (isInside(project, target) && statSync(target).isFile()) hidden.add(target);
				} catch {
					// A dangling link cannot be read anyway.
				}
			} else if (path !== scratchDir) {
				hidden.add(path);
			}
		}
	};
	visit(project);
	return [...hidden];
}
