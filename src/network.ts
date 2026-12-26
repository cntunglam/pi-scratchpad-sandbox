// Host extraction and matching for domain-aware network approval.
export function extractHosts(command: string): string[] {
	const hosts = new Set<string>();
	const urlRegex = /https?:\/\/(?:[^\s/?#@]*@)?(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?![\w$%{.-])/gi;
	let match: RegExpExecArray | null;
	while ((match = urlRegex.exec(command)) !== null) {
		const host = match[1]!.toLowerCase().replace(/\.+$/, "");
		if (host === "localhost" || /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) || /^\[[0-9a-f:]+\]$/.test(host)) {
			hosts.add(host);
		}
	}
	return [...hosts];
}

export function isValidDomainPattern(pattern: string): boolean {
	return /^(\*|\*\.[a-z0-9-]+(\.[a-z0-9-]+)*|[a-z0-9-]+(\.[a-z0-9-]+)*)$/i.test(pattern.trim());
}

export function domainMatches(domain: string, pattern: string): boolean {
	if (pattern === "*") return true;
	const host = domain.toLowerCase();
	const rule = pattern.toLowerCase();
	if (rule.startsWith("*.")) {
		const base = rule.slice(2);
		return host === base || host.endsWith(`.${base}`);
	}
	return host === rule;
}

export function matchesAny(host: string, patterns: string[]): boolean {
	return patterns.some((pattern) => domainMatches(host, pattern));
}
