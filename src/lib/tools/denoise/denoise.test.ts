import { describe, expect, it } from 'vitest';
import {
	classifyMedia,
	denoiseAudioName,
	denoiseFrame,
	denoisePcm,
	denoiseVideoName,
	dropSilentChannels,
	resampleLinear
} from './denoise';

function lcg(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state / 4294967296;
	};
}

function rms(samples: Float32Array, start: number, end: number): number {
	let sum = 0;
	let count = 0;
	for (let index = start; index < end; index += 1) {
		const sample = samples[index] ?? 0;
		sum += sample * sample;
		count += 1;
	}
	if (count === 0) {
		return 0;
	}
	return Math.sqrt(sum / count);
}

function maxAbsDiff(left: Float32Array, right: Float32Array): number {
	const length = Math.min(left.length, right.length);
	let peak = 0;
	for (let index = 0; index < length; index += 1) {
		const delta = Math.abs((left[index] ?? 0) - (right[index] ?? 0));
		if (delta > peak) {
			peak = delta;
		}
	}
	return peak;
}

describe('media admission', () => {
	it('tells audio and video apart and rejects anything else', () => {
		expect(classifyMedia({ name: 'a.mp3', type: '', size: 20 })).toEqual({ ok: true, kind: 'audio' });
		expect(classifyMedia({ name: 'a.webm', type: 'video/webm', size: 20 })).toEqual({ ok: true, kind: 'video' });
		expect(classifyMedia({ name: 'a.txt', type: 'text/plain', size: 20 })).toEqual({
			ok: false,
			reason: 'unsupported'
		});
		expect(classifyMedia({ name: 'a.wav', type: 'audio/wav', size: 0 })).toEqual({ ok: false, reason: 'empty' });
		expect(classifyMedia({ name: 'a.mp4', type: 'video/mp4', size: 51 * 1024 * 1024 })).toEqual({
			ok: false,
			reason: 'too-big-video'
		});
	});

	it('names the downloads from the original stem', () => {
		expect(denoiseAudioName('take.mp3')).toBe('take-denoised.wav');
		expect(denoiseVideoName('../clip.mov', 'webm')).toBe('clip-denoised.webm');
		expect(denoiseAudioName('..')).toBe('audio-denoised.wav');
	});
});

describe('spectral denoise', () => {
	it('leaves a tone unchanged when strength is zero', async () => {
		const rate = 8000;
		const input = new Float32Array(2048);
		for (let index = 0; index < input.length; index += 1) {
			input[index] = Math.sin((2 * Math.PI * 440 * index) / rate) * 0.5;
		}
		const result = await denoisePcm({ sampleRate: rate, channels: [input] }, { strength: 0, noiseSeconds: 0.2 });
		expect(result).toBeDefined();
		const channel = result?.channels[0];
		expect(channel).toBeDefined();
		if (channel === undefined) {
			return;
		}
		expect(maxAbsDiff(input, channel)).toBeLessThan(0.002);
		expect(input[0]).toBeCloseTo(0, 5);
	});

	it('turns down the profiled noise and keeps the later tone', async () => {
		const rate = 8000;
		const input = new Float32Array(4096);
		const random = lcg(7);
		for (let index = 0; index < input.length; index += 1) {
			const noise = (random() * 2 - 1) * 0.25;
			const tone = index < 2048 ? 0 : Math.sin((2 * Math.PI * 1000 * index) / rate) * 0.7;
			input[index] = noise + tone;
		}
		const beforeNoise = rms(input, 0, 512);
		const result = await denoisePcm(
			{ sampleRate: rate, channels: [input] },
			{ strength: 1, noiseSeconds: 0.2 }
		);
		const channel = result?.channels[0];
		expect(channel).toBeDefined();
		if (channel === undefined) {
			return;
		}
		expect(rms(channel, 0, 512)).toBeLessThan(beforeNoise * 0.55);
		expect(rms(channel, 2560, 4000)).toBeGreaterThan(0.2);
	});

	it('stops when cancelled and does not edit the input', async () => {
		const input = new Float32Array(128);
		input[10] = 0.4;
		const result = await denoisePcm({ sampleRate: 8000, channels: [input] }, { strength: 1, noiseSeconds: 0.1 }, () => true);
		expect(result).toBeUndefined();
		expect(input[10]).toBeCloseTo(0.4, 5);
	});

	it('copies a clip that is too short to transform', async () => {
		const input = Float32Array.of(0.1, -0.2, 0.3);
		const result = await denoisePcm({ sampleRate: 8000, channels: [input] }, { strength: 1, noiseSeconds: 1 });
		expect(result?.channels[0]).not.toBe(input);
		expect(Array.from(result?.channels[0] ?? [])).toEqual(Array.from(input));
	});
});

describe('picture denoise and helpers', () => {
	it('smooths flat grain and keeps a hard edge', () => {
		const width = 4;
		const height = 2;
		const pixels = new Uint8ClampedArray(width * height * 4);
		for (let y = 0; y < height; y += 1) {
			for (let x = 0; x < width; x += 1) {
				const offset = (y * width + x) * 4;
				const noisy = x === 0 && y === 0 ? 8 : 0;
				const value = x < 2 ? noisy : 255;
				pixels[offset] = value;
				pixels[offset + 1] = value;
				pixels[offset + 2] = value;
				pixels[offset + 3] = 255;
			}
		}
		const cleaned = denoiseFrame(pixels, width, height, 1);
		expect(pixels[0]).toBe(8);
		expect(cleaned[0]).toBeLessThan(6);
		expect(cleaned[(0 * width + 1) * 4] ?? 0).toBeLessThan(40);
		expect(cleaned[(0 * width + 2) * 4] ?? 0).toBeGreaterThan(240);
		const same = denoiseFrame(pixels, width, height, 0);
		expect(same[0]).toBe(8);
	});

	it('resamples and drops a silent extra channel', () => {
		const stretched = resampleLinear(Float32Array.of(0, 1), 2, 4);
		expect(stretched.length).toBe(4);
		expect(stretched[0]).toBeCloseTo(0, 5);
		expect(stretched[stretched.length - 1]).toBeGreaterThan(0.5);
		const packed = dropSilentChannels([Float32Array.of(0.2), Float32Array.of(0, 0)]);
		expect(packed).toHaveLength(1);
		expect(packed[0]?.[0]).toBeCloseTo(0.2, 5);
	});
});
