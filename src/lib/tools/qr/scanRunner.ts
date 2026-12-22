import type { ScannedCode, ScanResponse } from './codes';

export type ScanOutcome = { ok: true; codes: ScannedCode[] } | { ok: false };

export type Scanner = {
	/** Reads the codes in an image. The pixel buffer is handed to the worker. */
	scan: (image: ImageData) => Promise<ScanOutcome>;
	close: () => void;
};

/** Keeps one worker alive so camera frames do not pay the start-up cost. */
export function createScanner(): Scanner {
	const worker = new Worker(new URL('./scan.worker.ts', import.meta.url), { type: 'module' });
	const pending = new Map<number, (outcome: ScanOutcome) => void>();
	let nextId = 0;
	let usable = true;

	function close(): void {
		usable = false;
		worker.terminate();
		for (const resolve of pending.values()) {
			resolve({ ok: false });
		}
		pending.clear();
	}

	worker.onmessage = (event: MessageEvent<ScanResponse>) => {
		const response = event.data;
		const resolve = pending.get(response.id);
		pending.delete(response.id);
		if (resolve !== undefined) {
			resolve(response.ok ? { ok: true, codes: response.codes } : { ok: false });
		}
	};
	worker.onerror = close;

	return {
		scan: (image) => {
			if (!usable) {
				return Promise.resolve({ ok: false });
			}
			nextId += 1;
			const id = nextId;
			return new Promise((resolve) => {
				pending.set(id, resolve);
				worker.postMessage({ id, image }, [image.data.buffer]);
			});
		},
		close
	};
}
