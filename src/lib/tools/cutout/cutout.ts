/**
 * Local cutout. A neural model would need a downloaded network, which this
 * site cannot do: nothing is allowed to leave the origin, and a model would
 * also land in the precache. The cut is a color flood instead.
 *
 * Background: pixels connected to the edges whose color stays close to one
 * reference. The reference is the edge color when the corners agree with it.
 * When the subject owns the border but the same other color sits in at least
 * three corners, that corner color is the background instead. Object: the same
 * flood from a click. Both are reliable on flat color and weak on hair, glass
 * and clutter, so the brush can erase or restore pixels on top of the mask.
 */

export const MAX_FILE_BYTES = 40 * 1024 * 1024;
export const MAX_DIMENSION = 8192;
export const MAX_PIXELS = 4096 * 4096;
export const MIN_TOLERANCE = 0;
export const DEFAULT_TOLERANCE = 48;
export const MAX_TOLERANCE = 160;
export const MAX_FEATHER = 16;
export const DEFAULT_FEATHER = 1;
export const MIN_BRUSH = 1;
export const MAX_BRUSH = 80;
export const DEFAULT_BRUSH = 18;

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif', 'svg', 'ico']);

export type FileRejectReason = 'not-image' | 'empty' | 'too-big';
export type SizeRejectReason = 'too-large' | 'unreadable';
export type BrushMode = 'erase' | 'restore';

export function looksLikeImage(file: { name: string; type: string }): boolean {
	const type = file.type.toLowerCase();
	if (type.startsWith('image/')) {
		return true;
	}
	const leaf = file.name.toLowerCase().split(/[/\\]/).pop() ?? '';
	const dot = leaf.lastIndexOf('.');
	if (dot < 0) {
		return false;
	}
	return IMAGE_EXTENSIONS.has(leaf.slice(dot + 1));
}

export function checkCutoutFile(file: { name: string; type: string; size: number }):
	| { ok: true }
	| { ok: false; reason: FileRejectReason } {
	if (!looksLikeImage(file)) {
		return { ok: false, reason: 'not-image' };
	}
	if (!Number.isFinite(file.size) || file.size <= 0) {
		return { ok: false, reason: 'empty' };
	}
	if (file.size > MAX_FILE_BYTES) {
		return { ok: false, reason: 'too-big' };
	}
	return { ok: true };
}

export function checkImageSize(width: number, height: number):
	| { ok: true }
	| { ok: false; reason: SizeRejectReason } {
	if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) {
		return { ok: false, reason: 'unreadable' };
	}
	if (width > MAX_DIMENSION || height > MAX_DIMENSION || width * height > MAX_PIXELS) {
		return { ok: false, reason: 'too-large' };
	}
	return { ok: true };
}

export function clampTolerance(value: number): number {
	if (!Number.isFinite(value)) {
		return DEFAULT_TOLERANCE;
	}
	const rounded = Math.round(value);
	if (rounded < MIN_TOLERANCE) {
		return MIN_TOLERANCE;
	}
	if (rounded > MAX_TOLERANCE) {
		return MAX_TOLERANCE;
	}
	return rounded;
}

export function clampFeather(value: number): number {
	if (!Number.isFinite(value)) {
		return DEFAULT_FEATHER;
	}
	const rounded = Math.round(value);
	if (rounded < 0) {
		return 0;
	}
	if (rounded > MAX_FEATHER) {
		return MAX_FEATHER;
	}
	return rounded;
}

export function clampBrush(value: number): number {
	if (!Number.isFinite(value)) {
		return DEFAULT_BRUSH;
	}
	const rounded = Math.round(value);
	if (rounded < MIN_BRUSH) {
		return MIN_BRUSH;
	}
	if (rounded > MAX_BRUSH) {
		return MAX_BRUSH;
	}
	return rounded;
}

export function opaqueMask(width: number, height: number): Uint8Array {
	const mask = new Uint8Array(Math.max(0, width) * Math.max(0, height));
	mask.fill(255);
	return mask;
}

function medianFromHistogram(histogram: Uint32Array, total: number): number {
	if (total <= 0) {
		return 0;
	}
	const mid = Math.floor((total - 1) / 2);
	let seen = 0;
	for (let value = 0; value < histogram.length; value += 1) {
		seen += histogram[value] ?? 0;
		if (seen > mid) {
			return value;
		}
	}
	return 0;
}

/** Median RGB of the opaque edge. Fully transparent edge pixels are ignored. */
export function edgeReference(pixels: Uint8ClampedArray, width: number, height: number): { r: number; g: number; b: number } {
	const red = new Uint32Array(256);
	const green = new Uint32Array(256);
	const blue = new Uint32Array(256);
	let total = 0;
	const add = (x: number, y: number) => {
		const offset = (y * width + x) * 4;
		if ((pixels[offset + 3] ?? 0) < 8) {
			return;
		}
		red[pixels[offset] ?? 0] += 1;
		green[pixels[offset + 1] ?? 0] += 1;
		blue[pixels[offset + 2] ?? 0] += 1;
		total += 1;
	};
	if (width > 0 && height > 0) {
		for (let x = 0; x < width; x += 1) {
			add(x, 0);
			if (height > 1) {
				add(x, height - 1);
			}
		}
		for (let y = 1; y < height - 1; y += 1) {
			add(0, y);
			if (width > 1) {
				add(width - 1, y);
			}
		}
	}
	return {
		r: medianFromHistogram(red, total),
		g: medianFromHistogram(green, total),
		b: medianFromHistogram(blue, total)
	};
}

type Rgb = { r: number; g: number; b: number };
type Cluster = { r: number; g: number; b: number; count: number };

function distanceSquared(left: Rgb, right: Rgb): number {
	const dr = left.r - right.r;
	const dg = left.g - right.g;
	const db = left.b - right.b;
	return dr * dr + dg * dg + db * db;
}

function medianRegion(
	pixels: Uint8ClampedArray,
	width: number,
	height: number,
	x0: number,
	y0: number,
	x1: number,
	y1: number
): Rgb | undefined {
	const red = new Uint32Array(256);
	const green = new Uint32Array(256);
	const blue = new Uint32Array(256);
	let total = 0;
	const left = Math.max(0, x0);
	const top = Math.max(0, y0);
	const right = Math.min(width - 1, x1);
	const bottom = Math.min(height - 1, y1);
	for (let y = top; y <= bottom; y += 1) {
		for (let x = left; x <= right; x += 1) {
			const offset = (y * width + x) * 4;
			if ((pixels[offset + 3] ?? 0) < 8) {
				continue;
			}
			red[pixels[offset] ?? 0] += 1;
			green[pixels[offset + 1] ?? 0] += 1;
			blue[pixels[offset + 2] ?? 0] += 1;
			total += 1;
		}
	}
	if (total === 0) {
		return undefined;
	}
	return {
		r: medianFromHistogram(red, total),
		g: medianFromHistogram(green, total),
		b: medianFromHistogram(blue, total)
	};
}

function absorb(clusters: Cluster[], color: Rgb, toleranceSquared: number): void {
	for (let index = 0; index < clusters.length; index += 1) {
		const group = clusters[index];
		if (group === undefined) {
			continue;
		}
		const average = {
			r: group.r / group.count,
			g: group.g / group.count,
			b: group.b / group.count
		};
		if (distanceSquared(color, average) <= toleranceSquared) {
			group.r += color.r;
			group.g += color.g;
			group.b += color.b;
			group.count += 1;
			return;
		}
	}
	clusters.push({ r: color.r, g: color.g, b: color.b, count: 1 });
}

function averageOf(group: Cluster): Rgb {
	return {
		r: Math.round(group.r / group.count),
		g: Math.round(group.g / group.count),
		b: Math.round(group.b / group.count)
	};
}

/**
 * Edge color, unless three or four corners share a different color.
 * A subject often covers the middle of every edge and leaves the backdrop in the corners.
 */
function backgroundColor(pixels: Uint8ClampedArray, width: number, height: number, tolerance: number): Rgb {
	const border = edgeReference(pixels, width, height);
	const span = Math.min(12, Math.max(1, Math.floor(Math.min(width, height) / 16)));
	const samples = [
		medianRegion(pixels, width, height, 0, 0, span - 1, span - 1),
		medianRegion(pixels, width, height, width - span, 0, width - 1, span - 1),
		medianRegion(pixels, width, height, 0, height - span, span - 1, height - 1),
		medianRegion(pixels, width, height, width - span, height - span, width - 1, height - 1)
	];
	const limit = clampTolerance(tolerance);
	const toleranceSquared = limit * limit;
	const clusters: Cluster[] = [];
	for (let index = 0; index < samples.length; index += 1) {
		const sample = samples[index];
		if (sample === undefined) {
			continue;
		}
		absorb(clusters, sample, toleranceSquared);
	}
	let agreed: Cluster | undefined;
	let largest: Cluster | undefined;
	for (let index = 0; index < clusters.length; index += 1) {
		const group = clusters[index];
		if (group === undefined) {
			continue;
		}
		if (largest === undefined || group.count > largest.count) {
			largest = group;
		}
		if (group.count >= 2 && distanceSquared(averageOf(group), border) <= toleranceSquared) {
			if (agreed === undefined || group.count > agreed.count) {
				agreed = group;
			}
		}
	}
	if (agreed !== undefined) {
		return border;
	}
	if (largest !== undefined && largest.count >= 3 && distanceSquared(averageOf(largest), border) > toleranceSquared) {
		return averageOf(largest);
	}
	return border;
}

function nearReference(
	pixels: Uint8ClampedArray,
	index: number,
	reference: Rgb,
	toleranceSquared: number
): boolean {
	const offset = index * 4;
	if ((pixels[offset + 3] ?? 0) < 8) {
		return true;
	}
	const dr = (pixels[offset] ?? 0) - reference.r;
	const dg = (pixels[offset + 1] ?? 0) - reference.g;
	const db = (pixels[offset + 2] ?? 0) - reference.b;
	return dr * dr + dg * dg + db * db <= toleranceSquared;
}

function touchesRemoved(removed: Uint8Array, width: number, height: number, index: number): boolean {
	const x = index % width;
	const y = (index - x) / width;
	if (x > 0 && removed[index - 1] === 1) {
		return true;
	}
	if (x + 1 < width && removed[index + 1] === 1) {
		return true;
	}
	if (y > 0 && removed[index - width] === 1) {
		return true;
	}
	if (y + 1 < height && removed[index + width] === 1) {
		return true;
	}
	return false;
}

/**
 * Mask of the edge-connected background. 0 is removed, 255 stays.
 * The input pixels are not changed. Comparison is against one reference,
 * so a smooth ramp cannot walk from the backdrop into the subject.
 * Pixels on the cut that still carry the background color become partly transparent.
 */
export function removeEdgeBackground(
	pixels: Uint8ClampedArray,
	width: number,
	height: number,
	tolerance: number
): Uint8Array {
	const count = width * height;
	const mask = opaqueMask(width, height);
	if (count === 0 || pixels.length < count * 4) {
		return mask;
	}
	const limit = clampTolerance(tolerance);
	const toleranceSquared = limit * limit;
	const reference = backgroundColor(pixels, width, height, tolerance);
	const removed = new Uint8Array(count);
	const queue = new Int32Array(count);
	let head = 0;
	let tail = 0;
	const push = (index: number): void => {
		if (removed[index] === 1) {
			return;
		}
		if (!nearReference(pixels, index, reference, toleranceSquared)) {
			return;
		}
		removed[index] = 1;
		queue[tail] = index;
		tail += 1;
	};
	for (let x = 0; x < width; x += 1) {
		push(x);
		if (height > 1) {
			push((height - 1) * width + x);
		}
	}
	for (let y = 1; y < height - 1; y += 1) {
		push(y * width);
		if (width > 1) {
			push(y * width + width - 1);
		}
	}
	while (head < tail) {
		const index = queue[head] ?? 0;
		head += 1;
		const x = index % width;
		const y = (index - x) / width;
		if (x > 0) {
			push(index - 1);
		}
		if (x + 1 < width) {
			push(index + 1);
		}
		if (y > 0) {
			push(index - width);
		}
		if (y + 1 < height) {
			push(index + width);
		}
		if (x > 0 && y > 0) {
			push(index - width - 1);
		}
		if (x + 1 < width && y > 0) {
			push(index - width + 1);
		}
		if (x > 0 && y + 1 < height) {
			push(index + width - 1);
		}
		if (x + 1 < width && y + 1 < height) {
			push(index + width + 1);
		}
	}
	for (let index = 0; index < count; index += 1) {
		if (removed[index] === 1) {
			mask[index] = 0;
		}
	}
	if (limit === 0) {
		return mask;
	}
	const fringe = limit * 2;
	for (let index = 0; index < count; index += 1) {
		if (mask[index] === 0 || !touchesRemoved(removed, width, height, index)) {
			continue;
		}
		const offset = index * 4;
		if ((pixels[offset + 3] ?? 0) < 8) {
			continue;
		}
		const dr = (pixels[offset] ?? 0) - reference.r;
		const dg = (pixels[offset + 1] ?? 0) - reference.g;
		const db = (pixels[offset + 2] ?? 0) - reference.b;
		const dist = Math.sqrt(dr * dr + dg * dg + db * db);
		if (dist > fringe) {
			continue;
		}
		mask[index] = Math.round((255 * dist) / fringe);
	}
	return mask;
}

/**
 * Clears the connected region whose color is close to the pixel at (x, y).
 * Other mask values are kept. Out-of-range clicks return a copy of the mask.
 */
export function removeSimilarRegion(
	pixels: Uint8ClampedArray,
	width: number,
	height: number,
	mask: Uint8Array,
	x: number,
	y: number,
	tolerance: number
): Uint8Array {
	const next = mask.slice();
	const count = width * height;
	if (count === 0 || pixels.length < count * 4 || x < 0 || y < 0 || x >= width || y >= height) {
		return next;
	}
	const origin = y * width + x;
	const offset = origin * 4;
	const reference = {
		r: pixels[offset] ?? 0,
		g: pixels[offset + 1] ?? 0,
		b: pixels[offset + 2] ?? 0
	};
	const limit = clampTolerance(tolerance);
	const toleranceSquared = limit * limit;
	const seen = new Uint8Array(count);
	const queue = new Int32Array(count);
	let head = 0;
	let tail = 0;
	seen[origin] = 1;
	queue[0] = origin;
	tail = 1;
	while (head < tail) {
		const index = queue[head] ?? 0;
		head += 1;
		next[index] = 0;
		const px = index % width;
		const py = (index - px) / width;
		const neighbors = [px > 0 ? index - 1 : -1, px + 1 < width ? index + 1 : -1, py > 0 ? index - width : -1, py + 1 < height ? index + width : -1];
		for (const candidate of neighbors) {
			if (candidate < 0 || seen[candidate] === 1) {
				continue;
			}
			seen[candidate] = 1;
			if (!nearReference(pixels, candidate, reference, toleranceSquared)) {
				continue;
			}
			queue[tail] = candidate;
			tail += 1;
		}
	}
	return next;
}

/** Paints a circle into the mask. Erase clears, restore brings pixels back. The buffer is modified. */
export function paintMask(
	mask: Uint8Array,
	width: number,
	height: number,
	x: number,
	y: number,
	radius: number,
	mode: BrushMode
): void {
	if (width < 1 || height < 1 || mask.length < width * height) {
		return;
	}
	const reach = clampBrush(radius);
	const reachSquared = reach * reach;
	const value = mode === 'erase' ? 0 : 255;
	const left = Math.max(0, Math.floor(x - reach));
	const right = Math.min(width - 1, Math.ceil(x + reach));
	const top = Math.max(0, Math.floor(y - reach));
	const bottom = Math.min(height - 1, Math.ceil(y + reach));
	for (let py = top; py <= bottom; py += 1) {
		for (let px = left; px <= right; px += 1) {
			const dx = px - x;
			const dy = py - y;
			if (dx * dx + dy * dy <= reachSquared) {
				mask[py * width + px] = value;
			}
		}
	}
}

function blurHorizontal(mask: Uint8Array, width: number, height: number, radius: number, into: Uint8Array): void {
	const prefix = new Uint32Array(width + 1);
	for (let y = 0; y < height; y += 1) {
		const row = y * width;
		prefix[0] = 0;
		for (let x = 0; x < width; x += 1) {
			prefix[x + 1] = (prefix[x] ?? 0) + (mask[row + x] ?? 0);
		}
		for (let x = 0; x < width; x += 1) {
			const left = Math.max(0, x - radius);
			const right = Math.min(width - 1, x + radius);
			const sum = (prefix[right + 1] ?? 0) - (prefix[left] ?? 0);
			into[row + x] = Math.round(sum / (right - left + 1));
		}
	}
}

function blurVertical(mask: Uint8Array, width: number, height: number, radius: number, into: Uint8Array): void {
	const prefix = new Uint32Array(height + 1);
	for (let x = 0; x < width; x += 1) {
		prefix[0] = 0;
		for (let y = 0; y < height; y += 1) {
			prefix[y + 1] = (prefix[y] ?? 0) + (mask[y * width + x] ?? 0);
		}
		for (let y = 0; y < height; y += 1) {
			const top = Math.max(0, y - radius);
			const bottom = Math.min(height - 1, y + radius);
			const sum = (prefix[bottom + 1] ?? 0) - (prefix[top] ?? 0);
			into[y * width + x] = Math.round(sum / (bottom - top + 1));
		}
	}
}

/** Softens a hard mask. Radius 0 returns a copy. The input mask is not changed. */
export function featherMask(mask: Uint8Array, width: number, height: number, radius: number): Uint8Array {
	const count = width * height;
	if (mask.length < count) {
		return mask.slice();
	}
	const reach = clampFeather(radius);
	if (reach === 0 || count === 0) {
		return mask.slice();
	}
	const horizontal = new Uint8Array(count);
	const out = new Uint8Array(count);
	blurHorizontal(mask, width, height, reach, horizontal);
	blurVertical(horizontal, width, height, reach, out);
	return out;
}

/** Writes RGB from the source and alpha from the mask. Neither input is changed. */
export function writeComposite(pixels: Uint8ClampedArray, mask: Uint8Array, into: Uint8ClampedArray): void {
	const count = Math.min(mask.length, Math.floor(pixels.length / 4), Math.floor(into.length / 4));
	for (let index = 0; index < count; index += 1) {
		const offset = index * 4;
		into[offset] = pixels[offset] ?? 0;
		into[offset + 1] = pixels[offset + 1] ?? 0;
		into[offset + 2] = pixels[offset + 2] ?? 0;
		const alpha = pixels[offset + 3] ?? 0;
		const covered = mask[index] ?? 0;
		into[offset + 3] = Math.round((alpha * covered) / 255);
	}
}

export function removedPercent(mask: Uint8Array): number {
	if (mask.length === 0) {
		return 0;
	}
	let removed = 0;
	for (const value of mask) {
		if (value === 0) {
			removed += 1;
		}
	}
	return Math.round((removed / mask.length) * 1000) / 10;
}

export function cutoutFileName(originalName: string): string {
	const leaf = originalName.replaceAll('\\', '/').split('/').pop() ?? '';
	const trimmed = leaf.replace(/[\u0000-\u001f]/g, '').trim();
	const dot = trimmed.lastIndexOf('.');
	const stem = dot > 0 ? trimmed.slice(0, dot) : trimmed;
	const safe = stem.trim();
	const base = safe === '' || safe === '.' || safe === '..' ? 'image' : safe;
	return `${base}-cutout.png`;
}
