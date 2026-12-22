import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { beforeAll, describe, expect, it } from 'vitest';
import { prepareZXingModule as prepareReader } from 'zxing-wasm/reader';
import { prepareZXingModule as prepareWriter, writeBarcode, type WriterOptions } from 'zxing-wasm/writer';
import { decodeImage } from './decode';

const { resolve } = createRequire(import.meta.url);

function wasm(path: string): ArrayBuffer {
	return new Uint8Array(readFileSync(resolve(path))).buffer;
}

beforeAll(() => {
	prepareReader({ overrides: { wasmBinary: wasm('zxing-wasm/reader/zxing_reader.wasm') } });
	prepareWriter({ overrides: { wasmBinary: wasm('zxing-wasm/writer/zxing_writer.wasm') } });
});

async function roundTrip(text: string, format: WriterOptions['format']) {
	const { image, error } = await writeBarcode(text, { format, scale: 3 });
	expect(error).toBe('');
	if (image === null) {
		throw new Error('no image');
	}
	return decodeImage(new Uint8Array(await image.arrayBuffer()));
}

describe('decodeImage', () => {
	it.each([
		['QRCode', 'https://example.dev/olá?x=1', false],
		['DataMatrix', 'LOTE-42', false],
		['PDF417', 'documento 123', false],
		['EAN13', '7891000315507', true],
		['EAN8', '96385074', true],
		['Code128', 'PEDIDO-2026', true],
		['Code39', 'ABC-123', true],
		// Same length as the bar code of a Brazilian boleto.
		['ITF', '00190000090123456789012345678901234567890123', true]
	] as const)('reads %s', async (format, text, linear) => {
		const codes = await roundTrip(text, format);
		expect(codes).toHaveLength(1);
		expect(codes[0]).toMatchObject({ text, linear });
	});

	it('returns nothing for an image without codes', async () => {
		const blank = { data: new Uint8ClampedArray(200 * 200 * 4).fill(255), width: 200, height: 200, colorSpace: 'srgb' } as const;
		expect(await decodeImage(blank)).toEqual([]);
	});
});
