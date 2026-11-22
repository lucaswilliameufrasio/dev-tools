import { describe, expect, it } from 'vitest';
import {
	checkCutoutFile,
	checkImageSize,
	cutoutFileName,
	featherMask,
	opaqueMask,
	paintMask,
	removeEdgeBackground,
	removeSimilarRegion,
	removedPercent,
	writeComposite
} from './cutout';

function fill(width: number, height: number, red: number, green: number, blue: number, alpha = 255): Uint8ClampedArray {
	const pixels = new Uint8ClampedArray(width * height * 4);
	for (let index = 0; index < width * height; index += 1) {
		pixels[index * 4] = red;
		pixels[index * 4 + 1] = green;
		pixels[index * 4 + 2] = blue;
		pixels[index * 4 + 3] = alpha;
	}
	return pixels;
}

function paintPixel(
	pixels: Uint8ClampedArray,
	width: number,
	x: number,
	y: number,
	red: number,
	green: number,
	blue: number,
	alpha = 255
): void {
	const offset = (y * width + x) * 4;
	pixels[offset] = red;
	pixels[offset + 1] = green;
	pixels[offset + 2] = blue;
	pixels[offset + 3] = alpha;
}

function alphaAt(pixels: Uint8ClampedArray, width: number, x: number, y: number): number {
	return pixels[(y * width + x) * 4 + 3] ?? 0;
}

describe('cutout files', () => {
	it('accepts an image and rejects the rest', () => {
		expect(checkCutoutFile({ name: 'a.PNG', type: '', size: 10 })).toEqual({ ok: true });
		expect(checkCutoutFile({ name: 'a.txt', type: 'text/plain', size: 10 })).toEqual({
			ok: false,
			reason: 'not-image'
		});
		expect(checkCutoutFile({ name: 'a.png', type: 'image/png', size: 0 })).toEqual({ ok: false, reason: 'empty' });
		expect(checkCutoutFile({ name: 'a.png', type: 'image/png', size: 41 * 1024 * 1024 })).toEqual({
			ok: false,
			reason: 'too-big'
		});
	});

	it('rejects an image that is too large to hold', () => {
		expect(checkImageSize(0, 10)).toEqual({ ok: false, reason: 'unreadable' });
		expect(checkImageSize(8193, 10)).toEqual({ ok: false, reason: 'too-large' });
		expect(checkImageSize(32, 32)).toEqual({ ok: true });
	});

	it('builds a safe png name', () => {
		expect(cutoutFileName('folder/card.png')).toBe('card-cutout.png');
		expect(cutoutFileName('..')).toBe('image-cutout.png');
	});
});

describe('background and object removal', () => {
	it('removes the flat edge color and keeps a different subject', () => {
		const pixels = fill(6, 6, 255, 255, 255);
		for (let y = 2; y <= 3; y += 1) {
			for (let x = 2; x <= 3; x += 1) {
				paintPixel(pixels, 6, x, y, 200, 0, 0);
			}
		}
		const mask = removeEdgeBackground(pixels, 6, 6, 20);
		expect(pixels[0]).toBe(255);
		expect(mask[0]).toBe(0);
		expect(mask[2 * 6 + 2]).toBe(255);
		expect(removedPercent(mask)).toBeGreaterThan(50);
	});

	it('does not follow a color ramp from the edge into the subject', () => {
		const pixels = fill(5, 5, 255, 255, 255);
		paintPixel(pixels, 5, 1, 1, 245, 245, 245);
		paintPixel(pixels, 5, 2, 2, 180, 180, 180);
		const mask = removeEdgeBackground(pixels, 5, 5, 30);
		expect(mask[1 * 5 + 1]).toBe(0);
		expect(mask[2 * 5 + 2]).toBe(255);
	});

	it('keeps a subject that touches the edge when its color differs', () => {
		const pixels = fill(6, 6, 250, 250, 250);
		for (let y = 0; y < 6; y += 1) {
			paintPixel(pixels, 6, 0, y, 20, 20, 180);
		}
		const mask = removeEdgeBackground(pixels, 6, 6, 24);
		expect(mask[0]).toBe(255);
		expect(mask[3 * 6 + 3]).toBe(0);
	});

	it('removes a soft shadow on a flat background', () => {
		const pixels = fill(6, 6, 255, 255, 255);
		paintPixel(pixels, 6, 1, 0, 230, 230, 230);
		for (let y = 2; y <= 3; y += 1) {
			for (let x = 2; x <= 3; x += 1) {
				paintPixel(pixels, 6, x, y, 200, 0, 0);
			}
		}
		const mask = removeEdgeBackground(pixels, 6, 6, 48);
		expect(mask[1]).toBe(0);
		expect(mask[2 * 6 + 2]).toBe(255);
	});

	it('removes the corner color when the subject owns the border', () => {
		const pixels = fill(8, 8, 200, 20, 20);
		paintPixel(pixels, 8, 0, 0, 250, 250, 250);
		paintPixel(pixels, 8, 1, 0, 250, 250, 250);
		paintPixel(pixels, 8, 0, 1, 250, 250, 250);
		paintPixel(pixels, 8, 1, 1, 250, 250, 250);
		paintPixel(pixels, 8, 7, 0, 250, 250, 250);
		paintPixel(pixels, 8, 0, 7, 250, 250, 250);
		const mask = removeEdgeBackground(pixels, 8, 8, 20);
		expect(mask[0]).toBe(0);
		expect(mask[1]).toBe(0);
		expect(mask[7]).toBe(0);
		expect(mask[7 * 8 + 7]).toBe(255);
		expect(mask[4 * 8 + 4]).toBe(255);
	});

	it('lets a mixed edge pixel fade instead of staying fully opaque', () => {
		const pixels = fill(5, 5, 255, 255, 255);
		paintPixel(pixels, 5, 2, 2, 200, 0, 0);
		paintPixel(pixels, 5, 2, 1, 225, 225, 225);
		const mask = removeEdgeBackground(pixels, 5, 5, 30);
		expect(mask[0]).toBe(0);
		expect(mask[2 * 5 + 2]).toBe(255);
		const fringe = mask[1 * 5 + 2] ?? 0;
		expect(fringe).toBeGreaterThan(0);
		expect(fringe).toBeLessThan(255);
	});

	it('removes only the connected object that was clicked', () => {
		const pixels = fill(8, 8, 255, 255, 255);
		paintPixel(pixels, 8, 1, 1, 10, 180, 40);
		paintPixel(pixels, 8, 2, 1, 10, 180, 40);
		paintPixel(pixels, 8, 6, 6, 10, 180, 40);
		const before = opaqueMask(8, 8);
		const mask = removeSimilarRegion(pixels, 8, 8, before, 1, 1, 12);
		expect(before[1 * 8 + 1]).toBe(255);
		expect(mask[1 * 8 + 1]).toBe(0);
		expect(mask[1 * 8 + 2]).toBe(0);
		expect(mask[6 * 8 + 6]).toBe(255);
		expect(mask[0]).toBe(255);
	});

	it('ignores a click outside the picture', () => {
		const pixels = fill(2, 2, 0, 0, 0);
		const mask = opaqueMask(2, 2);
		const next = removeSimilarRegion(pixels, 2, 2, mask, 9, 9, 10);
		expect(Array.from(next)).toEqual([255, 255, 255, 255]);
	});
});

describe('brush and feather', () => {
	it('erases and restores a circle without changing the source pixels', () => {
		const pixels = fill(7, 7, 1, 2, 3);
		const mask = opaqueMask(7, 7);
		paintMask(mask, 7, 7, 3, 3, 1, 'erase');
		expect(mask[3 * 7 + 3]).toBe(0);
		expect(mask[0]).toBe(255);
		paintMask(mask, 7, 7, 3, 3, 1, 'restore');
		expect(mask[3 * 7 + 3]).toBe(255);
		expect(pixels[0]).toBe(1);
	});

	it('softens a hard edge and leaves radius 0 unchanged', () => {
		const mask = opaqueMask(6, 1);
		for (let index = 0; index < 3; index += 1) {
			mask[index] = 0;
		}
		const copy = featherMask(mask, 6, 1, 0);
		expect(Array.from(copy)).toEqual(Array.from(mask));
		const soft = featherMask(mask, 6, 1, 1);
		expect(mask[2]).toBe(0);
		expect(soft[2]).toBeGreaterThan(0);
		expect(soft[2]).toBeLessThan(255);
		expect(soft[0]).toBe(0);
		expect(soft[5]).toBe(255);
	});

	it('composites alpha from the mask', () => {
		const pixels = fill(1, 1, 9, 8, 7, 200);
		const into = new Uint8ClampedArray(4);
		writeComposite(pixels, Uint8Array.of(128), into);
		expect(Array.from(into)).toEqual([9, 8, 7, 100]);
		expect(alphaAt(pixels, 1, 0, 0)).toBe(200);
	});
});
