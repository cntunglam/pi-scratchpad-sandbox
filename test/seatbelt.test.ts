// What sandboxed commands can and cannot do. Secrets here are planted by the test.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { openScratchDir } from "../src/scratch-dir.ts";
import { isSandboxAvailable, PNPM_LOCKS, preparePnpmLocks, sandboxEnv, sandboxedCommand } from "../src/seatbelt.ts";

const SECRET = "planted-secret";
// As long as the ids Pi generates, since path length matters for sockets.
const SESSION = randomUUID();

describe("sandboxed command", { skip: !isSandboxAvailable() }, () => {
	let home: string;
	let project: string;
	let other: string;
	let scratch: string;
	let otherScratch: string;

	const run = (command: string, options: { network?: boolean; projectDir?: string } = {}) => {
		const wrapped = sandboxedCommand({
			command,
			scratchDir: scratch,
			projectDir: options.projectDir ?? project,
			network: options.network ?? false,
		});
		const env = sandboxEnv({ ...process.env, MY_API_KEY: SECRET }, scratch);
		const result = spawnSync("/bin/bash", ["-c", wrapped], { cwd: scratch, env, encoding: "utf8", timeout: 60_000 });
		return { status: result.status, output: result.stdout + result.stderr };
	};

	before(() => {
		home = mkdtempSync(join(homedir(), ".pi-scratchpad-test-"));
		project = join(home, "project");
		other = join(home, "other");
		mkdirSync(project);
		mkdirSync(other);
		writeFileSync(join(project, "code.txt"), "project code");
		writeFileSync(join(project, ".env"), SECRET);
		writeFileSync(join(project, ".env.example"), "example");
		mkdirSync(join(project, "config"));
		writeFileSync(join(project, "config", "production"), SECRET);
		symlinkSync("config/production", join(project, ".env.prod"));
		writeFileSync(join(other, "secret"), SECRET);
		scratch = openScratchDir(SESSION);
		otherScratch = openScratchDir(`${SESSION}-other`);
		writeFileSync(join(otherScratch, "secret"), SECRET);
	});

	after(() => {
		for (const dir of [home, scratch, otherScratch]) rmSync(dir, { recursive: true, force: true });
	});

	const assertBlocked = (command: string, options?: { network?: boolean; projectDir?: string }) => {
		const { status, output } = run(command, options);
		assert.notEqual(status, 0, output);
		assert.doesNotMatch(output, new RegExp(SECRET));
	};

	describe("allows", () => {
		test("shell quoting to survive", () => {
			assert.equal(run(`printf '%s|' "it's" '$HOME' "a\nb"`).output, "it's|$HOME|a\nb|");
		});
		test("writing in the scratchpad, its home and its temp directory", () => {
			assert.equal(
				run('echo a > f && echo b > ~/g && echo c > "$TMPDIR/h" && cat f ~/g "$TMPDIR/h"').output,
				"a\nb\nc\n",
			);
		});
		test("XDG_RUNTIME_DIR points into the scratchpad", () => {
			assert.equal(run('echo "$XDG_RUNTIME_DIR"').output.trim(), join(scratch, ".tmp"));
		});
		test("node", () => assert.equal(run("node -e 'console.log(1 + 1)'").output, "2\n"));
		test("python", () => {
			const { status, output } = run(
				"python3 -c 'import tempfile, multiprocessing as m; m.Lock(); print(tempfile.mkdtemp())'",
			);
			assert.equal(status, 0, output);
			assert.ok(output.trim().startsWith(scratch), output);
		});
		test("copying with Python and creating a virtual environment", () => {
			const { status, output } = run(
				'mkdir d && echo a > d/f && python3 -c \'import shutil; shutil.copytree("d", "d2")\' && python3 -m venv v && v/bin/python -m pip --version',
			);
			assert.equal(status, 0, output);
		});
		test("Python managers and shared memory", () => {
			writeFileSync(
				join(scratch, "manager.py"),
				"import multiprocessing as m\nfrom multiprocessing.shared_memory import SharedMemory\nif __name__ == '__main__':\n    print(m.Manager().list([1]))\n    s = SharedMemory(create=True, size=8); s.close(); s.unlink()\n",
			);
			const { status, output } = run("python3 manager.py");
			assert.equal(status, 0, output);
		});
		test("opening a terminal", () => {
			const { status, output } = run('python3 -c \'import pty; pty.spawn(["/bin/echo", "in a terminal"])\'');
			assert.equal(status, 0, output);
			assert.match(output, /in a terminal/);
		});
		test("watching files", () => {
			const script = `const fs = require("fs"); fs.mkdirSync("w");
				fs.watch("w", { recursive: true }, () => { console.log("seen"); process.exit(); });
				setInterval(() => fs.writeFileSync("w/f", String(Date.now())), 100); setTimeout(() => process.exit(1), 8000);`;
			writeFileSync(join(scratch, "watch.cjs"), script);
			const { status, output } = run("node watch.cjs");
			assert.equal(status, 0, output);
		});
		test("git", () => {
			const { status, output } = run(
				"git init -q repo && cd repo && git -c user.name=a -c user.email=a@b.c commit -q --allow-empty -m first && git log --oneline",
			);
			assert.equal(status, 0, output);
			assert.match(output, /first/);
		});
		test("compiling and running C", () => {
			const { status, output } = run("echo 'int main(){return 0;}' > a.c && cc a.c -o a.out && ./a.out");
			assert.equal(status, 0, output);
		});
		test("writing to standard streams by path", () => {
			assert.equal(
				run("echo a > /dev/stdout; echo b > /dev/stderr; echo c | tee >(cat > t) > /dev/null; sleep 0.1; cat t").output,
				"a\nc\nb\n",
			);
		});
		test("unix sockets in the scratchpad", () => {
			const { status, output } = run(
				'python3 -c \'import socket as s; a=s.socket(s.AF_UNIX); a.bind("x.sock"); a.listen(); s.socket(s.AF_UNIX).connect("x.sock"); print("ok")\'',
			);
			assert.equal(status, 0, output);
		});
		test("reading the project and env templates", () => {
			assert.equal(run(`cat ${project}/code.txt ${project}/.env.example`).output, "project codeexample");
		});
	});

	describe("blocks", () => {
		test("other secret files, except in the scratchpad", () => {
			for (const name of [".envrc", ".npmrc", ".env.local"]) {
				writeFileSync(join(project, name), SECRET);
				assertBlocked(`cat ${project}/${name}`);
				assert.equal(run(`echo own > ${name}; cat ${name}`).output, "own\n");
			}
		});
		test("other scratchpads when the project contains them", () => {
			assertBlocked(`cat ${otherScratch}/secret`, { projectDir: dirname(dirname(scratch)) });
			assert.equal(run("echo own > f; cat f", { projectDir: dirname(dirname(scratch)) }).output, "own\n");
		});
		test("reading the project's .env", () => assertBlocked(`cat ${project}/.env`));
		test("metadata outside the readable paths", () => {
			assertBlocked(`stat -f %z ${other}/secret`);
			assertBlocked(`python3 -c 'import os; print(os.stat("${other}/secret").st_size)'`);
		});
		test("metadata in the project still works", () => {
			const { status } = run(`python3 -c 'import os; print(os.stat("${project}/code.txt").st_size)'`);
			assert.equal(status, 0);
		});
		test("the target of a .env symlink", () => {
			assertBlocked(`cat ${project}/.env.prod`);
			assertBlocked(`cat ${project}/config/production`);
		});
		test("reading elsewhere in the home directory", () => assertBlocked(`cat ${other}/secret`));
		test("reading home when the session runs in home itself", () => {
			assertBlocked(`cat ${other}/secret`, { projectDir: homedir() });
			assertBlocked(`cat ${other}/secret`, { projectDir: "/" });
		});
		test("reading home through the data volume's own path", () =>
			assertBlocked(`cat /System/Volumes/Data${other}/secret`));
		test("reading another session's scratchpad", () => assertBlocked(`cat ${otherScratch}/secret`));
		test("reading through a symlink", () => assertBlocked(`ln -s ${other}/secret read-link; cat read-link`));
		test("credentials in the environment", () => assert.doesNotMatch(run("env").output, new RegExp(SECRET)));

		test("writing to the project", () => {
			for (const attempt of [
				`echo changed > ${project}/code.txt`,
				`ln -s ${project}/code.txt write-link; echo changed > write-link`,
				`ln ${project}/code.txt hard-link && echo changed > hard-link`,
				`python3 -c 'open("${project}/code.txt", "w").write("changed")'`,
				`mv ${project}/code.txt .`,
				`rm ${project}/code.txt`,
			]) {
				assertBlocked(attempt);
				assert.equal(readFileSync(join(project, "code.txt"), "utf8"), "project code", attempt);
			}
		});
		test("making the scratchpad immutable, while copies and archives still work", () => {
			for (const path of [".", ".home", ".tmp"]) assertBlocked(`chflags uchg ${path}`);
			const { status, output } = run(
				"mkdir m && echo a > m/f && cp -Rp m n && tar cf m.tar m && mkdir o && tar xpf m.tar -C o && cat n/f o/m/f",
			);
			assert.equal(status, 0, output);
			assert.equal(output, "a\na\n");
		});
		test("anything but lock files in pnpm's lock directory", () => {
			const existed = existsSync(PNPM_LOCKS);
			const plant = `mkdir locks && ln -s ${project}/code.txt locks/a.lock`;
			const swap = run(`${plant} && python3 -c 'import os; os.rename("locks", "${PNPM_LOCKS}")'`);
			assert.match(swap.output, /Operation not permitted/);
			preparePnpmLocks();
			const lock = join(PNPM_LOCKS, `scratchpad-test-${process.pid}.lock`);
			try {
				const { status, output } = run(
					`mkdir -p ${PNPM_LOCKS} && chmod 0 ${PNPM_LOCKS} && chmod 700 ${PNPM_LOCKS} && touch ${lock}`,
				);
				assert.equal(status, 0, output);
				assertBlocked(`chmod 000 ${lock}`);
				assertBlocked(`/bin/rm -f ${lock}`);
				assertBlocked(`mv ${lock} moved`);
				assertBlocked(`touch ${PNPM_LOCKS}/other.txt`);
				assertBlocked(`mkdir ${PNPM_LOCKS}/dir.lock`);
				assertBlocked(`ln -s ${project}/code.txt ${PNPM_LOCKS}/link.lock`);
				assertBlocked(`ln -s ${project}/code.txt l && mv l ${PNPM_LOCKS}/link.lock`);
				assertBlocked(`ln ${project}/code.txt ${PNPM_LOCKS}/hard.lock`);
				assertBlocked(`mv ${PNPM_LOCKS} ${PNPM_LOCKS}-moved`);
				assertBlocked(`touch ${PNPM_LOCKS}0`);
			} finally {
				rmSync(existed ? lock : PNPM_LOCKS, { recursive: true, force: true });
			}
		});
		test("replacing the scratchpad directory", () => {
			assertBlocked(`cd / && mv ${scratch} ${scratch}-moved`);
			assertBlocked(`cd / && rm -rf ${scratch} && ln -s ${project} ${scratch}`);
			assert.ok(lstatSync(scratch).isDirectory());
			openScratchDir(SESSION);
		});
		test("a background process from writing outside later", async () => {
			run(`(sleep 0.3; echo late > ${project}/late) >/dev/null 2>&1 &`);
			await new Promise((resolve) => setTimeout(resolve, 800));
			assert.equal(existsSync(join(project, "late")), false);
		});
		test("background processes end with the command", async () => {
			const { status } = run("(sleep 0.5; touch latefile) >/dev/null 2>&1 & echo started");
			assert.equal(status, 0);
			await new Promise((resolve) => setTimeout(resolve, 1000));
			assert.equal(existsSync(join(scratch, "latefile")), false);
		});
		test("signalling processes outside the sandbox", () => {
			const victim = spawn("sleep", ["30"]);
			try {
				assertBlocked(`kill -0 ${victim.pid}`);
			} finally {
				victim.kill();
			}
		});
		test("starting jobs, opening apps and controlling apps outside the sandbox", () => {
			const query = `import ctypes, os
check = ctypes.CDLL("/usr/lib/libSystem.dylib").sandbox_check
print([check(os.getpid(), op, 0) for op in (b"job-creation", b"lsopen", b"appleevent-send")])`;
			writeFileSync(join(scratch, "query.py"), query);
			for (const network of [false, true]) assert.equal(run("python3 query.py", { network }).output, "[1, 1, 1]\n");
			assert.equal(spawnSync("python3", ["-c", query], { encoding: "utf8" }).stdout, "[0, 0, 0]\n");
		});
	});

	test("follows a toolchain link only to a directory of the same name", () => {
		const realHome = process.env.HOME;
		for (const path of ["dotfiles/.nvm", "private"]) {
			mkdirSync(join(home, path), { recursive: true });
			writeFileSync(join(home, path, "file"), SECRET);
		}
		symlinkSync(join(home, "dotfiles/.nvm"), join(home, ".nvm"));
		symlinkSync(join(home, "private"), join(home, ".volta"));
		process.env.HOME = home;
		try {
			assert.equal(run(`cat ${home}/.nvm/file`).output, SECRET);
			assertBlocked(`cat ${home}/.volta/file`);
		} finally {
			process.env.HOME = realHome;
		}
	});

	test("blocks terminals opened outside the sandbox", () => {
		const script = `import os, pty, subprocess, sys
_, slave = pty.openpty()
name = os.ttyname(slave)
print(subprocess.run(["/bin/bash", "-c", sys.argv[1].replace("TTY", name)], capture_output=True, text=True).stderr)`;
		const request = { scratchDir: scratch, projectDir: project, network: false };
		const command = sandboxedCommand({ ...request, command: "echo x > TTY; head -c 1 < TTY" });
		const env = sandboxEnv(process.env, scratch);
		const { stdout } = spawnSync("python3", ["-c", script, command], {
			cwd: scratch,
			env,
			encoding: "utf8",
			timeout: 20_000,
		});
		assert.equal(stdout.match(/Operation not permitted/g)?.length, 2, stdout);
	});

	describe("network", () => {
		const withServer = async (use: (url: string) => Promise<void>) => {
			const server = createServer((_request, response) => response.end("reached"));
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
			try {
				await use(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
			} finally {
				server.close();
			}
		};
		const fetchInSandbox = (url: string, network: boolean) =>
			new Promise<string>((resolve) => {
				const command = sandboxedCommand({
					command: `curl -sS -m 5 ${url}`,
					scratchDir: scratch,
					projectDir: project,
					network,
				});
				const child = spawn("/bin/bash", ["-c", command], { cwd: scratch, env: sandboxEnv(process.env, scratch) });
				let output = "";
				child.stdout.on("data", (data) => (output += data));
				child.stderr.on("data", (data) => (output += data));
				child.on("close", () => resolve(output));
			});

		test("is off by default", () =>
			withServer(async (url) => assert.doesNotMatch(await fetchInSandbox(url, false), /reached/)));
		test("works once allowed", () =>
			withServer(async (url) => assert.equal(await fetchInSandbox(url, true), "reached")));
		test("unix sockets stay blocked when allowed", () => {
			const socket = join(other, "s.sock");
			const listener = spawnSync("python3", [
				"-c",
				`import socket; s=socket.socket(socket.AF_UNIX); s.bind("${socket}")`,
			]);
			assert.equal(listener.status, 0);
			const { output } = run(`python3 -c 'import socket; socket.socket(socket.AF_UNIX).connect("${socket}")'`, {
				network: true,
			});
			assert.match(output, /PermissionError/);
		});
	});
});
