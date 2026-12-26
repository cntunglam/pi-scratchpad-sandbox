// Config loading, merging, path validation, and project/global writes.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import {
	addProjectAllowedDomain,
	DEFAULT_CONFIG,
	DEFAULT_SECRET_PATTERNS,
	loadConfig,
	loadGlobalConfig,
	projectConfigPath,
	resolveExtraReadPaths,
	saveGlobalConfig,
} from "../src/config.ts";
import { DEFAULT_CPU_SECONDS, DEFAULT_FILE_SIZE_BLOCKS } from "../src/limits.ts";
import { isSecretName } from "../src/secret-paths.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "config-test-")));
const cwd = join(root, "project");
const agentDir = join(root, "agent");
mkdirSync(cwd, { recursive: true });
after(() => rmSync(root, { recursive: true, force: true }));

test("defaults apply when no config files exist", () => {
	const config = loadConfig(cwd, false, agentDir);
	assert.equal(config.enabled, true);
	assert.equal(config.network.mode, "ask");
	assert.deepEqual(config.network.allowedDomains, []);
	assert.deepEqual(config.filesystem.secrets, DEFAULT_SECRET_PATTERNS);
	assert.equal(config.limits.cpuSeconds, DEFAULT_CPU_SECONDS);
	assert.equal(config.limits.fileSizeBlocks, DEFAULT_FILE_SIZE_BLOCKS);
});

test("global and trusted project settings merge", () => {
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(
		join(agentDir, "scratchpad.json"),
		JSON.stringify({
			enabled: false,
			network: { mode: "on", allowedDomains: ["github.com"], deniedDomains: ["bad.example"] },
			filesystem: { allowRead: ["~/data"], secrets: ["*.secret"] },
			env: { allow: ["MY_VAR", "not valid"] },
			limits: { cpuSeconds: 30, fileSizeBlocks: 64 },
		}),
	);
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(
		projectConfigPath(cwd),
		JSON.stringify({
			network: { allowedDomains: ["example.com"] },
			filesystem: { allowRead: ["/tmp/extra"] },
		}),
	);
	const trusted = loadConfig(cwd, true, agentDir);
	assert.equal(trusted.enabled, false);
	assert.equal(trusted.network.mode, "on");
	assert.deepEqual(trusted.network.allowedDomains, ["github.com", "example.com"]);
	assert.deepEqual(trusted.network.deniedDomains, ["bad.example"]);
	assert.deepEqual(trusted.env.allow, ["MY_VAR"]);
	assert.equal(trusted.limits.cpuSeconds, 30);
	assert.equal(trusted.limits.fileSizeBlocks, 64);
	assert.deepEqual(trusted.filesystem.allowRead, ["~/data", "/tmp/extra"]);

	const untrusted = loadConfig(cwd, false, agentDir);
	assert.deepEqual(untrusted.network.allowedDomains, ["github.com"]);
	assert.deepEqual(untrusted.filesystem.allowRead, ["~/data"]);
});

test("extra read paths include subfolders but reject home and its ancestors", () => {
	const home = join(root, "home");
	const data = join(home, "data");
	mkdirSync(data, { recursive: true });
	const config = {
		...DEFAULT_CONFIG,
		filesystem: { ...DEFAULT_CONFIG.filesystem, allowRead: [home, dirname(home), data] },
	};
	assert.deepEqual(resolveExtraReadPaths(config, cwd, home), [realpathSync(data)]);
});

test("global config round-trips", () => {
	saveGlobalConfig({ ...DEFAULT_CONFIG, enabled: false }, agentDir);
	assert.equal(loadGlobalConfig(agentDir).enabled, false);
	saveGlobalConfig(DEFAULT_CONFIG, agentDir);
});

test("project allowed domain is written only when trusted", () => {
	rmSync(projectConfigPath(cwd), { force: true });
	assert.equal(addProjectAllowedDomain(cwd, "example.com", false), false);
	assert.equal(existsSync(projectConfigPath(cwd)), false);
	assert.equal(addProjectAllowedDomain(cwd, "example.com", true), true);
	const raw = JSON.parse(readFileSync(projectConfigPath(cwd), "utf8"));
	assert.deepEqual(raw.network.allowedDomains, ["example.com"]);
});

test("secret name patterns cover defaults and custom globs", () => {
	assert.equal(isSecretName(".env"), true);
	assert.equal(isSecretName(".env.example"), false);
	assert.equal(isSecretName("server.pem", DEFAULT_SECRET_PATTERNS), true);
	assert.equal(isSecretName("key.p12", DEFAULT_SECRET_PATTERNS), true);
	assert.equal(isSecretName("notes.txt", DEFAULT_SECRET_PATTERNS), false);
	assert.equal(isSecretName("my.secret", ["*.secret"]), true);
});
