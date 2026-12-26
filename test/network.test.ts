// Host extraction and domain pattern matching for network approval.
import assert from "node:assert/strict";
import { test } from "node:test";
import { domainMatches, extractHosts, isValidDomainPattern, matchesAny } from "../src/network.ts";

test("extracts http(s) hosts from commands", () => {
	assert.deepEqual(
		extractHosts(
			"curl -L https://registry.npmjs.org/pkg && git clone https://user:pass@github.com/a/b && curl http://127.0.0.1:8080/x",
		).sort(),
		["127.0.0.1", "github.com", "registry.npmjs.org"],
	);
	assert.deepEqual(extractHosts("curl https://$HOST/path https://localhost/x"), ["localhost"]);
});

test("matches exact and wildcard domain patterns", () => {
	assert.equal(domainMatches("github.com", "github.com"), true);
	assert.equal(domainMatches("api.github.com", "*.github.com"), true);
	assert.equal(domainMatches("github.com", "*.github.com"), true);
	assert.equal(domainMatches("notgithub.com", "*.github.com"), false);
	assert.equal(domainMatches("anything.example", "*"), true);
	assert.equal(matchesAny("registry.npmjs.org", ["github.com", "*.npmjs.org"]), true);
});

test("validates domain patterns", () => {
	for (const valid of ["github.com", "*.github.com", "*", "localhost"]) {
		assert.equal(isValidDomainPattern(valid), true, valid);
	}
	for (const invalid of ["", "bad domain", "http://github.com", "foo/bar"]) {
		assert.equal(isValidDomainPattern(invalid), false, invalid);
	}
});
