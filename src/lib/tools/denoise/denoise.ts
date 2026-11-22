/**
 * Local noise reduction. RNNoise and other pretrained denoisers ship a model
 * that would have to be downloaded or precached, so this tool stays with
 * signal processing that runs on the samples already in the tab.
 *
 * Audio: spectral subtraction. A short stretch at the start (the noise sample)
 * estimates the noise spectrum; that spectrum is turned down for the whole
 * clip and the result is 16-bit WAV. The picture of a video is a separate,
 * light edge-preserving smooth applied while the browser re-records the clip.
 */

import type { Pcm } from '#lib/tools/audio/audio.js';
import { checkAudioFile, looksLikeAudio, MAX_AUDIO_BYTES } from '#lib/tools/audio/audio.js';
import { checkVideoFile, looksLikeVideo, MAX_VIDEO_BYTES } from '#lib/tools/video/video.js';

export { MAX_AUDIO_BYTES, MAX_VIDEO_BYTES };

export const PICTURE_MAX_EDGE = 960;
export const PICTURE_QUALITY = 70;
export const DEFAULT_STRENGTH = 0.8;
export const DEFAULT_NOISE_SECONDS = 0.5;
/** Bins below this fraction of the noise floor are not boosted back up. */
const RESIDUAL = 0.05;
const EDGE_DISTANCE = 32;

export type MediaKind = 'audio' | 'video';
export type FileRejectReason = 'unsupported' | 'empty' | 'too-big-audio' | 'too-big-video';

export type DenoiseOptions = {
	strength: number;
	noiseSeconds: number;
};

export function classifyMedia(file: { name: string; type: string; size: number }):
	| { ok: true; kind: MediaKind }
	| { ok: false; reason: FileRejectReason } {
	if (looksLikeAudio(file)) {
		const checked = checkAudioFile(file);
		if (!checked.ok && checked.reason === 'empty') {
			return { ok: false, reason: 'empty' };
		}
		if (!checked.ok && checked.reason === 'too-big') {
			return { ok: false, reason: 'too-big-audio' };
		}
		if (!checked.ok) {
			return { ok: false, reason: 'unsupported' };
		}
		return { ok: true, kind: 'audio' };
	}
	if (looksLikeVideo(file)) {
		const checked = checkVideoFile(file);
		if (!checked.ok && checked.reason === 'empty') {
			return { ok: false, reason: 'empty' };
		}
		if (!checked.ok && checked.reason === 'too-big') {
			return { ok: false, reason: 'too-big-video' };
		}
		if (!checked.ok) {
			return { ok: false, reason: 'unsupported' };
		}
		return { ok: true, kind: 'video' };
	}
	return { ok: false, reason: 'unsupported' };
}

export function clampStrength(value: number): number {
	if (!Number.isFinite(value)) {
		return DEFAULT_STRENGTH;
	}
	if (value < 0) {
		return 0;
	}
	if (value > 1) {
		return 1;
	}
	return value;
}

export function clampNoiseSeconds(value: number, duration: number): number {
	const limit = Number.isFinite(duration) && duration > 0 ? duration : 0;
	const fallback = Math.min(DEFAULT_NOISE_SECONDS, limit);
	if (!Number.isFinite(value)) {
		return fallback;
	}
	if (value < 0) {
		return 0;
	}
	if (value > limit) {
		return limit;
	}
	return value;
}

function stemOf(originalName: string, fallback: string): string {
	const leaf = originalName.replaceAll('\\', '/').split('/').pop() ?? '';
	const trimmed = leaf.replace(/[\u0000-\u001f]/g, '').trim();
	const dot = trimmed.lastIndexOf('.');
	const stem = dot > 0 ? trimmed.slice(0, dot) : trimmed;
	const safe = stem.trim();
	if (safe === '' || safe === '.' || safe === '..') {
		return fallback;
	}
	return safe;
}

export function denoiseAudioName(originalName: string): string {
	return `${stemOf(originalName, 'audio')}-denoised.wav`;
}

export function denoiseVideoName(originalName: string, extension: 'mp4' | 'webm'): string {
	return `${stemOf(originalName, 'video')}-denoised.${extension}`;
}

function reverseBits(value: number, bits: number): number {
	let reversed = 0;
	let rest = value;
	for (let index = 0; index < bits; index += 1) {
		reversed = (reversed << 1) | (rest & 1);
		rest >>= 1;
	}
	return reversed;
}

/** In-place radix-2 FFT. Inverse divides by the length. */
function transform(real: Float64Array, imag: Float64Array, inverse: boolean): void {
	const length = real.length;
	let bits = 0;
	while (1 << bits < length) {
		bits += 1;
	}
	for (let index = 0; index < length; index += 1) {
		const swapped = reverseBits(index, bits);
		if (swapped > index) {
			const realValue = real[index] ?? 0;
			const imagValue = imag[index] ?? 0;
			real[index] = real[swapped] ?? 0;
			imag[index] = imag[swapped] ?? 0;
			real[swapped] = realValue;
			imag[swapped] = imagValue;
		}
	}
	for (let size = 2; size <= length; size *= 2) {
		const half = size / 2;
		const sign = inverse ? 1 : -1;
		const angle = (sign * 2 * Math.PI) / size;
		const stepReal = Math.cos(angle);
		const stepImag = Math.sin(angle);
		for (let start = 0; start < length; start += size) {
			let twiddleReal = 1;
			let twiddleImag = 0;
			for (let offset = 0; offset < half; offset += 1) {
				const even = start + offset;
				const odd = even + half;
				const oddReal = real[odd] ?? 0;
				const oddImag = imag[odd] ?? 0;
				const mixedReal = twiddleReal * oddReal - twiddleImag * oddImag;
				const mixedImag = twiddleReal * oddImag + twiddleImag * oddReal;
				const evenReal = real[even] ?? 0;
				const evenImag = imag[even] ?? 0;
				real[odd] = evenReal - mixedReal;
				imag[odd] = evenImag - mixedImag;
				real[even] = evenReal + mixedReal;
				imag[even] = evenImag + mixedImag;
				const nextReal = twiddleReal * stepReal - twiddleImag * stepImag;
				twiddleImag = twiddleReal * stepImag + twiddleImag * stepReal;
				twiddleReal = nextReal;
			}
		}
	}
	if (inverse) {
		for (let index = 0; index < length; index += 1) {
			real[index] = (real[index] ?? 0) / length;
			imag[index] = (imag[index] ?? 0) / length;
		}
	}
}

function largestWindow(length: number): number {
	let size = 1024;
	if (length < 32) {
		return 0;
	}
	while (size > length) {
		size /= 2;
	}
	return size;
}

function hann(size: number): Float64Array {
	const window = new Float64Array(size);
	for (let index = 0; index < size; index += 1) {
		window[index] = 0.5 * (1 - Math.cos((2 * Math.PI * index) / size));
	}
	return window;
}

function frameGains(real: Float64Array, imag: Float64Array, noise: Float64Array, strength: number): Float64Array {
	const gains = new Float64Array(real.length);
	for (let bin = 0; bin < real.length; bin += 1) {
		const magnitude = Math.hypot(real[bin] ?? 0, imag[bin] ?? 0);
		const floor = noise[bin] ?? 0;
		if (magnitude < 1e-12) {
			gains[bin] = 0;
			continue;
		}
		const cleaned = magnitude - strength * floor;
		const residual = RESIDUAL * floor;
		const target = cleaned < residual ? residual : cleaned;
		const gain = target / magnitude;
		if (gain < 0) {
			gains[bin] = 0;
		} else if (gain > 1) {
			gains[bin] = 1;
		} else {
			gains[bin] = gain;
		}
	}
	if (gains.length < 3) {
		return gains;
	}
	const smooth = new Float64Array(gains.length);
	smooth[0] = gains[0] ?? 0;
	smooth[gains.length - 1] = gains[gains.length - 1] ?? 0;
	for (let bin = 1; bin < gains.length - 1; bin += 1) {
		smooth[bin] = ((gains[bin - 1] ?? 0) + (gains[bin] ?? 0) + (gains[bin + 1] ?? 0)) / 3;
	}
	return smooth;
}

function delay(): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, 0);
	});
}

async function denoiseChannel(
	input: Float32Array,
	sampleRate: number,
	options: DenoiseOptions,
	cancelled: () => boolean
): Promise<Float32Array | undefined> {
	if (cancelled()) {
		return undefined;
	}
	const size = largestWindow(input.length);
	if (size < 32) {
		return input.slice();
	}
	const hop = size / 2;
	const strength = clampStrength(options.strength);
	const duration = sampleRate > 0 ? input.length / sampleRate : 0;
	const noiseSeconds = clampNoiseSeconds(options.noiseSeconds, duration);
	const noiseSamples = Math.max(size, Math.round(noiseSeconds * sampleRate));
	const window = hann(size);
	const real = new Float64Array(size);
	const imag = new Float64Array(size);
	const noise = new Float64Array(size);
	const pad = hop;
	const starts: number[] = [];
	for (let start = 0; start < pad + input.length; start += hop) {
		starts.push(start);
	}

	const read = (paddedIndex: number): number => {
		const index = paddedIndex - pad;
		if (index < 0 || index >= input.length) {
			return 0;
		}
		return input[index] ?? 0;
	};
	const load = (start: number) => {
		for (let index = 0; index < size; index += 1) {
			real[index] = read(start + index) * (window[index] ?? 0);
			imag[index] = 0;
		}
	};

	let noiseFrames = 0;
	for (const start of starts) {
		const originalStart = start - pad;
		if (originalStart < 0 || originalStart >= noiseSamples) {
			continue;
		}
		if (originalStart + size > noiseSamples && originalStart > 0) {
			continue;
		}
		load(start);
		transform(real, imag, false);
		for (let bin = 0; bin < size; bin += 1) {
			noise[bin] = (noise[bin] ?? 0) + Math.hypot(real[bin] ?? 0, imag[bin] ?? 0);
		}
		noiseFrames += 1;
	}
	if (noiseFrames === 0) {
		load(pad);
		transform(real, imag, false);
		for (let bin = 0; bin < size; bin += 1) {
			noise[bin] = Math.hypot(real[bin] ?? 0, imag[bin] ?? 0);
		}
		noiseFrames = 1;
	}
	for (let bin = 0; bin < size; bin += 1) {
		noise[bin] = (noise[bin] ?? 0) / noiseFrames;
	}

	const mixed = new Float64Array(input.length);
	const weight = new Float64Array(input.length);
	let processed = 0;
	for (const start of starts) {
		if (processed > 0 && processed % 32 === 0) {
			if (cancelled()) {
				return undefined;
			}
			await delay();
		}
		processed += 1;
		load(start);
		transform(real, imag, false);
		const gains = frameGains(real, imag, noise, strength);
		for (let bin = 0; bin < size; bin += 1) {
			const gain = gains[bin] ?? 0;
			real[bin] = (real[bin] ?? 0) * gain;
			imag[bin] = (imag[bin] ?? 0) * gain;
		}
		transform(real, imag, true);
		for (let index = 0; index < size; index += 1) {
			const original = start + index - pad;
			if (original < 0 || original >= input.length) {
				continue;
			}
			mixed[original] = (mixed[original] ?? 0) + (real[index] ?? 0);
			weight[original] = (weight[original] ?? 0) + (window[index] ?? 0);
		}
	}
	const out = new Float32Array(input.length);
	for (let index = 0; index < input.length; index += 1) {
		const scale = weight[index] ?? 0;
		if (scale > 1e-8) {
			out[index] = (mixed[index] ?? 0) / scale;
		}
	}
	return out;
}

/**
 * Spectral subtraction on every channel. Returns undefined when cancelled.
 * The input buffers are not modified. Short clips below 32 samples are copied.
 */
export async function denoisePcm(
	pcm: Pcm,
	options: DenoiseOptions,
	cancelled: () => boolean = () => false
): Promise<Pcm | undefined> {
	const channels: Float32Array[] = [];
	for (const channel of pcm.channels) {
		const next = await denoiseChannel(channel, pcm.sampleRate, options, cancelled);
		if (next === undefined) {
			return undefined;
		}
		channels.push(next);
	}
	return { sampleRate: pcm.sampleRate, channels };
}

function accumulateNeighbor(
	pixels: Uint8ClampedArray,
	width: number,
	height: number,
	x: number,
	y: number,
	red: number,
	green: number,
	blue: number,
	sums: { red: number; green: number; blue: number; count: number }
): void {
	if (x < 0 || y < 0 || x >= width || y >= height) {
		return;
	}
	const offset = (y * width + x) * 4;
	const nextRed = pixels[offset] ?? 0;
	const nextGreen = pixels[offset + 1] ?? 0;
	const nextBlue = pixels[offset + 2] ?? 0;
	const dr = nextRed - red;
	const dg = nextGreen - green;
	const db = nextBlue - blue;
	if (dr * dr + dg * dg + db * db > EDGE_DISTANCE * EDGE_DISTANCE) {
		return;
	}
	sums.red += nextRed;
	sums.green += nextGreen;
	sums.blue += nextBlue;
	sums.count += 1;
}

/**
 * One pass of edge-preserving smoothing. Flat grain moves toward its
 * neighbors; a hard edge is left alone because the far side is a different color.
 * Strength 0 copies the pixels. The input is not modified.
 */
export function denoiseFrame(
	pixels: Uint8ClampedArray,
	width: number,
	height: number,
	strength: number
): Uint8ClampedArray {
	const out = new Uint8ClampedArray(pixels.length);
	const amount = clampStrength(strength);
	if (amount === 0 || width < 1 || height < 1 || pixels.length < width * height * 4) {
		out.set(pixels);
		return out;
	}
	const sums = { red: 0, green: 0, blue: 0, count: 0 };
	for (let y = 0; y < height; y += 1) {
		for (let x = 0; x < width; x += 1) {
			const offset = (y * width + x) * 4;
			const red = pixels[offset] ?? 0;
			const green = pixels[offset + 1] ?? 0;
			const blue = pixels[offset + 2] ?? 0;
			sums.red = red;
			sums.green = green;
			sums.blue = blue;
			sums.count = 1;
			accumulateNeighbor(pixels, width, height, x - 1, y, red, green, blue, sums);
			accumulateNeighbor(pixels, width, height, x + 1, y, red, green, blue, sums);
			accumulateNeighbor(pixels, width, height, x, y - 1, red, green, blue, sums);
			accumulateNeighbor(pixels, width, height, x, y + 1, red, green, blue, sums);
			const averageRed = sums.red / sums.count;
			const averageGreen = sums.green / sums.count;
			const averageBlue = sums.blue / sums.count;
			out[offset] = Math.round(red + (averageRed - red) * amount);
			out[offset + 1] = Math.round(green + (averageGreen - green) * amount);
			out[offset + 2] = Math.round(blue + (averageBlue - blue) * amount);
			out[offset + 3] = pixels[offset + 3] ?? 0;
		}
	}
	return out;
}

/** Linear resample used when the recording context does not share the clip's rate. */
export function resampleLinear(channel: Float32Array, fromRate: number, toRate: number): Float32Array {
	if (fromRate === toRate || fromRate <= 0 || toRate <= 0 || channel.length === 0) {
		return channel.slice();
	}
	const frames = Math.max(1, Math.round((channel.length * toRate) / fromRate));
	const out = new Float32Array(frames);
	const scale = fromRate / toRate;
	for (let index = 0; index < frames; index += 1) {
		const position = index * scale;
		const base = Math.floor(position);
		const fraction = position - base;
		const left = channel[base] ?? 0;
		const right = channel[Math.min(channel.length - 1, base + 1)] ?? left;
		out[index] = left + (right - left) * fraction;
	}
	return out;
}

/** Drops a second channel that is digital silence so a mono capture is not written as stereo. */
export function dropSilentChannels(channels: Float32Array[]): Float32Array[] {
	const first = channels[0];
	if (first === undefined || channels.length < 2) {
		return channels.map((channel) => channel.slice());
	}
	const kept: Float32Array[] = [first.slice()];
	for (let index = 1; index < channels.length; index += 1) {
		const channel = channels[index];
		if (channel === undefined) {
			continue;
		}
		let peak = 0;
		for (let sample = 0; sample < channel.length; sample += 1) {
			const value = channel[sample] ?? 0;
			const abs = value < 0 ? -value : value;
			if (abs > peak) {
				peak = abs;
			}
		}
		if (peak >= 1e-5) {
			kept.push(channel.slice());
		}
	}
	return kept;
}
