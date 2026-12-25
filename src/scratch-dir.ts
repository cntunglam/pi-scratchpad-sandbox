// The per-session scratchpad directories: where they live, how they are checked, listed and removed.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, utimesSync } from "node:fs";
import { chmod, readdir, rm } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** Name of the directory that holds every scratchpad of this user. */
export const ROOT_NAME = `pi-scratch-${userInfo().uid}`;

/**
 * Where that directory lives. macOS limits Unix socket paths to 104 bytes, which its per-user temporary folder
 * nearly uses up, so tools that open sockets in their temporary directory need the shorter /tmp.
 */
export const DEFAULT_BASE = process.platform === "darwin" ? "/tmp" : tmpdir();

/** Real path of the session's scratchpad. Does not touch the scratchpad itself. */
export function scratchDirPath(sessionId: string, base = DEFAULT_BASE): string {
	// The ids Pi accepts, none of which can leave the root directory.
	if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(sessionId)) {
		throw new Error(`Invalid session id for a scratchpad: ${sessionId}`);
	}
	// A short, stable name keeps socket paths inside the scratchpad under sun_path limits.
	const name = createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
	return join(realpathSync.native(base), ROOT_NAME, name);
}

/** Creates the session's scratchpad if needed, marks it as used and returns its real path. */
export function openScratchDir(sessionId: string, base = DEFAULT_BASE): string {
	const dir = scratchDirPath(sessionId, base);
	for (const path of [dirname(dir), dir]) {
		mkdirSync(path, { recursive: true, mode: 0o700 });
		if (!isOwnDirectory(path)) throw new Error(`Scratchpad path is not a directory owned by you: ${path}`);
		// Sandboxed commands can change the scratchpad's permissions.
		chmodSync(path, 0o700);
	}
	for (const path of [join(dir, ".home"), join(dir, ".tmp")]) {
		if (!isOwnDirectory(path)) rmSync(path, { force: true });
		mkdirSync(path, { recursive: true, mode: 0o700 });
	}
	const now = new Date();
	utimesSync(dir, now, now);
	return dir;
}

/** Whether nobody else has put something in the scratchpad's place. A scratchpad that does not exist yet is fine. */
export function isScratchDirTrusted(dir: string): boolean {
	return [dirname(dir), dir].every((path) => !lstatSync(path, { throwIfNoEntry: false }) || isOwnDirectory(path));
}

/** Paths of other sessions' scratchpads that were last opened before `cutoff`. */
export async function listUnusedScratchDirs(current: string, cutoff: Date): Promise<string[]> {
	const root = dirname(current);
	const unused: string[] = [];
	// The system can clear the temporary folder at any time.
	if (!existsSync(root)) return unused;
	for (const name of await readdir(root)) {
		const path = join(root, name);
		const stats = lstatSync(path, { throwIfNoEntry: false });
		if (path !== current && stats?.isDirectory() && stats.mtime < cutoff) unused.push(path);
	}
	return unused;
}

export async function removeScratchDir(path: string): Promise<void> {
	// Read-only directories, such as Go's module cache, immutable files and access lists resist deletion.
	clearProtection(path);
	await makeDirectoriesWritable(path);
	clearProtection(path); // Again, for directories that were unreadable before.
	await rm(path, { recursive: true, force: true });
}

/** Total size of the readable files below `path`, without following symlinks. */
export async function directorySize(path: string): Promise<number> {
	let total = 0;
	try {
		for (const entry of await readdir(path, { withFileTypes: true })) {
			const child = join(path, entry.name);
			total += entry.isDirectory()
				? await directorySize(child)
				: (lstatSync(child, { throwIfNoEntry: false })?.size ?? 0);
		}
	} catch {
		// Unreadable, or removed while commands run.
	}
	return total;
}

/** Whether `path` is `parent` or lies below it. Compares the text only. */
export function isInside(parent: string, path: string): boolean {
	const rel = relative(parent, path);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Whether a file tool's path is in the scratchpad but leads out of it through a symlink.
 * Sandboxed code can plant such links; Pi's file tools run outside the sandbox and would follow them.
 */
export function leavesThroughSymlink(scratchDir: string, cwd: string, path: string): boolean {
	let absolute: string;
	try {
		absolute = resolve(cwd, path.startsWith("file://") ? fileURLToPath(path) : path.replace(/^~(?=\/|$)/, homedir()));
	} catch {
		return false; // A malformed URL, which the tool rejects itself.
	}

	let current = parse(absolute).root;
	let inside = false;
	for (const part of absolute.slice(current.length).split(sep)) {
		const names = inside ? matchingNames(current, part) : [part];
		let next: string | undefined;
		for (const name of names) {
			const entry = join(current, name);
			if (!lstatSync(entry, { throwIfNoEntry: false })) continue;
			let real: string;
			try {
				real = realpathSync.native(entry);
			} catch {
				return inside; // A dangling link: writing to it creates its target.
			}
			if (inside && !isInside(scratchDir, real)) return true;
			next ??= real;
		}
		if (next === undefined) return false;
		current = next;
		inside ||= isInside(scratchDir, current);
	}
	return false;
}

/** `name` and the entries of `dir` that Pi's file tools accept for it, which vary spaces, apostrophes and accents. */
function matchingNames(dir: string, name: string): string[] {
	const fold = (value: string) => value.normalize("NFC").replace(/\s/g, " ").replaceAll("\u2019", "'").toLowerCase();
	try {
		return [name, ...readdirSync(dir).filter((entry) => entry !== name && fold(entry) === fold(name))];
	} catch {
		return [name];
	}
}

async function makeDirectoriesWritable(path: string): Promise<void> {
	// The system can clear the temporary folder at any time.
	if (!existsSync(path)) return;
	await chmod(path, 0o700);
	for (const entry of await readdir(path, { withFileTypes: true })) {
		if (entry.isDirectory()) await makeDirectoriesWritable(join(path, entry.name));
	}
}

/** Removes macOS's immutable flags and access lists, without following links. */
function clearProtection(path: string): void {
	if (process.platform !== "darwin") return;
	spawnSync("/usr/bin/chflags", ["-R", "-P", "nouchg", path], { stdio: "ignore" });
	spawnSync("/bin/chmod", ["-R", "-P", "-N", path], { stdio: "ignore" });
}

/** Whether `path` is a real directory, not a link to one, that belongs to this user. */
export function isOwnDirectory(path: string): boolean {
	const stats = lstatSync(path, { throwIfNoEntry: false });
	return stats !== undefined && stats.isDirectory() && stats.uid === userInfo().uid;
}
