import { validateDocument } from '#lib/tools/cpfcnpj/cpfcnpj.js';
import { describe, expect, it } from 'vitest';
import { DEFAULT_OPTIONS, MAX_REDACT_CHARS, redact, resolveFormat, type RedactOptions, type RedactResult } from './redact';

const CPF = '529.982.247-25';
const CNPJ = '11.222.333/0001-81';
const CARD = '4242424242424242';
const UUID = '550e8400-e29b-41d4-a716-446655440000';

function options(patch: Partial<RedactOptions> = {}): RedactOptions {
	return { ...DEFAULT_OPTIONS, ...patch };
}

function ok(result: RedactResult): string {
	if (!result.ok) {
		throw new Error(`expected ok, got ${result.kind}: ${result.message ?? ''}`);
	}
	return result.output;
}

describe('redact fixtures', () => {
	it('uses a valid CPF and CNPJ', () => {
		expect(validateDocument(CPF).valid).toBe(true);
		expect(validateDocument(CNPJ).valid).toBe(true);
	});
});

describe('redact', () => {
	it('replaces JSON secrets and keeps the same email stable', () => {
		const output = ok(
			redact(
				'{"name":"Ada Lovelace","email":"ada@example.com","alt":"ada@example.com","password":"hunter2","ip":"198.51.100.23","note":"ping 127.0.0.1","id":7}',
				'json',
				DEFAULT_OPTIONS
			)
		);
		expect(output).not.toContain('hunter2');
		expect(output).not.toContain('ada@example.com');
		expect(output).not.toContain('Ada Lovelace');
		expect(output).not.toContain('198.51.100.23');
		expect(output).toContain('127.0.0.1');
		expect(output).toContain('"id": 7');
		expect(output.match(/user-1@example\.com/g)?.length).toBe(2);
		expect(output).toContain('Person 1');
		expect(output).toContain('redacted-secret-1');
		expect(output).toContain('192.0.2.1');
	});

	it('keeps a password when secrets are off', () => {
		const output = ok(
			redact('{"password":"hunter2","email":"ada@example.com"}', 'json', options({ secrets: false }))
		);
		expect(output).toContain('hunter2');
		expect(output).toContain('user-1@example.com');
	});

	it('hides every leaf under a credentials object', () => {
		const output = ok(
			redact('{"credentials":{"user":"ada","password":"hunter2"}}', 'json', DEFAULT_OPTIONS)
		);
		expect(output).not.toContain('ada');
		expect(output).not.toContain('hunter2');
		expect(output).toContain('redacted-secret-1');
		expect(output).toContain('redacted-secret-2');
	});

	it('redacts a list of emails from the key', () => {
		const output = ok(redact('{"emails":["ada@example.com","bea@example.com"]}', 'json', DEFAULT_OPTIONS));
		expect(output).toContain('user-1@example.com');
		expect(output).toContain('user-2@example.com');
	});

	it('rejects invalid JSON instead of scanning it as text', () => {
		const result = redact('{"password":"hunter2"', 'json', DEFAULT_OPTIONS);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.kind).toBe('parse');
		}
	});

	it('rejects an empty payload and a payload over the cap', () => {
		const empty = redact('   ', 'auto', DEFAULT_OPTIONS);
		expect(empty.ok).toBe(false);
		if (!empty.ok) {
			expect(empty.kind).toBe('empty');
		}
		const huge = redact('a'.repeat(MAX_REDACT_CHARS + 1), 'text', DEFAULT_OPTIONS);
		expect(huge.ok).toBe(false);
		if (!huge.ok) {
			expect(huge.kind).toBe('too-big');
		}
	});

	it('redacts each JSONL record and reports the bad line', () => {
		const output = ok(
			redact('{"email":"ada@example.com"}\n{"email":"bea@example.com"}\n', 'jsonl', DEFAULT_OPTIONS)
		);
		expect(output).toContain('user-1@example.com');
		expect(output).toContain('user-2@example.com');
		const broken = redact('{"email":"ada@example.com"}\nnot-json\n', 'jsonl', DEFAULT_OPTIONS);
		expect(broken.ok).toBe(false);
		if (!broken.ok) {
			expect(broken.kind).toBe('parse');
			expect(broken.line).toBe(2);
		}
	});

	it('rewrites nested YAML and refuses two documents', () => {
		const output = ok(
			redact('user:\n  email: ada@example.com\n  password: hunter2\n', 'yaml', DEFAULT_OPTIONS)
		);
		expect(output).toContain('user-1@example.com');
		expect(output).toContain('redacted-secret-1');
		expect(output).not.toContain('hunter2');
		const headed = ok(redact('---\nemail: ada@example.com\n', 'yaml', DEFAULT_OPTIONS));
		expect(headed).toContain('user-1@example.com');
		const multi = redact('a: 1\n---\nb: 2\n', 'yaml', DEFAULT_OPTIONS);
		expect(multi.ok).toBe(false);
		if (!multi.ok) {
			expect(multi.kind).toBe('multi');
		}
	});

	it('rewrites a TOML table and rejects a value that is not a table', () => {
		const output = ok(redact('email = "ada@example.com"\npassword = "hunter2"\n', 'toml', DEFAULT_OPTIONS));
		expect(output).toContain('user-1@example.com');
		expect(output).not.toContain('hunter2');
		const root = redact('1\n', 'toml', DEFAULT_OPTIONS);
		expect(root.ok).toBe(false);
		if (!root.ok) {
			expect(root.kind === 'toml-root' || root.kind === 'parse').toBe(true);
		}
	});

	it('uses the CSV header to hide a password column and still scans cells', () => {
		const output = ok(
			redact(`email,password,note\nada@example.com,hunter2,ping 127.0.0.1\n`, 'csv', DEFAULT_OPTIONS)
		);
		expect(output.split('\n')[0]).toBe('email,password,note');
		expect(output).toContain('user-1@example.com');
		expect(output).not.toContain('hunter2');
		expect(output).toContain('127.0.0.1');
		const noHeader = ok(
			redact('password,ok\nhunter2,yes\n', 'csv', options({ header: false }))
		);
		expect(noHeader).toContain('hunter2');
	});

	it('scans a log, an env file and a URL without touching loopback or dates', () => {
		const log = ok(
			redact(
				'2024-11-15 login ada@example.com ip=198.51.100.23 password=hunter2 token_type=Bearer',
				'text',
				DEFAULT_OPTIONS
			)
		);
		expect(log).toContain('2024-11-15');
		expect(log).toContain('user-1@example.com');
		expect(log).toContain('192.0.2.1');
		expect(log).toContain('password=redacted-secret-1');
		expect(log).toContain('token_type=Bearer');
		expect(log).not.toContain('hunter2');
		expect(log).not.toContain('198.51.100.23');

		const env = ok(redact('export API_KEY=abcd1234\n', 'text', DEFAULT_OPTIONS));
		expect(env).toBe('export API_KEY=redacted-secret-1\n');

		const url = ok(redact('https://ada:hunter2@example.com/path', 'text', DEFAULT_OPTIONS));
		expect(url).not.toContain('hunter2');
		expect(url).toContain('redacted-secret-1@example.com');
	});

	it('hides documents, phones, tokens and a private key', () => {
		const output = ok(
			redact(
				`cpf ${CPF} cnpj ${CNPJ} card ${CARD} phone +55 11 98888-7777 jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.signaturevalue key AKIAIOSFODNN7EXAMPLE\n-----BEGIN PRIVATE KEY-----\nSUPERSECRET\n-----END PRIVATE KEY-----\n`,
				'text',
				DEFAULT_OPTIONS
			)
		);
		expect(output).not.toContain('529.982.247-25');
		expect(output).not.toContain(CNPJ);
		expect(output).not.toContain(CARD);
		expect(output).not.toContain('98888-7777');
		expect(output).not.toContain('eyJhbGciOiJIUzI1NiJ9');
		expect(output).not.toContain('AKIAIOSFODNN7EXAMPLE');
		expect(output).not.toContain('SUPERSECRET');
		expect(output).toContain('+1-555-0001');
		expect(output).toContain('redacted-document-1');
	});

	it('leaves an invalid CPF, a non-Luhn number and a short version alone', () => {
		const output = ok(
			redact('111.111.111-11 4242424242424243 version 1.2.3 loopback 127.0.0.1', 'text', DEFAULT_OPTIONS)
		);
		expect(output).toContain('111.111.111-11');
		expect(output).toContain('4242424242424243');
		expect(output).toContain('version 1.2.3');
		expect(output).toContain('127.0.0.1');
	});

	it('redacts UUIDs only when identifiers are on', () => {
		const kept = ok(redact(UUID, 'text', DEFAULT_OPTIONS));
		expect(kept).toBe(UUID);
		const hidden = ok(redact(UUID, 'text', options({ identifiers: true })));
		expect(hidden).toBe('00000000-0000-4000-8000-000000000001');
		expect(hidden).not.toBe(UUID);
	});

	it('detects JSON, JSONL and an extension', () => {
		expect(resolveFormat('{"a":1}', 'auto')).toBe('json');
		expect(resolveFormat('{"a":1}\n{"a":2}\n', 'auto')).toBe('jsonl');
		expect(resolveFormat('email: ada@example.com\n', 'auto', 'notes.yaml')).toBe('yaml');
		expect(resolveFormat('password=hunter2\n', 'auto', '.env')).toBe('text');
		expect(resolveFormat('{"password":"hunter2"}', 'text')).toBe('text');
		const forced = ok(redact('{"password":"hunter2"}', 'text', DEFAULT_OPTIONS));
		expect(forced).toContain('redacted-secret-1');
		expect(forced).not.toContain('hunter2');
	});
});
