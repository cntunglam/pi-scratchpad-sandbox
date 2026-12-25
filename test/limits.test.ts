// Default resource limits applied to sandboxed commands.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { DEFAULT_CPU_SECONDS, DEFAULT_FILE_SIZE_BLOCKS, withResourceLimits } from "../src/limits.ts";

const dir = mkdtempSync(join(tmpdir(), "limits-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("prefixes commands with the default ulimits", () => {
	const wrapped = withResourceLimits("echo hi");
	assert.match(wrapped, new RegExp(`ulimit -t ${DEFAULT_CPU_SECONDS}`));
	assert.match(wrapped, new RegExp(`ulimit -f ${DEFAULT_FILE_SIZE_BLOCKS}`));
	assert.ok(wrapped.endsWith("\necho hi"));
});

test("stops a process that exceeds the CPU time limit", () => {
	const result = spawnSync(
		"/bin/bash",
		["-c", withResourceLimits("python3 -c 'while True: pass'", { cpuSeconds: 1 })],
		{
			encoding: "utf8",
			timeout: 10_000,
		},
	);
	assert.notEqual(result.status, 0);
	assert.notEqual((result.error as NodeJS.ErrnoException | undefined)?.code, "ETIMEDOUT");
});

test("stops a file that exceeds the file size limit", () => {
	const file = join(dir, "large");
	const result = spawnSync(
		"/bin/bash",
		["-c", withResourceLimits(`dd if=/dev/zero of=${file} bs=1024 count=100 2>/dev/null`, { fileSizeBlocks: 8 })],
		{ encoding: "utf8", timeout: 10_000 },
	);
	assert.notEqual(result.status, 0);
	assert.ok(statSync(file).size <= 8192);
});
