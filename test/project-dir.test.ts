// Choosing the project directory the sandbox may read.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { resolveProjectDir } from "../src/project-dir.ts";

const home = mkdtempSync(join(tmpdir(), "project-dir-"));
const repo = join(home, "repo");
const nested = join(repo, "packages", "app");
const plain = join(home, "plain", "sub");
mkdirSync(join(repo, ".git"), { recursive: true });
mkdirSync(nested, { recursive: true });
mkdirSync(plain, { recursive: true });

after(() => rmSync(home, { recursive: true, force: true }));

test("uses the directory itself when it is not in a git repository", () => {
	assert.equal(resolveProjectDir(plain, home), plain);
});

test("uses the git repository root from a nested directory", () => {
	assert.equal(resolveProjectDir(nested, home), repo);
});

test("detects a .git file as a repository root", () => {
	const worktree = join(home, "worktree");
	const sub = join(worktree, "sub");
	mkdirSync(sub, { recursive: true });
	writeFileSync(join(worktree, ".git"), "gitdir: /somewhere/.git/worktrees/x\n");
	assert.equal(resolveProjectDir(sub, home), worktree);
});

test("does not expose the home directory when it is the repository root", () => {
	const dotfiles = join(home, "dotfiles-repo");
	mkdirSync(join(dotfiles, ".git"), { recursive: true });
	mkdirSync(join(dotfiles, "sub"), { recursive: true });
	assert.equal(resolveProjectDir(join(dotfiles, "sub"), dotfiles), join(dotfiles, "sub"));
});
