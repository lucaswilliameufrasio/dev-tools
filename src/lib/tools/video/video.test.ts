import { describe, expect, it } from 'vitest';
import { codecSupport, markChosen } from '../codecSupport';
import {
	MAX_DURATION_SECONDS,
	MAX_SOURCE_PIXELS,
	MAX_VIDEO_BYTES,
	checkVideoFile,
	checkVideoMeta,
	chooseRecorderMime,
	clampMaxEdge,
	playbackInterruptedByEnd,
	containerExtension,
	fitEven,
	formatClock,
	formatPercent,
	outputFileName,
	VIDEO_OUTPUT_CODECS,
	outputFormat,
	percentSaved,
	targetBitrate
} from './video';

describe('checkVideoFile', () => {
	it('accepts a video within the size cap', () => {
		expect(checkVideoFile({ name: 'clip.mp4', type: 'video/mp4', size: 1200 })).toEqual({ ok: true });
		expect(checkVideoFile({ name: 'clip.MP4', type: '', size: MAX_VIDEO_BYTES })).toEqual({ ok: true });
		expect(checkVideoFile({ name: 'folder/clip.webm', type: 'application/octet-stream', size: 10 })).toEqual({
			ok: true
		});
	});

	it('rejects audio, unknown files, empty files and files over the cap', () => {
		expect(checkVideoFile({ name: 'song.mp4', type: 'audio/mp4', size: 1200 })).toEqual({
			ok: false,
			reason: 'not-video'
		});
		expect(checkVideoFile({ name: 'notes.txt', type: 'text/plain', size: 5 })).toEqual({
			ok: false,
			reason: 'not-video'
		});
		expect(checkVideoFile({ name: 'clip.mp4', type: 'video/mp4', size: 0 })).toEqual({
			ok: false,
			reason: 'empty'
		});
		expect(checkVideoFile({ name: 'clip.mp4', type: 'video/mp4', size: MAX_VIDEO_BYTES + 1 })).toEqual({
			ok: false,
			reason: 'too-big'
		});
	});
});

describe('checkVideoMeta', () => {
	it('accepts a clip at the duration and pixel caps', () => {
		expect(checkVideoMeta({ duration: MAX_DURATION_SECONDS, width: 1920, height: 1080 })).toEqual({
			ok: true,
			limit: MAX_DURATION_SECONDS,
			capped: false
		});
		expect(checkVideoMeta({ duration: 1, width: 4096, height: 2160 })).toEqual({
			ok: true,
			limit: 1,
			capped: false
		});
		expect(checkVideoMeta({ duration: Number.POSITIVE_INFINITY, width: 320, height: 240 })).toEqual({
			ok: true,
			limit: MAX_DURATION_SECONDS,
			capped: true
		});
		expect(4096 * 2160).toBe(MAX_SOURCE_PIXELS);
	});

	it('rejects clips that are too long, too large in pixels, or unreadable', () => {
		expect(checkVideoMeta({ duration: MAX_DURATION_SECONDS + 0.01, width: 320, height: 240 })).toEqual({
			ok: false,
			reason: 'too-long'
		});
		expect(checkVideoMeta({ duration: 1, width: 4096, height: 2161 })).toEqual({
			ok: false,
			reason: 'too-many-pixels'
		});
		expect(checkVideoMeta({ duration: Number.NaN, width: 320, height: 240 })).toEqual({
			ok: false,
			reason: 'unreadable'
		});
		expect(checkVideoMeta({ duration: 1, width: 0, height: 240 })).toEqual({
			ok: false,
			reason: 'unreadable'
		});
	});
});

describe('fitEven', () => {
	it('scales down to an even frame and does not upscale', () => {
		expect(fitEven(1920, 1080, 1280)).toEqual({ width: 1280, height: 720 });
		expect(fitEven(100, 100, 1280)).toEqual({ width: 100, height: 100 });
		expect(fitEven(101, 50, 1280)).toEqual({ width: 100, height: 50 });
		expect(fitEven(3, 3, 1280)).toEqual({ width: 2, height: 2 });
	});

	it('clamps the requested edge', () => {
		expect(clampMaxEdge(10)).toBe(160);
		expect(clampMaxEdge(4000)).toBe(1920);
		expect(clampMaxEdge(Number.NaN)).toBe(1280);
		expect(clampMaxEdge(1280)).toBe(1280);
	});
});

describe('targetBitrate', () => {
	it('uses about 1.7 Mbps for 720p at quality 70 and stays inside the bounds', () => {
		expect(targetBitrate(1280, 720, 70)).toBe(1_710_000);
		expect(targetBitrate(160, 160, 1)).toBe(120_000);
		expect(targetBitrate(1920, 1920, 100)).toBe(8_000_000);
		expect(targetBitrate(1280, 720, 100)).toBeGreaterThan(targetBitrate(1280, 720, 1));
	});
});

describe('recorder names', () => {
	it('picks the first supported mime and a safe file name', () => {
		expect(chooseRecorderMime((mime) => mime === 'video/mp4', false)).toBe('video/mp4');
		expect(chooseRecorderMime((mime) => mime === 'video/webm;codecs=vp9,opus', true)).toBe(
			'video/webm;codecs=vp9,opus'
		);
		expect(chooseRecorderMime((mime) => mime === 'video/webm;codecs=vp9', true)).toBe('video/webm;codecs=vp9');
		expect(chooseRecorderMime(() => false, true)).toBeUndefined();
		expect(playbackInterruptedByEnd(true, undefined)).toBe(true);
		expect(playbackInterruptedByEnd(false, 'AbortError')).toBe(true);
		expect(playbackInterruptedByEnd(false, 'NotAllowedError')).toBe(false);
		expect(playbackInterruptedByEnd(false, undefined)).toBe(false);
		expect(containerExtension('video/mp4;codecs=avc1')).toBe('mp4');
		expect(containerExtension('video/webm;codecs=vp9,opus')).toBe('webm');
		expect(outputFormat('video/webm;codecs=vp9')).toEqual({ container: 'webm', codec: 'VP9' });
		expect(outputFormat('video/webm;codecs=vp8,opus')).toEqual({ container: 'webm', codec: 'VP8' });
		expect(outputFormat('video/mp4;codecs=avc1.42E01E,mp4a.40.2')).toEqual({
			container: 'mp4',
			codec: 'H.264'
		});
		expect(outputFormat('video/webm')).toEqual({ container: 'webm', codec: undefined });
		expect(outputFormat('video/mp4')).toEqual({ container: 'mp4', codec: undefined });
		expect(outputFileName('pasta/My Clip.MP4', 'webm')).toBe('My Clip.webm');
		expect(outputFileName('', 'mp4')).toBe('video.mp4');
		expect(outputFileName('..', 'webm')).toBe('video.webm');
		const supported = new Set(['video/webm;codecs=vp8', 'video/webm']);
		const chosen = markChosen(codecSupport(VIDEO_OUTPUT_CODECS, (mime) => supported.has(mime))).find(
			(codec) => codec.chosen
		);
		expect(chosen?.id).toBe('vp8');
		expect(chooseRecorderMime((mime) => supported.has(mime), false)).toBe('video/webm;codecs=vp8');
	});

	it('formats a clock and a savings percent', () => {
		expect(formatClock(65)).toBe('1:05');
		expect(formatClock(0)).toBe('0:00');
		expect(formatClock(0.4)).toBe('0:01');
		expect(percentSaved(1000, 250)).toBe(75);
		expect(percentSaved(1000, 1500)).toBe(-50);
		expect(formatPercent(75)).toBe('-75.0%');
		expect(formatPercent(-50)).toBe('+50.0%');
		expect(formatPercent(0)).toBe('0.0%');
	});
});
