export type ScannedCode = { format: string; linear: boolean; text: string };

export type ScanRequest = { id: number; image: ImageData };
export type ScanResponse =
	| { id: number; ok: true; codes: ScannedCode[] }
	| { id: number; ok: false };

export type CameraProblem = 'unsupported' | 'denied' | 'notFound' | 'inUse' | 'generic';

/** Names people know the formats by; anything else is shown as reported. */
const FORMAT_LABELS = new Map<string, string>([
	['QRCode', 'QR Code'],
	['QRCodeModel1', 'QR Code'],
	['QRCodeModel2', 'QR Code'],
	['MicroQRCode', 'Micro QR Code'],
	['RMQRCode', 'rMQR Code'],
	['DataMatrix', 'Data Matrix'],
	['AztecCode', 'Aztec'],
	['AztecRune', 'Aztec Rune'],
	['CompactPDF417', 'PDF417'],
	['EAN13', 'EAN-13'],
	['EAN8', 'EAN-8'],
	['UPCA', 'UPC-A'],
	['UPCE', 'UPC-E'],
	['Code128', 'Code 128'],
	['Code39', 'Code 39'],
	['Code39Std', 'Code 39'],
	['Code39Ext', 'Code 39'],
	['Code93', 'Code 93'],
	['ITF14', 'ITF-14'],
	['DataBarOmni', 'DataBar'],
	['DataBarExp', 'DataBar Expanded'],
	['DataBarLtd', 'DataBar Limited']
]);

export function formatLabel(format: string): string {
	return FORMAT_LABELS.get(format) ?? format;
}

export function codeKey(code: ScannedCode): string {
	return `${code.format}\n${code.text}`;
}

/** Drops empty reads and repeats of the same code, keeping the order found. */
export function uniqueCodes(codes: ScannedCode[]): ScannedCode[] {
	const seen = new Set<string>();
	const result: ScannedCode[] = [];
	for (const code of codes) {
		const key = codeKey(code);
		if (code.text === '' || seen.has(key)) {
			continue;
		}
		seen.add(key);
		result.push(code);
	}
	return result;
}

/**
 * Codes from a camera frame that can be trusted. Some linear formats (ITF,
 * Codabar) have no mandatory checksum, so a blurred or cropped frame can
 * produce a wrong value: they must repeat in two consecutive reads.
 */
export function confirmedCodes(previous: ScannedCode[], current: ScannedCode[]): ScannedCode[] {
	const before = new Set(previous.map(codeKey));
	return current.filter((code) => !code.linear || before.has(codeKey(code)));
}

export function cameraProblem(error: unknown): CameraProblem {
	const name = error instanceof Error ? error.name : '';
	switch (name) {
		case 'NotAllowedError':
		case 'SecurityError':
			return 'denied';
		case 'NotFoundError':
		case 'OverconstrainedError':
			return 'notFound';
		case 'NotReadableError':
		case 'AbortError':
			return 'inUse';
		default:
			return 'generic';
	}
}

/** Size that fits inside `max` on the longest side, never enlarging. */
export function fitWithin(width: number, height: number, max: number): { width: number; height: number } {
	const scale = Math.min(1, max / Math.max(width, height, 1));
	return {
		width: Math.max(1, Math.round(width * scale)),
		height: Math.max(1, Math.round(height * scale))
	};
}
