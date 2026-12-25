// Runs a shell command under Linux bubblewrap: writes only in the scratchpad, no home reads, network off unless allowed.
import {
	accessSync,
	constants,
	existsSync,
	lstatSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { SandboxRequest } from "./sandbox.ts";
import { isInside } from "./scratch-dir.ts";

/** Toolchains installed under the home directory, as narrow as needed to leave out credential files beside them. */
const HOME_TOOLCHAINS = [
	".asdf",
	".bun/bin",
	".cargo/bin",
	".deno/bin",
	".local/bin",
	".local/share/fnm",
	".local/share/mise",
	".local/share/uv/python",
	".local/share/uv/tools",
	".nvm",
	".pyenv",
	".rbenv",
	".rustup",
	".volta",
	"go/bin",
];

/** Version managers that look for their files under HOME unless told otherwise. */
const TOOLCHAIN_ROOTS = {
	ASDF_DATA_DIR: ".asdf",
	PYENV_ROOT: ".pyenv",
	RBENV_ROOT: ".rbenv",
	RUSTUP_HOME: ".rustup",
	VOLTA_HOME: ".volta",
};

const PASSED_ENV = /^(PATH|USER|LOGNAME|SHELL|TERM|COLORTERM|NO_COLOR|FORCE_COLOR|CI|TZ|LANG|LC_[A-Z]+)$/;

/** System trees mounted read-only. `/init`-less trees such as /proc, /sys and /dev are left out on purpose. */
const SYSTEM_DIRS = ["/usr", "/etc", "/opt", "/var"];

/** Top-level directories that are sometimes symlinks (usrmerge). */
const ROOT_LINKS = ["/bin", "/sbin", "/lib", "/lib64", "/lib32"];

/** Paths whose content the sandbox must never read, even in the project. */
function isSecretName(name: string): boolean {
	return (
		/^\.?npmrc$/.test(name) ||
		/^\.envrc$/.test(name) ||
		(/^\.env(\..+)?$/.test(name) && !/\.(example|sample|template)$/.test(name))
	);
}

function findBwrap(): string | undefined {
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		const candidate = join(dir, "bwrap");
		try {
			accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {
			// Try the next directory.
		}
	}
	for (const candidate of ["/usr/bin/bwrap", "/bin/bwrap"]) {
		try {
			accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {
			// Not here.
		}
	}
	return undefined;
}

export function isSandboxAvailable(): boolean {
	return process.platform === "linux" && findBwrap() !== undefined;
}

/** Environment for sandboxed commands: an allowlist, so credentials in Pi's environment never enter. */
export function sandboxEnv(env: NodeJS.ProcessEnv, scratchDir: string): NodeJS.ProcessEnv {
	const passed = Object.fromEntries(Object.entries(env).filter(([name]) => PASSED_ENV.test(name)));
	const toolchainRoots = Object.entries(TOOLCHAIN_ROOTS)
		.map(([name, path]) => [name, join(homedir(), path)] as const)
		.filter(([, path]) => existsSync(path));
	return {
		...passed,
		// Caches and dotfiles land in the scratchpad.
		HOME: join(scratchDir, ".home"),
		TMPDIR: join(scratchDir, ".tmp"),
		// pnpm 12.8.2+ keeps per-user lock files here when only the user can write to it.
		XDG_RUNTIME_DIR: join(scratchDir, ".tmp"),
		PI_SCRATCHPAD_DIR: scratchDir,
		...Object.fromEntries(toolchainRoots),
	};
}

/** Shell command line that runs `request.command` inside bubblewrap. */
export function sandboxedCommand(request: SandboxRequest): string {
	const bwrap = findBwrap();
	if (!bwrap) throw new Error("bubblewrap (bwrap) is not installed");
	const argv = [bwrap, ...bwrapArgs(request), "--", "/bin/bash", "-c", request.command];
	return `exec ${argv.map(shellQuote).join(" ")}`;
}

function bwrapArgs({ scratchDir, projectDir, network }: SandboxRequest): string[] {
	const home = realpathSync(homedir());
	const project = realpathSync(projectDir);
	// No new IPC, UTS, cgroup, PID or user namespaces, and a private /tmp; --share-net keeps the host network.
	const args = ["--die-with-parent", "--unshare-all"];
	if (network) args.push("--share-net");
	args.push("--new-session", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--chmod", "1777", "/tmp");

	// Read-only system trees, then home toolchains and the project.
	for (const path of SYSTEM_DIRS) {
		if (isDirectory(path)) args.push("--ro-bind", path, path);
	}
	for (const path of ROOT_LINKS) {
		const stats = lstatSync(path, { throwIfNoEntry: false });
		if (!stats) continue;
		if (stats.isSymbolicLink()) args.push("--symlink", readlinkSync(path), path);
		else if (stats.isDirectory()) args.push("--ro-bind", path, path);
	}

	// DNS: /etc/resolv.conf may be a symlink into /run (systemd-resolved), outside the bound trees.
	let resolv: string | undefined;
	try {
		resolv = realpathSync("/etc/resolv.conf");
	} catch {
		// No resolv.conf on this system.
	}
	if (resolv && !SYSTEM_DIRS.some((dir) => isInside(dir, resolv))) {
		args.push("--ro-bind", resolv, resolv);
	}

	for (const toolchain of HOME_TOOLCHAINS) {
		const path = join(home, toolchain);
		const real = toolchainPath(path);
		if (real) args.push("--ro-bind", real, path);
	}
	const piBin = join(getAgentDir(), "bin");
	if (existsSync(piBin)) args.push("--ro-bind", realpathSync(piBin), piBin);

	// The project is readable, except .env* style secrets; hide them by mounting /dev/null over them.
	const projectBound = !isInside(project, home);
	if (projectBound) {
		args.push("--ro-bind", project, project);
		for (const secret of secretPaths(project, scratchDir)) args.push("--ro-bind", "/dev/null", secret);
	}

	// The scratchpad is the only writable directory. Bind it last, over /tmp's tmpfs if it lives there.
	args.push("--bind", scratchDir, scratchDir, "--chdir", scratchDir);
	return args;
}

/** Whether `path` is a directory, following symlinks. */
function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/** A toolchain path to bind, only when a link keeps the same directory name (a link elsewhere may hold anything). */
function toolchainPath(path: string): string | undefined {
	if (!existsSync(path)) return undefined;
	try {
		const real = realpathSync(path);
		return basename(real) === basename(path) ? real : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Paths in the project whose content must be hidden: files matching isSecretName, and the resolved target
 * of symlinks that match (bubblewrap cannot mount over a symlink, and reading through it would bypass the name check).
 */
function secretPaths(project: string, scratchDir: string): string[] {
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
			if (!isSecretName(entry.name)) continue;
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

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}
