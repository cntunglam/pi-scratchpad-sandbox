// Runs a shell command under macOS sandbox-exec: writes only in the scratchpad (and pnpm's lock files), no home reads, no network.
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { withResourceLimits } from "./limits.ts";
import type { SandboxOptions } from "./sandbox.ts";
import { isInside, isOwnDirectory } from "./scratch-dir.ts";
import { secretPaths } from "./secret-paths.ts";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/** pnpm 12 keeps its lock files here, whatever TMPDIR says. */
export const PNPM_LOCKS = `/private/tmp/pnpm-store-operation-locks-${userInfo().uid}`;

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
	"Library/Application Support/fnm",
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

/** System trees whose files tools may stat and run. */
const SYSTEM_METADATA = ["/usr", "/bin", "/sbin", "/System", "/Library", "/etc", "/private/etc", "/opt", "/dev"];

export interface SandboxRequest {
	command: string;
	/** Real path of the session's scratchpad: the only writable directory, apart from pnpm's lock files. */
	scratchDir: string;
	/** Working directory of the Pi session: readable, never writable. */
	projectDir: string;
	network: boolean;
	options?: SandboxOptions;
}

export function isSandboxAvailable(): boolean {
	return process.platform === "darwin" && existsSync(SANDBOX_EXEC);
}

/**
 * Creates pnpm's lock directory, or restores its permissions. Sandboxed code must never create it:
 * renaming a directory into place counts as creating it, and that directory could hold links.
 */
export function preparePnpmLocks(): void {
	if (!lstatSync(PNPM_LOCKS, { throwIfNoEntry: false })) {
		// Recursive, so that another Pi process creating it at the same moment is no error.
		mkdirSync(PNPM_LOCKS, { recursive: true, mode: 0o700 });
	}
	if (isOwnDirectory(PNPM_LOCKS)) chmodSync(PNPM_LOCKS, 0o700);
}

/** Shell command line that runs `request.command` inside the sandbox. */
export function sandboxedCommand(request: SandboxRequest): string {
	const { profile, params } = buildProfile(request);
	const defines = Object.entries(params).flatMap(([name, value]) => ["-D", `${name}=${value}`]);
	const argv = [
		SANDBOX_EXEC,
		...defines,
		"-p",
		profile,
		"/bin/bash",
		"-c",
		withResourceLimits(request.command, {
			cpuSeconds: request.options?.cpuSeconds,
			fileSizeBlocks: request.options?.fileSizeBlocks,
		}),
	];
	// Give the sandboxed command its own process group, then kill whatever is left in it after it finishes.
	return [
		"set -m",
		`exec ${argv.map(shellQuote).join(" ")} &`,
		"child=$!",
		"set +m",
		'wait "$child"',
		"status=$?",
		'kill -KILL -- "-$child" 2>/dev/null || true',
		'exit "$status"',
	].join("\n");
}

/** Environment for sandboxed commands: an allowlist, so credentials in Pi's environment never enter. */
export function sandboxEnv(env: NodeJS.ProcessEnv, scratchDir: string, extraEnv: string[] = []): NodeJS.ProcessEnv {
	const passed = Object.fromEntries(
		Object.entries(env).filter(([name]) => PASSED_ENV.test(name) || extraEnv.includes(name)),
	);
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

function buildProfile({ scratchDir, projectDir, network, options }: SandboxRequest): {
	profile: string;
	params: Record<string, string>;
} {
	const home = realpathSync(homedir());
	const project = realpathSync(projectDir);
	const params: Record<string, string> = {
		SCRATCH: scratchDir,
		SCRATCH_ROOT: dirname(scratchDir),
		HOME: home,
		TEMP: realpathSync(tmpdir()),
		PNPM_LOCKS,
		// Pi puts its own rg and fd first in PATH.
		PI_BIN: resolveLink(join(getAgentDir(), "bin")),
	};
	const readable = ['(subpath (param "PI_BIN"))'];
	HOME_TOOLCHAINS.forEach((path, index) => {
		params[`TOOL_${index}`] = resolveLink(join(home, path));
		readable.push(`(subpath (param "TOOL_${index}"))`);
	});
	// A session started in the home directory or above it must not open all of home.
	let projectBound = false;
	if (!isInside(project, home)) {
		params.PROJECT = project;
		readable.push('(subpath (param "PROJECT"))');
		projectBound = true;
	}
	options?.allowRead?.forEach((path, index) => {
		params[`EXTRA_${index}`] = path;
		readable.push(`(subpath (param "EXTRA_${index}"))`);
	});
	const secretDenies = projectBound
		? secretPaths(project, scratchDir, options?.secretPatterns)
				.map((path) => `(literal ${sbplString(path)})`)
				.join(" ")
		: "";
	const metadataLiterals = new Set<string>(["/"]);
	for (const path of [
		scratchDir,
		dirname(scratchDir),
		params.PROJECT,
		join(getAgentDir(), "bin"),
		...HOME_TOOLCHAINS.map((toolchain) => join(home, toolchain)),
		...Object.entries(params)
			.filter(([name]) => name === "PI_BIN" || name.startsWith("TOOL_") || name.startsWith("EXTRA_"))
			.map(([, value]) => value),
	]) {
		if (!path) continue;
		for (let dir = path; !metadataLiterals.has(dir); dir = dirname(dir)) {
			metadataLiterals.add(dir);
			if (dirname(dir) === dir) break;
		}
	}
	const metadataRules = [
		'(subpath (param "SCRATCH"))',
		'(subpath (param "PNPM_LOCKS"))',
		...readable,
		...SYSTEM_METADATA.map((path) => `(subpath ${sbplString(path)})`),
		...[...metadataLiterals].map((path) => `(literal ${sbplString(path)})`),
	].join(" ");

	// The last matching rule wins.
	const profile = `(version 1)
(deny default)
(allow process-exec process-fork)
(allow signal (target same-sandbox))
(allow process-info* (target same-sandbox))
(allow sysctl-read)
(deny sysctl-read (sysctl-name-prefix "kern.proc"))
(allow ipc-posix-sem)
(allow mach-lookup
	(global-name "com.apple.system.opendirectoryd.libinfo")
	(global-name "com.apple.system.logger")
	(global-name "com.apple.system.notification_center")
	(global-name "com.apple.FSEvents"))
; Python's multiprocessing.shared_memory.
(allow ipc-posix-shm* (ipc-posix-name-regex #"^/psm_"))

(allow file-read*)
(deny file-read*
	(subpath "/Users")
	(subpath "/Volumes")
	(subpath "/private/tmp")
	(subpath "/private/var/folders")
	(subpath (param "HOME"))
	(subpath (param "TEMP"))
	(regex #"^/dev/tty"))
(allow file-read* ${readable.join(" ")})
(deny file-read*
	(regex #"/\\.envrc$" #"/\\.?npmrc$")
	(require-all
		(regex #"/\\.env(\\.[^/]+)?$")
		(require-not (regex #"\\.(example|sample|template)$")))
	(subpath (param "SCRATCH_ROOT")))
${secretDenies ? `(deny file-read* ${secretDenies})\n` : ""}(allow file-read* (subpath (param "SCRATCH")))
(allow file-read-metadata ${metadataRules})

(allow file-write*
	(subpath (param "SCRATCH"))
	(literal "/dev/null")
	(literal "/dev/zero")
	(literal "/dev/stdout")
	(literal "/dev/stderr")
	(regex #"^/dev/fd/"))
; Other pnpm processes use these files too: no links for them to follow, and no deleting a lock they hold.
(allow file-read* (subpath (param "PNPM_LOCKS")))
(allow file-write-mode (literal (param "PNPM_LOCKS")))
(allow file-write-create file-write-data
	(require-all (regex #"^${PNPM_LOCKS}/[a-z0-9-]+\\.lock$") (vnode-type REGULAR-FILE)))
; Replacing the scratchpad itself with a symlink would redirect the next command's writable path.
(deny file-write-create file-write-unlink (literal (param "SCRATCH")))
; Immutable, these could not be repaired. Copying tools set flags on other files, so those stay allowed.
(deny file-write-flags
	(literal (param "SCRATCH"))
	(literal (string-append (param "SCRATCH") "/.home"))
	(literal (string-append (param "SCRATCH") "/.tmp")))
; New terminals. The extension limits this to terminals the sandboxed processes open themselves.
(allow pseudo-tty)
(allow file-read* file-write* file-ioctl
	(literal "/dev/ptmx")
	(require-all (regex #"^/dev/ttys[0-9]+$") (extension "com.apple.sandbox.pty")))
; Unix sockets between sandboxed processes.
(allow network-bind network-inbound network-outbound (subpath (param "SCRATCH")))
${
	network
		? `(allow network-outbound (remote ip "*:*") (literal "/private/var/run/mDNSResponder"))
(allow network-bind network-inbound (local ip "*:*"))
(allow system-socket)
(allow mach-lookup
	(global-name "com.apple.SystemConfiguration.configd")
	(global-name "com.apple.SystemConfiguration.DNSConfiguration")
	(global-name "com.apple.trustd.agent")
	(global-name "com.apple.TrustEvaluationAgent"))`
		: ""
}`;
	return { profile, params };
}

/** Real path of a directory, unless a link leads to one with another name, which may hold more than tools. */
function resolveLink(path: string): string {
	if (!existsSync(path)) return path;
	const real = realpathSync(path);
	return basename(real) === basename(path) ? real : path;
}

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

function sbplString(value: string): string {
	return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}
