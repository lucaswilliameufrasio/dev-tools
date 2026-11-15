import { detectDelimiter, parseCsv, stringifyCsv, type Eol } from '#lib/tools/dataformat/csv.js';
import { parse as parseToml, stringify as stringifyToml, TomlError } from 'smol-toml';
import { parse as parseYaml, stringify as stringifyYaml, YAMLParseError } from 'yaml';
import {
	createVault,
	keyHit,
	looksLikeDocument,
	redactFreeText,
	replaceValue,
	type Hit,
	type RedactCounts,
	type RedactOptions,
	type Vault
} from './patterns';

/**
 * Anonymize JSON, JSONL, YAML, TOML, CSV and plain text in the page.
 *
 * Nothing is uploaded. Structured formats are parsed and written back, so
 * comments and the original spacing disappear. The same original value always
 * becomes the same placeholder in one run, which keeps repeated ids comparable.
 *
 * Plain text (logs, .env) is a scanner: common patterns and sensitive
 * `key=value` pairs. It does not guess people's names in a sentence. A broken
 * structured file is an error and is not scanned as text, so a half-parsed
 * secret cannot look successfully hidden.
 *
 * Placeholders use reserved examples (example.com, 192.0.2.0/24, 198.51.100.0/24,
 * 203.0.113.0/24, 2001:db8::/32). They are not secrets. Loopback addresses
 * 127.0.0.1 and ::1 are left alone. Four numeric labels (1.2.3.4) are treated
 * as IPv4; turn network off to keep version numbers like that.
 *
 * YAML and TOML use the parsers the converter already depends on. They load
 * only with this page. The cap is 1 MiB so a pasted log cannot freeze the tab.
 *
 * Revisit if the YAML or TOML chunk makes this route too heavy: text scanning
 * alone would still cover logs, at the cost of nested keys.
 */

export type { RedactCounts, RedactOptions } from './patterns';
export { DEFAULT_OPTIONS, totalCount } from './patterns';

export const MAX_REDACT_BYTES = 1024 * 1024;
export const MAX_REDACT_CHARS = MAX_REDACT_BYTES;

export type RedactFormat = 'auto' | 'json' | 'jsonl' | 'yaml' | 'toml' | 'csv' | 'text';
export type ResolvedFormat = Exclude<RedactFormat, 'auto'>;

export const REDACT_FORMATS: readonly RedactFormat[] = [
	'auto',
	'json',
	'jsonl',
	'yaml',
	'toml',
	'csv',
	'text'
];

export type RedactFailureKind = 'empty' | 'too-big' | 'parse' | 'multi' | 'toml-root' | 'unsupported';

export type RedactResult =
	| {
			ok: true;
			output: string;
			format: ResolvedFormat;
			counts: RedactCounts;
	  }
	| {
			ok: false;
			kind: RedactFailureKind;
			format: ResolvedFormat | undefined;
			message: string | undefined;
			line: number | undefined;
			column: number | undefined;
	  };

function failure(
	kind: RedactFailureKind,
	format: ResolvedFormat | undefined,
	message?: string,
	line?: number,
	column?: number
): RedactResult {
	return {
		ok: false,
		kind,
		format,
		message,
		line,
		column
	};
}

function success(output: string, format: ResolvedFormat, counts: RedactCounts): RedactResult {
	return { ok: true, output, format, counts };
}

function fileExtension(fileName: string | undefined): string | undefined {
	if (fileName === undefined || fileName === '') {
		return undefined;
	}
	const slash = Math.max(fileName.lastIndexOf('/'), fileName.lastIndexOf('\\'));
	const base = fileName.slice(slash + 1);
	if (base === '.env' || base.startsWith('.env.') || base.endsWith('.env')) {
		return 'env';
	}
	const dot = base.lastIndexOf('.');
	if (dot <= 0 || dot === base.length - 1) {
		return undefined;
	}
	return base.slice(dot + 1).toLowerCase();
}

function formatFromExtension(extension: string | undefined): ResolvedFormat | undefined {
	if (extension === 'json') {
		return 'json';
	}
	if (extension === 'jsonl' || extension === 'ndjson') {
		return 'jsonl';
	}
	if (extension === 'yaml' || extension === 'yml') {
		return 'yaml';
	}
	if (extension === 'toml') {
		return 'toml';
	}
	if (extension === 'csv' || extension === 'tsv') {
		return 'csv';
	}
	if (extension === 'txt' || extension === 'log' || extension === 'env' || extension === 'text') {
		return 'text';
	}
	return undefined;
}

function looksLikeJsonl(text: string): boolean {
	let jsonLines = 0;
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed === '') {
			continue;
		}
		if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
			return false;
		}
		jsonLines += 1;
	}
	return jsonLines >= 2;
}

export function resolveFormat(
	text: string,
	format: RedactFormat,
	fileName?: string
): ResolvedFormat {
	if (format !== 'auto') {
		return format;
	}
	const fromName = formatFromExtension(fileExtension(fileName));
	if (fromName !== undefined) {
		return fromName;
	}
	if (looksLikeJsonl(text)) {
		return 'jsonl';
	}
	const trimmed = text.trim();
	if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
		return 'json';
	}
	return 'text';
}

function offsetToLineColumn(text: string, offset: number): { line: number; column: number } {
	let line = 1;
	let column = 1;
	const end = Math.min(offset, text.length);
	for (let index = 0; index < end; index += 1) {
		if (text[index] === '\n') {
			line += 1;
			column = 1;
		} else {
			column += 1;
		}
	}
	return { line, column };
}

function jsonErrorLocation(
	text: string,
	message: string
): { line: number | undefined; column: number | undefined } {
	const position = /position (\d+)/.exec(message);
	if (position?.[1] !== undefined) {
		const where = offsetToLineColumn(text, Number(position[1]));
		return where;
	}
	const lineColumn = /line (\d+) column (\d+)/.exec(message);
	if (lineColumn?.[1] !== undefined && lineColumn[2] !== undefined) {
		return { line: Number(lineColumn[1]), column: Number(lineColumn[2]) };
	}
	return { line: undefined, column: undefined };
}

function parseJsonValue(text: string): { ok: true; value: unknown } | { ok: false; message: string; line?: number; column?: number } {
	try {
		return { ok: true, value: JSON.parse(text) };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const where = jsonErrorLocation(text, message);
		return { ok: false, message: message.split('\n')[0] ?? message, ...where };
	}
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return false;
	}
	if (value instanceof Date) {
		return false;
	}
	return true;
}

function redactNumber(value: number, vault: Vault): number | string {
	if (!vault.options.documents || !Number.isSafeInteger(value) || value < 0) {
		return value;
	}
	const digits = String(value);
	if (!looksLikeDocument(digits)) {
		return value;
	}
	return replaceValue(vault, 'document', digits);
}

function walk(value: unknown, key: string | undefined, forced: Hit | undefined, vault: Vault): unknown {
	const hit = forced ?? (key === undefined ? undefined : keyHit(key, vault.options));
	if (typeof value === 'string') {
		if (hit !== undefined) {
			return replaceValue(vault, hit, value);
		}
		return redactFreeText(value, vault);
	}
	if (typeof value === 'number') {
		if (!Number.isFinite(value)) {
			return value;
		}
		if (hit !== undefined) {
			return replaceValue(vault, hit, String(value));
		}
		return redactNumber(value, vault);
	}
	if (typeof value === 'boolean') {
		if (hit === 'secret') {
			return replaceValue(vault, 'secret', value ? 'true' : 'false');
		}
		return value;
	}
	if (value === null || value === undefined) {
		return value;
	}
	if (Array.isArray(value)) {
		const next: unknown[] = [];
		for (const item of value) {
			next.push(walk(item, undefined, hit, vault));
		}
		return next;
	}
	if (isPlainRecord(value)) {
		const next: Record<string, unknown> = {};
		for (const childKey of Object.keys(value)) {
			next[childKey] = walk(value[childKey], childKey, hit, vault);
		}
		return next;
	}
	return value;
}

function hasMultipleYamlDocuments(text: string): boolean {
	let markers = 0;
	let contentBeforeMarker = false;
	let contentAfterMarker = false;
	let seenMarker = false;
	for (const line of text.split(/\r?\n/)) {
		if (line === '---') {
			markers += 1;
			seenMarker = true;
			continue;
		}
		if (line.trim() === '') {
			continue;
		}
		if (!seenMarker) {
			contentBeforeMarker = true;
		} else {
			contentAfterMarker = true;
		}
	}
	if (markers >= 2) {
		return true;
	}
	return markers === 1 && contentBeforeMarker && contentAfterMarker;
}

function redactStructured(value: unknown, vault: Vault): unknown {
	return walk(value, undefined, undefined, vault);
}

function newlineOf(text: string): Eol {
	if (text.includes('\r\n')) {
		return 'crlf';
	}
	return 'lf';
}

function splitLines(text: string): string[] {
	return text.split(/\r?\n/);
}

function redactJson(text: string, vault: Vault): RedactResult {
	const parsed = parseJsonValue(text);
	if (!parsed.ok) {
		return failure('parse', 'json', parsed.message, parsed.line, parsed.column);
	}
	const output = JSON.stringify(redactStructured(parsed.value, vault), undefined, 2);
	if (output === undefined) {
		return failure('unsupported', 'json', 'This value cannot be written as JSON.');
	}
	return success(output, 'json', vault.counts);
}

function redactJsonl(text: string, vault: Vault): RedactResult {
	const lines = splitLines(text);
	const out: string[] = [];
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index] ?? '';
		if (line.trim() === '') {
			out.push(line);
			continue;
		}
		const parsed = parseJsonValue(line);
		if (!parsed.ok) {
			return failure('parse', 'jsonl', parsed.message, index + 1, parsed.column);
		}
		const output = JSON.stringify(redactStructured(parsed.value, vault));
		if (output === undefined) {
			return failure('unsupported', 'jsonl', 'This value cannot be written as JSON.', index + 1);
		}
		out.push(output);
	}
	return success(out.join(text.includes('\r\n') ? '\r\n' : '\n'), 'jsonl', vault.counts);
}

function redactYaml(text: string, vault: Vault): RedactResult {
	if (hasMultipleYamlDocuments(text)) {
		return failure('multi', 'yaml');
	}
	try {
		const value = parseYaml(text);
		if (value === undefined) {
			return failure('empty', 'yaml');
		}
		const output = stringifyYaml(redactStructured(value, vault), { indent: 2 }).trimEnd();
		return success(output, 'yaml', vault.counts);
	} catch (error) {
		if (error instanceof YAMLParseError) {
			const first = error.linePos?.[0];
			const message = error.message.split('\n')[0] ?? error.message;
			return failure('parse', 'yaml', message, first?.line, first?.col);
		}
		const message = error instanceof Error ? error.message : String(error);
		return failure('unsupported', 'yaml', message.split('\n')[0] ?? message);
	}
}

function redactToml(text: string, vault: Vault): RedactResult {
	try {
		const value: unknown = parseToml(text);
		if (!isPlainRecord(value)) {
			return failure('toml-root', 'toml');
		}
		const walked = redactStructured(value, vault);
		if (!isPlainRecord(walked)) {
			return failure('toml-root', 'toml');
		}
		const output = stringifyToml(walked);
		return success(output, 'toml', vault.counts);
	} catch (error) {
		if (error instanceof TomlError) {
			const message = error.message.split('\n')[0] ?? error.message;
			return failure('parse', 'toml', message, error.line, error.column);
		}
		const message = error instanceof Error ? error.message : String(error);
		return failure('parse', 'toml', message.split('\n')[0] ?? message);
	}
}

function redactCsv(text: string, vault: Vault): RedactResult {
	const delimiter = detectDelimiter(text);
	const parsed = parseCsv(text, delimiter);
	if (!parsed.ok) {
		return failure('parse', 'csv', parsed.message, parsed.line, parsed.column);
	}
	if (parsed.rows.length === 0) {
		return failure('empty', 'csv');
	}
	const columnHits: (Hit | undefined)[] = [];
	if (vault.options.header) {
		const header = parsed.rows[0] ?? [];
		for (const cell of header) {
			columnHits.push(keyHit(cell, vault.options));
		}
	}
	const out: string[][] = [];
	for (let rowIndex = 0; rowIndex < parsed.rows.length; rowIndex += 1) {
		const row = parsed.rows[rowIndex] ?? [];
		const next: string[] = [];
		const isHeader = vault.options.header && rowIndex === 0;
		for (let column = 0; column < row.length; column += 1) {
			const cell = row[column] ?? '';
			if (isHeader) {
				next.push(cell);
				continue;
			}
			const forced = columnHits[column];
			if (forced !== undefined && cell !== '') {
				next.push(replaceValue(vault, forced, cell));
			} else {
				next.push(redactFreeText(cell, vault));
			}
		}
		out.push(next);
	}
	return success(stringifyCsv(out, delimiter, newlineOf(text)), 'csv', vault.counts);
}

export function redact(
	text: string,
	format: RedactFormat,
	options: RedactOptions,
	fileName?: string
): RedactResult {
	if (text.length > MAX_REDACT_CHARS) {
		return failure('too-big', undefined);
	}
	const source = text.replace(/^\uFEFF/, '');
	if (source.trim() === '') {
		return failure('empty', undefined);
	}
	const resolved = resolveFormat(source, format, fileName);
	const vault = createVault(options);
	if (resolved === 'json') {
		return redactJson(source, vault);
	}
	if (resolved === 'jsonl') {
		return redactJsonl(source, vault);
	}
	if (resolved === 'yaml') {
		return redactYaml(source, vault);
	}
	if (resolved === 'toml') {
		return redactToml(source, vault);
	}
	if (resolved === 'csv') {
		return redactCsv(source, vault);
	}
	return success(redactFreeText(source, vault), 'text', vault.counts);
}
