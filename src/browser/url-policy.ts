import ipaddr from 'ipaddr.js';

export class UrlPolicyError extends Error {
	readonly code = 'BLOCKED_URL';

	constructor(message: string) {
		super(message);
		this.name = 'UrlPolicyError';
	}
}

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.home', '.lan'];
const BLOCKED_HOSTS = new Set([
	'localhost',
	'localhost.localdomain',
	'metadata',
	'metadata.google.internal',
	'instance-data',
]);

function parseAddress(hostname: string): ipaddr.IPv4 | ipaddr.IPv6 | undefined {
	const host = hostname.startsWith('[') && hostname.endsWith(']')
		? hostname.slice(1, -1)
		: hostname;
	try {
		return ipaddr.process(host);
	} catch {
		return undefined;
	}
}

function assertPublicAddress(address: string): void {
	const parsed = parseAddress(address);
	if (!parsed || parsed.range() !== 'unicast') {
		throw new UrlPolicyError('The address resolves to a private or reserved network.');
	}
}

async function lookup(hostname: string, type: 'A' | 'AAAA'): Promise<string[]> {
	const endpoint = new URL('https://cloudflare-dns.com/dns-query');
	endpoint.searchParams.set('name', hostname);
	endpoint.searchParams.set('type', type);
	const response = await fetch(endpoint, {
		headers: { accept: 'application/dns-json' },
		signal: AbortSignal.timeout(5_000),
	});
	if (!response.ok) {
		throw new UrlPolicyError('The hostname could not be checked safely.');
	}
	const payload = (await response.json()) as {
		Status?: number;
		Answer?: Array<{ type?: number; data?: string }>;
	};
	if (payload.Status !== 0) return [];
	const expectedType = type === 'A' ? 1 : 28;
	return (payload.Answer ?? [])
		.filter((answer) => answer.type === expectedType && typeof answer.data === 'string')
		.map((answer) => answer.data as string);
}

/** Validate, normalize, and DNS-check a top-level browser destination. */
export async function validateSafeUrl(input: string): Promise<string> {
	let url: URL;
	try {
		url = new URL(input.trim());
	} catch {
		throw new UrlPolicyError('Enter a complete public http or https URL.');
	}

	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		throw new UrlPolicyError('Only public http and https URLs are supported.');
	}
	if (url.username || url.password) {
		throw new UrlPolicyError('URLs containing a username or password are not supported.');
	}
	if ((url.protocol === 'http:' && url.port && url.port !== '80') ||
		(url.protocol === 'https:' && url.port && url.port !== '443')) {
		throw new UrlPolicyError('Only standard web ports 80 and 443 are supported.');
	}

	const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
	if (!hostname || BLOCKED_HOSTS.has(hostname) || BLOCKED_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) {
		throw new UrlPolicyError('Local and internal hostnames are not supported.');
	}

	const literal = parseAddress(hostname);
	if (literal) {
		assertPublicAddress(hostname);
	} else {
		const [v4, v6] = await Promise.all([lookup(hostname, 'A'), lookup(hostname, 'AAAA')]);
		const addresses = [...v4, ...v6];
		if (addresses.length === 0) {
			throw new UrlPolicyError('The hostname does not resolve to a public address.');
		}
		for (const address of addresses) assertPublicAddress(address);
	}

	url.hash = '';
	return url.toString();
}
