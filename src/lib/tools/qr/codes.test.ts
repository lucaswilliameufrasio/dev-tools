import { describe, expect, it } from 'vitest';
import { cameraProblem, confirmedCodes, fitWithin, formatLabel, uniqueCodes } from './codes';

const qr = { format: 'QRCode', linear: false, text: 'a' };
const itf = { format: 'ITF', linear: true, text: '1234' };

describe('scanned codes', () => {
	it('labels known formats and falls back to the reported name', () => {
		expect(formatLabel('EAN13')).toBe('EAN-13');
		expect(formatLabel('PDF417')).toBe('PDF417');
	});

	it('drops repeats and empty reads', () => {
		expect(uniqueCodes([qr, itf, { ...qr }, { ...qr, text: '' }])).toEqual([qr, itf]);
	});

	it('accepts 2D codes at once and linear ones only when repeated', () => {
		expect(confirmedCodes([], [qr, itf])).toEqual([qr]);
		expect(confirmedCodes([itf], [itf])).toEqual([itf]);
		expect(confirmedCodes([{ ...itf, text: '12' }], [itf])).toEqual([]);
	});
});

describe('camera helpers', () => {
	it('maps browser errors to a message', () => {
		expect(cameraProblem(new DOMException('', 'NotAllowedError'))).toBe('denied');
		expect(cameraProblem(new DOMException('', 'NotFoundError'))).toBe('notFound');
		expect(cameraProblem(new DOMException('', 'NotReadableError'))).toBe('inUse');
		expect(cameraProblem('x')).toBe('generic');
	});

	it('fits large frames and never enlarges', () => {
		expect(fitWithin(4000, 3000, 2000)).toEqual({ width: 2000, height: 1500 });
		expect(fitWithin(640, 480, 1920)).toEqual({ width: 640, height: 480 });
		expect(fitWithin(0, 0, 1920)).toEqual({ width: 1, height: 1 });
	});
});
