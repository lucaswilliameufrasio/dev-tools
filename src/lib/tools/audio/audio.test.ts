import { describe, expect, it } from 'vitest';
import {
	MAX_AUDIO_BYTES,
	MAX_CHANNELS,
	MAX_DURATION_SECONDS,
	TARGET_PEAK,
	checkAudioFile,
	checkAudioMeta,
	editPcm,
	encodeWav,
	formatClock,
	formatSeconds,
	outputFileName,
	pcmDuration,
	waveformPeaks,
	type Pcm
} from './audio';

function pcm(channels: number[][], sampleRate = 8000): Pcm {
	return {
		sampleRate,
		channels: channels.map((samples) => Float32Array.from(samples))
	};
}

function sampleAt(wav: Uint8Array, index: number): number {
	const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
	const integer = view.getInt16(44 + index * 2, true);
	if (integer < 0) {
		return integer / 0x8000;
	}
	return integer / 0x7fff;
}

describe('checkAudioFile', () => {
	it('accepts an audio file within the cap', () => {
		expect(checkAudioFile({ name: 'song.mp3', type: 'audio/mpeg', size: 1200 })).toEqual({ ok: true });
		expect(checkAudioFile({ name: 'take.wav', type: '', size: 10 })).toEqual({ ok: true });
	});

	it('rejects video, unknown files, empty files and files over the cap', () => {
		expect(checkAudioFile({ name: 'clip.mp4', type: 'video/mp4', size: 1200 })).toEqual({
			ok: false,
			reason: 'not-audio'
		});
		expect(checkAudioFile({ name: 'notes.txt', type: 'text/plain', size: 4 })).toEqual({
			ok: false,
			reason: 'not-audio'
		});
		expect(checkAudioFile({ name: 'song.mp3', type: 'audio/mpeg', size: 0 })).toEqual({
			ok: false,
			reason: 'empty'
		});
		expect(checkAudioFile({ name: 'song.mp3', type: 'audio/mpeg', size: MAX_AUDIO_BYTES + 1 })).toEqual({
			ok: false,
			reason: 'too-big'
		});
	});
});

describe('checkAudioMeta', () => {
	it('rejects long, wide, heavy and unreadable audio', () => {
		expect(checkAudioMeta({ duration: 1, channels: 1, sampleRate: 8000 })).toEqual({ ok: true });
		expect(checkAudioMeta({ duration: MAX_DURATION_SECONDS + 1, channels: 1, sampleRate: 8000 })).toEqual({
			ok: false,
			reason: 'too-long'
		});
		expect(checkAudioMeta({ duration: 1, channels: MAX_CHANNELS + 1, sampleRate: 8000 })).toEqual({
			ok: false,
			reason: 'too-many-channels'
		});
		expect(checkAudioMeta({ duration: 0, channels: 1, sampleRate: 8000 })).toEqual({
			ok: false,
			reason: 'unreadable'
		});
		expect(checkAudioMeta({ duration: 500, channels: 2, sampleRate: 192_000 })).toEqual({
			ok: false,
			reason: 'too-heavy'
		});
	});
});

describe('editPcm', () => {
	it('trims without changing the source samples', () => {
		const source = pcm([[0.25, 0.5, -0.25, 1]]);
		const edited = editPcm(source, {
			startSeconds: 0.00025,
			endSeconds: 0.0005,
			gainDb: 0,
			normalize: false,
			fadeInSeconds: 0,
			fadeOutSeconds: 0
		});
		expect(Array.from(edited.channels[0] ?? [])).toEqual([-0.25, 1]);
		expect(source.channels[0]?.[0]).toBe(0.25);
		expect(pcmDuration(edited)).toBeCloseTo(0.00025, 6);
	});

	it('applies gain, fades the ends, and peak-normalizes', () => {
		const gained = editPcm(pcm([[0.25, 0.25, 0.25, 0.25]]), {
			startSeconds: 0,
			endSeconds: 1,
			gainDb: 6,
			normalize: false,
			fadeInSeconds: 0,
			fadeOutSeconds: 0
		});
		expect(gained.channels[0]?.[0]).toBeCloseTo(0.25 * 10 ** (6 / 20), 5);

		const faded = editPcm(pcm([[1, 1, 1, 1]]), {
			startSeconds: 0,
			endSeconds: 1,
			gainDb: 0,
			normalize: false,
			fadeInSeconds: 2 / 8000,
			fadeOutSeconds: 2 / 8000
		});
		expect(faded.channels[0]?.[0]).toBe(0);
		expect(faded.channels[0]?.[3]).toBe(0);

		const normalized = editPcm(pcm([[0.2, -0.4]]), {
			startSeconds: 0,
			endSeconds: 1,
			gainDb: 12,
			normalize: true,
			fadeInSeconds: 0,
			fadeOutSeconds: 0
		});
		expect(normalized.channels[0]?.[1]).toBeCloseTo(-TARGET_PEAK, 5);
		expect(normalized.channels[0]?.[0]).toBeCloseTo(TARGET_PEAK / 2, 5);
	});

	it('leaves silence alone when normalizing', () => {
		const edited = editPcm(pcm([[0, 0, 0]]), {
			startSeconds: 0,
			endSeconds: 1,
			gainDb: 0,
			normalize: true,
			fadeInSeconds: 0,
			fadeOutSeconds: 0
		});
		expect(Array.from(edited.channels[0] ?? [])).toEqual([0, 0, 0]);
	});
});

describe('encodeWav', () => {
	it('writes a 16-bit mono header and clips to the rails', () => {
		const wav = encodeWav(pcm([[0.5, -0.5, 2]], 8000));
		expect(String.fromCharCode(wav[0] ?? 0, wav[1] ?? 0, wav[2] ?? 0, wav[3] ?? 0)).toBe('RIFF');
		const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
		expect(view.getUint16(22, true)).toBe(1);
		expect(view.getUint32(24, true)).toBe(8000);
		expect(sampleAt(wav, 0)).toBeCloseTo(0.5, 3);
		expect(sampleAt(wav, 1)).toBeCloseTo(-0.5, 3);
		expect(view.getInt16(44 + 4, true)).toBe(0x7fff);
	});
});

describe('waveform and names', () => {
	it('buckets peaks and builds a wav file name', () => {
		const peaks = waveformPeaks([Float32Array.from([0, 0.2, 0, -0.8])], 2);
		expect(peaks).toHaveLength(2);
		expect(peaks[1]).toBeCloseTo(0.8);
		expect(outputFileName('pasta/My Song.MP3')).toBe('My Song.wav');
		expect(outputFileName('..')).toBe('audio.wav');
		expect(formatClock(65)).toBe('1:05');
		expect(formatClock(0.2)).toBe('0:01');
		expect(formatSeconds(0.1)).toBe('0.10 s');
	});
});
