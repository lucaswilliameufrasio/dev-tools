import { luhnValid } from '#lib/tools/card/card.js';
import { validateDocument } from '#lib/tools/cpfcnpj/cpfcnpj.js';

/**
 * Patterns and key names shared by the structured walk and the plain-text scan.
 * Names in a sentence are not detected: only a key such as `name` or `email`.
 */

export type Hit = 'secret' | 'email' | 'phone' | 'ip' | 'document' | 'person' | 'identifier';

export type RedactOptions = {
	secrets: boolean;
	emails: boolean;
	phones: boolean;
	network: boolean;
	documents: boolean;
	people: boolean;
	identifiers: boolean;
	/** When set, the first CSV row names the columns and is not rewritten. */
	header: boolean;
};

export type RedactCounts = Record<Hit, number>;

export const DEFAULT_OPTIONS: RedactOptions = {
	secrets: true,
	emails: true,
	phones: true,
	network: true,
	documents: true,
	people: true,
	identifiers: false,
	header: true
};

type Vault = {
	options: RedactOptions;
	counts: RedactCounts;
	maps: Record<Hit, Map<string, string>>;
	used: Record<Hit, Set<string>>;
	serial: Record<Hit, number>;
};

type Match = {
	start: number;
	end: number;
	hit: Hit;
};

const HITS: readonly Hit[] = ['secret', 'email', 'phone', 'ip', 'document', 'person', 'identifier'];

const PRIORITY: Record<Hit, number> = {
	secret: 0,
	document: 1,
	email: 2,
	ip: 3,
	phone: 4,
	identifier: 5,
	person: 6
};

const SECRET_PARTS: readonly string[] = [
	'password',
	'passwd',
	'secret',
	'apikey',
	'apisecret',
	'accesstoken',
	'refreshtoken',
	'idtoken',
	'privatekey',
	'clientsecret',
	'authorization',
	'sessionid',
	'setcookie'
];

const SECRET_EXACT = new Set(['pwd', 'token', 'pin', 'ssn', 'cookie', 'bearer', 'cvv', 'cvc', 'credentials', 'creds']);

const PHONE_KEYS = new Set([
	'phone',
	'phones',
	'phonenumber',
	'mobile',
	'telephone',
	'tel',
	'celular',
	'whatsapp',
	'fax'
]);

const PERSON_KEYS = new Set([
	'name',
	'fullname',
	'firstname',
	'lastname',
	'givenname',
	'surname',
	'middlename'
]);

const IP_KEYS = new Set(['ip', 'ipaddress', 'remoteaddr', 'clientip', 'remoteip', 'sourceip']);

const DOCUMENT_PARTS: readonly string[] = ['cpf', 'cnpj', 'creditcard', 'cardnumber', 'documento'];

const ASSIGN =
	/(?:^|[\n;,\s])[ \t]*(?:export[ \t]+)?["']?([A-Za-z0-9_.-]+)["']?[ \t]*[:=][ \t]*(?:"([^"\n]*)"|'([^'\n]*)'|([^\s#;,"']+))/g;

const JSON_PAIR = /["']([A-Za-z0-9_. -]+)["'][ \t]*:[ \t]*["']([^"'\n]*)["']/g;

const USERINFO = /https?:\/\/[^\s/@:]+:[^\s/@]+@/g;

const QUERY = /[?&#]([A-Za-z0-9_.-]*)=("([^"&#\s]*)"|'([^'&#\s]*)'|([^&#\s]+))/g;

const PEM = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;

const JWT = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;

const AWS_KEY = /AKIA[0-9A-Z]{16}/g;

const GITHUB_TOKEN = /gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/g;

const SLACK_TOKEN = /xox[baprs]-[A-Za-z0-9-]{10,}/g;

const STRIPE_KEY = /sk_(?:live|test)_[A-Za-z0-9]{10,}/g;

const GOOGLE_KEY = /AIza[0-9A-Za-z_-]{35}/g;

const BEARER = /Bearer[ \t]+[A-Za-z0-9._~+/-]{8,}=*/g;

const EMAIL =
	/(?<![A-Za-z0-9._%+-])[A-Za-z0-9](?:[A-Za-z0-9._%+-]*[A-Za-z0-9])?@(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,}(?![A-Za-z0-9-])/g;

const IPV4 =
	/(?<![\w.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\w.])/g;

const IPV6 =
	/(?<![0-9A-Fa-f:])(?:(?:[0-9A-Fa-f]{1,4}:){7}[0-9A-Fa-f]{1,4}|(?:[0-9A-Fa-f]{1,4}:){1,7}:|(?:[0-9A-Fa-f]{1,4}:){1,6}:[0-9A-Fa-f]{1,4}|(?:[0-9A-Fa-f]{1,4}:){1,5}(?::[0-9A-Fa-f]{1,4}){1,2}|(?:[0-9A-Fa-f]{1,4}:){1,4}(?::[0-9A-Fa-f]{1,4}){1,3}|(?:[0-9A-Fa-f]{1,4}:){1,3}(?::[0-9A-Fa-f]{1,4}){1,4}|(?:[0-9A-Fa-f]{1,4}:){1,2}(?::[0-9A-Fa-f]{1,4}){1,5}|[0-9A-Fa-f]{1,4}:(?::[0-9A-Fa-f]{1,4}){1,6}|:(?::[0-9A-Fa-f]{1,4}){1,7}|::)(?![0-9A-Fa-f:])/g;

const PHONE =
	/(?<!\d)(?:\+\d{1,3}[\s.-])?(?:\(\d{2,3}\)[\s.-]?|\d{2,3}[\s.-])\d{3,5}[\s.-]\d{4}(?!\d)/g;

const CPF_MASK = /(?<!\d)\d{3}\.\d{3}\.\d{3}-\d{2}(?!\d)/g;

const CNPJ_MASK = /(?<!\d)\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}(?!\d)/g;

const RAW_CPF = /(?<!\d)\d{11}(?!\d)/g;

const FLEX_DIGITS = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g;

const UUID =
	/(?<![0-9A-Fa-f])[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[1-5][0-9A-Fa-f]{3}-[89abAB][0-9A-Fa-f]{3}-[0-9A-Fa-f]{12}(?![0-9A-Fa-f])/g;

export function emptyCounts(): RedactCounts {
	return {
		secret: 0,
		email: 0,
		phone: 0,
		ip: 0,
		document: 0,
		person: 0,
		identifier: 0
	};
}

export function totalCount(counts: RedactCounts): number {
	let total = 0;
	for (const hit of HITS) {
		total += counts[hit];
	}
	return total;
}

export function createVault(options: RedactOptions): Vault {
	return {
		options,
		counts: emptyCounts(),
		maps: {
			secret: new Map(),
			email: new Map(),
			phone: new Map(),
			ip: new Map(),
			document: new Map(),
			person: new Map(),
			identifier: new Map()
		},
		used: {
			secret: new Set(),
			email: new Set(),
			phone: new Set(),
			ip: new Set(),
			document: new Set(),
			person: new Set(),
			identifier: new Set()
		},
		serial: {
			secret: 0,
			email: 0,
			phone: 0,
			ip: 0,
			document: 0,
			person: 0,
			identifier: 0
		}
	};
}

function normalizeKey(key: string): string {
	return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function includesAny(normalized: string, parts: readonly string[]): boolean {
	for (const part of parts) {
		if (normalized.includes(part)) {
			return true;
		}
	}
	return false;
}

export function isSecretKey(key: string): boolean {
	const normalized = normalizeKey(key);
	if (SECRET_EXACT.has(normalized)) {
		return true;
	}
	if (includesAny(normalized, SECRET_PARTS)) {
		return true;
	}
	return normalized.endsWith('token') && normalized !== 'tokentype';
}

function isEmailKey(key: string): boolean {
	const normalized = normalizeKey(key);
	return normalized === 'mail' || normalized.includes('email');
}

function isPhoneKey(key: string): boolean {
	return PHONE_KEYS.has(normalizeKey(key));
}

function isIpKey(key: string): boolean {
	return IP_KEYS.has(normalizeKey(key));
}

function isDocumentKey(key: string): boolean {
	return includesAny(normalizeKey(key), DOCUMENT_PARTS);
}

function isPersonKey(key: string): boolean {
	return PERSON_KEYS.has(normalizeKey(key));
}

function isIdentifierKey(key: string): boolean {
	const normalized = normalizeKey(key);
	return normalized === 'uuid' || normalized === 'guid';
}

/** Category forced by the field name, or undefined when the value should be scanned. */
export function keyHit(key: string, options: RedactOptions): Hit | undefined {
	if (options.secrets && isSecretKey(key)) {
		return 'secret';
	}
	if (options.emails && isEmailKey(key)) {
		return 'email';
	}
	if (options.phones && isPhoneKey(key)) {
		return 'phone';
	}
	if (options.network && isIpKey(key)) {
		return 'ip';
	}
	if (options.documents && isDocumentKey(key)) {
		return 'document';
	}
	if (options.people && isPersonKey(key)) {
		return 'person';
	}
	if (options.identifiers && isIdentifierKey(key)) {
		return 'identifier';
	}
	return undefined;
}

function makePlaceholder(hit: Hit, original: string, n: number): string {
	if (hit === 'email') {
		return `user-${n}@example.com`;
	}
	if (hit === 'phone') {
		return `+1-555-${String(n).padStart(4, '0')}`;
	}
	if (hit === 'person') {
		return `Person ${n}`;
	}
	if (hit === 'document') {
		return `redacted-document-${n}`;
	}
	if (hit === 'identifier') {
		return `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
	}
	if (hit === 'ip') {
		if (original.includes(':')) {
			return `2001:db8::${n.toString(16)}`;
		}
		const index = n - 1;
		const blocks = ['192.0.2', '198.51.100', '203.0.113'];
		const block = blocks[Math.floor(index / 254) % blocks.length] ?? '192.0.2';
		const host = (index % 254) + 1;
		return `${block}.${host}`;
	}
	return `redacted-secret-${n}`;
}

export function replaceValue(vault: Vault, hit: Hit, original: string): string {
	const existing = vault.maps[hit].get(original);
	vault.counts[hit] += 1;
	if (existing !== undefined) {
		return existing;
	}
	let placeholder = '';
	let guard = 0;
	do {
		vault.serial[hit] += 1;
		placeholder = makePlaceholder(hit, original, vault.serial[hit]);
		guard += 1;
	} while ((placeholder === original || vault.used[hit].has(placeholder)) && guard < 1000);
	vault.maps[hit].set(original, placeholder);
	vault.used[hit].add(placeholder);
	return placeholder;
}

function digitsOnly(value: string): string {
	let out = '';
	for (const char of value) {
		if (char >= '0' && char <= '9') {
			out += char;
		}
	}
	return out;
}

function allSameDigits(digits: string): boolean {
	if (digits.length === 0) {
		return true;
	}
	const first = digits[0];
	for (const char of digits) {
		if (char !== first) {
			return false;
		}
	}
	return true;
}

export function looksLikeDocument(slice: string): boolean {
	const digits = digitsOnly(slice);
	if (digits.length === 11 || digits.length === 14) {
		const checked = validateDocument(digits);
		if (checked.valid) {
			return true;
		}
	}
	if (digits.length >= 13 && digits.length <= 19 && !allSameDigits(digits) && luhnValid(digits)) {
		return true;
	}
	return false;
}

function digitCount(value: string): number {
	let count = 0;
	for (const char of value) {
		if (char >= '0' && char <= '9') {
			count += 1;
		}
	}
	return count;
}

function isPhone(slice: string): boolean {
	const count = digitCount(slice);
	return count >= 10 && count <= 15;
}

function isPublicIp(slice: string): boolean {
	if (slice === '0.0.0.0' || slice === '127.0.0.1' || slice === '255.255.255.255') {
		return false;
	}
	const lower = slice.toLowerCase();
	return lower !== '::' && lower !== '::1';
}

function collect(
	pattern: RegExp,
	text: string,
	hit: Hit,
	into: Match[],
	accept: (slice: string) => boolean
): void {
	pattern.lastIndex = 0;
	let found = pattern.exec(text);
	while (found !== null) {
		const slice = found[0];
		if (slice.length > 0 && accept(slice)) {
			into.push({ start: found.index, end: found.index + slice.length, hit });
		}
		if (slice.length === 0) {
			pattern.lastIndex += 1;
		}
		found = pattern.exec(text);
	}
}

function pushValue(into: Match[], origin: number, full: string, value: string, quoted: boolean, hit: Hit): void {
	if (value.length === 0) {
		return;
	}
	const end = quoted ? origin + full.length - 1 : origin + full.length;
	const start = end - value.length;
	if (start < origin || start >= end) {
		return;
	}
	into.push({ start, end, hit });
}

function collectAssignments(text: string, vault: Vault, into: Match[]): void {
	ASSIGN.lastIndex = 0;
	let found = ASSIGN.exec(text);
	while (found !== null) {
		const key = found[1];
		const quoted = found[2] ?? found[3];
		const bare = found[4];
		const value = quoted ?? bare;
		if (key !== undefined && value !== undefined) {
			const hit = keyHit(key, vault.options);
			if (hit !== undefined) {
				pushValue(into, found.index, found[0], value, quoted !== undefined, hit);
			}
		}
		if (found[0].length === 0) {
			ASSIGN.lastIndex += 1;
		}
		found = ASSIGN.exec(text);
	}
}

function collectJsonPairs(text: string, vault: Vault, into: Match[]): void {
	JSON_PAIR.lastIndex = 0;
	let found = JSON_PAIR.exec(text);
	while (found !== null) {
		const key = found[1];
		const value = found[2];
		if (key !== undefined && value !== undefined) {
			const hit = keyHit(key, vault.options);
			if (hit !== undefined) {
				pushValue(into, found.index, found[0], value, true, hit);
			}
		}
		if (found[0].length === 0) {
			JSON_PAIR.lastIndex += 1;
		}
		found = JSON_PAIR.exec(text);
	}
}

function collectUserinfo(text: string, into: Match[]): void {
	USERINFO.lastIndex = 0;
	let found = USERINFO.exec(text);
	while (found !== null) {
		const full = found[0];
		const scheme = full.indexOf('://');
		const at = full.lastIndexOf('@');
		if (scheme >= 0 && at > scheme + 3) {
			into.push({
				start: found.index + scheme + 3,
				end: found.index + at,
				hit: 'secret'
			});
		}
		found = USERINFO.exec(text);
	}
}

function collectQuery(text: string, vault: Vault, into: Match[]): void {
	QUERY.lastIndex = 0;
	let found = QUERY.exec(text);
	while (found !== null) {
		const key = found[1];
		const quoted = found[3] ?? found[4];
		const bare = found[5];
		const value = quoted ?? bare;
		if (key !== undefined && key.length > 0 && value !== undefined) {
			const hit = keyHit(key, vault.options);
			if (hit !== undefined) {
				pushValue(into, found.index, found[0], value, quoted !== undefined, hit);
			}
		}
		if (found[0].length === 0) {
			QUERY.lastIndex += 1;
		}
		found = QUERY.exec(text);
	}
}

function findMatches(text: string, vault: Vault): Match[] {
	const into: Match[] = [];
	const options = vault.options;
	if (options.secrets) {
		collect(PEM, text, 'secret', into, () => true);
		collect(JWT, text, 'secret', into, () => true);
		collect(AWS_KEY, text, 'secret', into, () => true);
		collect(GITHUB_TOKEN, text, 'secret', into, () => true);
		collect(SLACK_TOKEN, text, 'secret', into, () => true);
		collect(STRIPE_KEY, text, 'secret', into, () => true);
		collect(GOOGLE_KEY, text, 'secret', into, () => true);
		collect(BEARER, text, 'secret', into, () => true);
		collectUserinfo(text, into);
	}
	collectAssignments(text, vault, into);
	collectJsonPairs(text, vault, into);
	collectQuery(text, vault, into);
	if (options.emails) {
		collect(EMAIL, text, 'email', into, () => true);
	}
	if (options.network) {
		collect(IPV6, text, 'ip', into, isPublicIp);
		collect(IPV4, text, 'ip', into, isPublicIp);
	}
	if (options.documents) {
		collect(CNPJ_MASK, text, 'document', into, looksLikeDocument);
		collect(CPF_MASK, text, 'document', into, looksLikeDocument);
		collect(RAW_CPF, text, 'document', into, looksLikeDocument);
		collect(FLEX_DIGITS, text, 'document', into, looksLikeDocument);
	}
	if (options.phones) {
		collect(PHONE, text, 'phone', into, isPhone);
	}
	if (options.identifiers) {
		collect(UUID, text, 'identifier', into, () => true);
	}
	into.sort((left, right) => {
		if (left.start !== right.start) {
			return left.start - right.start;
		}
		if (left.end !== right.end) {
			return right.end - left.end;
		}
		return PRIORITY[left.hit] - PRIORITY[right.hit];
	});
	const chosen: Match[] = [];
	let cursor = 0;
	for (const match of into) {
		if (match.start < cursor || match.end <= match.start) {
			continue;
		}
		chosen.push(match);
		cursor = match.end;
	}
	return chosen;
}

export function redactFreeText(text: string, vault: Vault): string {
	const matches = findMatches(text, vault);
	if (matches.length === 0) {
		return text;
	}
	let out = '';
	let cursor = 0;
	for (const match of matches) {
		out += text.slice(cursor, match.start);
		out += replaceValue(vault, match.hit, text.slice(match.start, match.end));
		cursor = match.end;
	}
	out += text.slice(cursor);
	return out;
}

export type { Vault };
