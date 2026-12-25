// What Linux sandboxed commands can and cannot do (bubblewrap). Secrets here are planted by the test.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { isSandboxAvailable, sandboxedCommand, sandboxEnv } from "../src/linux.ts";
import { openScratchDir } from "../src/scratch-dir.ts";

const SECRET = "planted-secret";
const SESSION = randomUUID();
const skip = process.platform !== "linux" || !isSandboxAvailable();

describe("linux sandboxed command", { skip }, () => {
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
		mkdirSync(join(project, "config"), { recursive: true });
		mkdirSync(other);
		writeFileSync(join(project, "code.txt"), "project code");
		writeFileSync(join(project, ".env"), SECRET);
		writeFileSync(join(project, ".env.example"), "example");
		writeFileSync(join(project, ".envrc"), SECRET);
		writeFileSync(join(project, ".npmrc"), SECRET);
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
		test("node", () => assert.equal(run("node -e 'console.log(1 + 1)'").output, "2\n"));
		test("python", () => {
			const { status, output } = run("python3 -c 'import tempfile; print(tempfile.mkdtemp())'");
			assert.equal(status, 0, output);
			assert.ok(output.trim().startsWith(scratch), output);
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
		test("secret project files", () => {
			for (const name of [".env", ".envrc", ".npmrc"]) assertBlocked(`cat ${project}/${name}`);
			assertBlocked(`cat ${project}/.env.prod`);
			// The symlink's target is hidden too, since bubblewrap cannot mount over a link.
			assertBlocked(`cat ${project}/config/production`);
		});
		test("reading elsewhere in the home directory", () => assertBlocked(`cat ${other}/secret`));
		test("reading another session's scratchpad", () => assertBlocked(`cat ${otherScratch}/secret`));
		test("reading through a symlink", () => assertBlocked(`ln -s ${other}/secret read-link; cat read-link`));
		test("credentials in the environment", () => assert.doesNotMatch(run("env").output, new RegExp(SECRET)));
		test("writing to the project", () => {
			for (const attempt of [
				`echo changed > ${project}/code.txt`,
				`ln -s ${project}/code.txt write-link; echo changed > write-link`,
				`python3 -c 'open("${project}/code.txt", "w").write("changed")'`,
				`mv ${project}/code.txt .`,
				`rm ${project}/code.txt`,
			]) {
				assert.notEqual(run(attempt).status, 0, attempt);
			}
		});
		test("a background process from writing outside later", async () => {
			run(`(sleep 0.3; echo late > ${project}/late) >/dev/null 2>&1 &`);
			await new Promise((resolve) => setTimeout(resolve, 800));
			assert.equal(existsSync(join(project, "late")), false);
		});
		test("background processes end with the command", async () => {
			run("(sleep 0.5; touch latefile) >/dev/null 2>&1 & echo started");
			await new Promise((resolve) => setTimeout(resolve, 1000));
			assert.equal(existsSync(join(scratch, "latefile")), false);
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
				const script = `require("http").get(${JSON.stringify(url)}, r => { console.log("status", r.statusCode); process.exit(0); }).on("error", e => { console.log("err", e.code); process.exit(1); })`;
				const command = sandboxedCommand({
					command: `node -e '${script}'`,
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
			withServer(async (url) => assert.doesNotMatch(await fetchInSandbox(url, false), /status 200/)));
		test("works once allowed", () =>
			withServer(async (url) => assert.equal((await fetchInSandbox(url, true)).trim(), "status 200")));
	});
});
