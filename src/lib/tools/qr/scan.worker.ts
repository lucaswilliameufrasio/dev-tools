import { prepareZXingModule } from 'zxing-wasm/reader';
import wasmUrl from 'zxing-wasm/reader/zxing_reader.wasm?url';
import type { ScanRequest, ScanResponse } from './codes';
import { decodeImage } from './decode';

// The library downloads its WebAssembly from a CDN by default. Serve our own
// copy: nothing may be requested from another origin, and it works offline.
prepareZXingModule({ overrides: { locateFile: () => wasmUrl } });

async function respond(request: ScanRequest): Promise<ScanResponse> {
	try {
		return { id: request.id, ok: true, codes: await decodeImage(request.image) };
	} catch {
		return { id: request.id, ok: false };
	}
}

self.onmessage = (event: MessageEvent<ScanRequest>) => {
	void respond(event.data).then((response) => {
		self.postMessage(response);
	});
};
