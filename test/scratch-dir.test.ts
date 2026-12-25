// Creating, checking and listing scratchpad directories.
import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
	directorySize,
	leavesThroughSymlink,
	listUnusedScratchDirs,
	openScratchDir,
	ROOT_NAME,
	removeScratchDir,
	scratchDirPath,
} from "../src/scratch-dir.ts";

let base: string;
beforeEach(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "scratch-dir-test-")));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("openScratchDir", () => {
	test("returns the same private directory for the same session", () => {
		const dir = openScratchDir("one", base);
		assert.equal(dir, join(base, ROOT_NAME, basename(dir)));
		assert.match(basename(dir), /^[0-9a-f]{16}$/);
		assert.equal(openScratchDir("one", base), dir);
		chmodSync(join(base, ROOT_NAME), 0o777);
		openScratchDir("one", base);
		for (const path of [dir, join(base, ROOT_NAME)]) assert.equal(statSync(path).mode & 0o777, 0o700);
	});
	test("accepts every id Pi accepts", () => {
		const dirs = ["my.session", "a_b-c", "1"].map((id) => openScratchDir(id, base));
		assert.equal(new Set(dirs).size, 3);
		for (const dir of dirs) assert.match(basename(dir), /^[0-9a-f]{16}$/);
	});
	test("keeps paths short for long session ids", () => {
		const dir = openScratchDir("a".repeat(200), base);
		assert.equal(basename(dir).length, 16);
	});
	test("rejects ids that are not a plain name", () => {
		for (const id of ["", ".", "..", "a/b", "a."]) assert.throws(() => openScratchDir(id, base), /Invalid session id/);
	});
	test("rejects a scratchpad that was replaced by a symlink", () => {
		mkdirSync(join(base, ROOT_NAME));
		symlinkSync(tmpdir(), scratchDirPath("one", base));
		assert.throws(() => openScratchDir("one", base), /not a directory owned by you/);
	});
	test("repairs home and temp directories that a command replaced", () => {
		const dir = openScratchDir("one", base);
		rmSync(join(dir, ".home"), { recursive: true });
		writeFileSync(join(dir, ".home"), "");
		rmSync(join(dir, ".tmp"), { recursive: true });
		symlinkSync(base, join(dir, ".tmp"));
		chmodSync(dir, 0o500);
		openScratchDir("one", base);
		for (const name of [".home", ".tmp"]) assert.ok(lstatSync(join(dir, name)).isDirectory());
		assert.ok(existsSync(base));
	});
});

describe("leavesThroughSymlink", () => {
	test("flags only paths that leave the scratchpad", () => {
		const dir = openScratchDir("one", base);
		mkdirSync(join(dir, "real"));
		symlinkSync(join(dir, "real"), join(dir, "inner"));
		symlinkSync(base, join(dir, "outer"));
		symlinkSync(join(base, "missing"), join(dir, "dangling"));

		const leaves = (path: string) => leavesThroughSymlink(dir, "/", path);
		assert.equal(leaves(join(dir, "outer", "file")), true);
		assert.equal(leaves(join(dir, "inner", "..", "outer")), true);
		assert.equal(leaves(join(dir, "dangling")), true);
		assert.equal(leaves(join(dir, "outer").replace(/^\/private/, "")), true);
		assert.equal(leavesThroughSymlink(dir, dir, "outer/file"), true);
		assert.equal(leaves(pathToFileURL(join(dir, "outer", "file")).href), true);
		symlinkSync(base, join(dir, "it\u2019s \u202Fe\u0301"));
		assert.equal(leaves(join(dir, "it's  \u00e9")), true);
		symlinkSync(dir, join(base, "alias"));
		assert.equal(leaves(join(base, "alias", "outer")), true);
		assert.equal(leaves(join(base, "alias", "real")), false);
		if (existsSync(dir.toUpperCase())) assert.equal(leaves(join(dir, "outer").toUpperCase()), true);

		assert.equal(leaves(join(dir, "inner", "file")), false);
		assert.equal(leaves(join(dir, "new", "file")), false);
		assert.equal(leaves(join(base, "elsewhere")), false);
	});
});

describe("listUnusedScratchDirs", () => {
	test("lists other sessions' old scratchpads only", async () => {
		const current = openScratchDir("current", base);
		const old = openScratchDir("old", base);
		openScratchDir("recent", base);
		const longAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
		utimesSync(old, longAgo, longAgo);
		utimesSync(current, longAgo, longAgo);

		const found = await listUnusedScratchDirs(current, new Date(Date.now() - 60_000));
		assert.deepEqual(found, [old]);
	});
});

test("directorySize adds up nested files", async () => {
	mkdirSync(join(base, "a", "b"), { recursive: true });
	writeFileSync(join(base, "a", "one"), "12345");
	writeFileSync(join(base, "a", "b", "two"), "123");
	assert.equal(await directorySize(base), 8);
});

test("removeScratchDir deletes read-only directories without following links", async () => {
	const dir = openScratchDir("one", base);
	const outside = join(base, "outside");
	mkdirSync(outside, { mode: 0o500 });
	mkdirSync(join(dir, "cache"));
	writeFileSync(join(dir, "cache", "file"), "");
	for (let i = 0; i < 400; i++) {
		mkdirSync(join(dir, `many-${i}`));
		writeFileSync(join(dir, `many-${i}`, "file"), "");
	}
	symlinkSync(outside, join(dir, "link"));
	chmodSync(join(dir, "cache"), 0o500);
	await removeScratchDir(dir);
	assert.equal(existsSync(dir), false);
	await removeScratchDir(dir);
	assert.equal(statSync(outside).mode & 0o777, 0o500);
});

test(
	"removeScratchDir deletes immutable files but leaves linked ones alone",
	{ skip: process.platform !== "darwin" },
	async () => {
		const dir = openScratchDir("one", base);
		const outside = join(base, "outside");
		const flags = (...args: string[]) => assert.equal(spawnSync("/usr/bin/chflags", args).status, 0);
		writeFileSync(outside, "");
		writeFileSync(join(dir, "file"), "");
		symlinkSync(outside, join(dir, "link"));
		mkdirSync(join(dir, "locked"));
		writeFileSync(join(dir, "locked", "file"), "");
		writeFileSync(join(dir, "listed"), "");
		assert.equal(spawnSync("/bin/chmod", ["+a", "everyone deny delete", join(dir, "listed")]).status, 0);
		flags("uchg", outside, join(dir, "file"), join(dir, "locked", "file"));
		chmodSync(join(dir, "locked"), 0o000);
		try {
			await removeScratchDir(dir);
			assert.equal(existsSync(dir), false);
			assert.throws(() => writeFileSync(outside, "changed"), /EPERM/);
		} finally {
			flags("nouchg", outside);
		}
	},
);
