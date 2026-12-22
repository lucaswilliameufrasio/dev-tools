import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScanRequest, ScanResponse } from './codes';
import { createScanner } from './scanRunner';

class FakeWorker {
	static last: FakeWorker;
	onmessage: (event: { data: ScanResponse }) => void = () => {};
	onerror: () => void = () => {};
	sent: ScanRequest[] = [];
	terminated = false;
	failToPost = false;

	constructor() {
		FakeWorker.last = this;
	}

	postMessage(request: ScanRequest): void {
		if (this.failToPost) {
			throw new Error('cannot clone');
		}
		this.sent.push(request);
	}

	terminate(): void {
		this.terminated = true;
	}
}

function image(): ImageData {
	return { data: new Uint8ClampedArray(4), width: 1, height: 1, colorSpace: 'srgb' };
}

const code = { format: 'QRCode', linear: false, text: 'a' };

describe('createScanner', () => {
	beforeEach(() => {
		vi.stubGlobal('Worker', FakeWorker);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('matches answers to requests even out of order and ignores unknown ones', async () => {
		const scanner = createScanner();
		const first = scanner.scan(image());
		const second = scanner.scan(image());
		FakeWorker.last.onmessage({ data: { id: 99, ok: true, codes: [] } });
		FakeWorker.last.onmessage({ data: { id: 2, ok: true, codes: [code] } });
		FakeWorker.last.onmessage({ data: { id: 1, ok: false } });
		expect(await first).toEqual({ ok: false });
		expect(await second).toEqual({ ok: true, codes: [code] });
	});

	it('settles pending reads when the worker dies and refuses new ones', async () => {
		const scanner = createScanner();
		const pending = scanner.scan(image());
		FakeWorker.last.onerror();
		expect(await pending).toEqual({ ok: false });
		expect(FakeWorker.last.terminated).toBe(true);
		expect(await scanner.scan(image())).toEqual({ ok: false });
		expect(FakeWorker.last.sent).toHaveLength(1);
	});

	it('settles pending reads on close', async () => {
		const scanner = createScanner();
		const pending = scanner.scan(image());
		scanner.close();
		expect(await pending).toEqual({ ok: false });
	});

	it('rejects a read that cannot be sent', async () => {
		const scanner = createScanner();
		FakeWorker.last.failToPost = true;
		await expect(scanner.scan(image())).rejects.toThrow('cannot clone');
	});
});
