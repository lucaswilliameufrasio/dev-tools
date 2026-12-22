import { readBarcodes, type ReaderOptions } from 'zxing-wasm/reader';
import { uniqueCodes, type ScannedCode } from './codes';

const LINEAR = new Set<string>(['EANUPC', 'Code128', 'Code39', 'Code93', 'Codabar', 'ITF', 'DataBar']);

// Formats people actually meet. Leaving out the rare ones avoids false
// positives, such as film edge codes "found" in ordinary photos.
const OPTIONS: ReaderOptions = {
	formats: [
		'QRCode',
		'DataMatrix',
		'Aztec',
		'PDF417',
		'EANUPC',
		'Code128',
		'Code39',
		'Code93',
		'Codabar',
		'ITF',
		'DataBar'
	],
	textMode: 'Plain'
};

export async function decodeImage(image: ImageData | Uint8Array): Promise<ScannedCode[]> {
	const results = await readBarcodes(image, OPTIONS);
	return uniqueCodes(
		results.map((result) => ({
			format: result.format,
			linear: LINEAR.has(result.symbology),
			text: result.text
		}))
	);
}
