/**
 * Short local videos, compressed with the browser's own MediaRecorder.
 * The codec stays in the browser, so this tool ships no encoder and does not
 * add weight to the other pages. Caps on file size, duration and pixels keep
 * a tab from holding a long clip: recording runs about as long as the video.
 */

import type { CodecCandidate } from '#lib/tools/codecSupport.js';

export const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
export const MAX_DURATION_SECONDS = 120;
/** 4K. Larger frames are rejected before a frame is drawn. */
export const MAX_SOURCE_PIXELS = 4096 * 2160;
export const MIN_EDGE = 160;
export const MAX_EDGE = 1920;
export const DEFAULT_MAX_EDGE = 1280;

const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mov', 'm4v', 'mkv', 'ogv']);

/** Mimes passed to HTMLVideoElement.canPlayType. */
export const VIDEO_INPUT_CODECS: readonly CodecCandidate[] = [
	{ id: 'mp4', label: 'MP4', mimes: ['video/mp4'] },
	{ id: 'webm', label: 'WebM', mimes: ['video/webm'] },
	{ id: 'mov', label: 'MOV', mimes: ['video/quicktime'] },
	{ id: 'mkv', label: 'MKV', mimes: ['video/x-matroska'] },
	{ id: 'ogv', label: 'OGV', mimes: ['video/ogg'] }
];

/** Same order as the recorder list: the first accepted codec is the one we write. */
export const VIDEO_OUTPUT_CODECS: readonly CodecCandidate[] = [
	{ id: 'vp9', label: 'WebM (VP9)', mimes: ['video/webm;codecs=vp9'] },
	{ id: 'vp8', label: 'WebM (VP8)', mimes: ['video/webm;codecs=vp8'] },
	{ id: 'webm', label: 'WebM', mimes: ['video/webm'] },
	{ id: 'h264', label: 'MP4 (H.264)', mimes: ['video/mp4;codecs=avc1.42E01E'] },
	{ id: 'mp4', label: 'MP4', mimes: ['video/mp4'] }
];

const VIDEO_MIMES: string[] = [];
for (const codec of VIDEO_OUTPUT_CODECS) {
	const mime = codec.mimes[0];
	if (mime !== undefined) {
		VIDEO_MIMES.push(mime);
	}
}

const AUDIO_MIMES = [
	'video/webm;codecs=vp9,opus',
	'video/webm;codecs=vp8,opus',
	'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
	'video/mp4'
];

export type FileRejectReason = 'not-video' | 'empty' | 'too-big';
export type MetaRejectReason = 'too-long' | 'too-many-pixels' | 'unreadable';

export function looksLikeVideo(file: { name: string; type: string }): boolean {
	const type = file.type.toLowerCase();
	if (type.startsWith('audio/')) {
		return false;
	}
	if (type.startsWith('video/')) {
		return true;
	}
	const leaf = file.name.toLowerCase().split(/[/\\]/).pop() ?? '';
	const dot = leaf.lastIndexOf('.');
	if (dot < 0) {
		return false;
	}
	return VIDEO_EXTENSIONS.has(leaf.slice(dot + 1));
}

export function checkVideoFile(file: { name: string; type: string; size: number }):
	| { ok: true }
	| { ok: false; reason: FileRejectReason } {
	if (!looksLikeVideo(file)) {
		return { ok: false, reason: 'not-video' };
	}
	if (!Number.isFinite(file.size) || file.size <= 0) {
		return { ok: false, reason: 'empty' };
	}
	if (file.size > MAX_VIDEO_BYTES) {
		return { ok: false, reason: 'too-big' };
	}
	return { ok: true };
}

export function checkVideoMeta(meta: { duration: number; width: number; height: number }):
	| { ok: true; limit: number; capped: boolean }
	| { ok: false; reason: MetaRejectReason } {
	if (!Number.isFinite(meta.width) || !Number.isFinite(meta.height) || meta.width < 2 || meta.height < 2) {
		return { ok: false, reason: 'unreadable' };
	}
	if (meta.width * meta.height > MAX_SOURCE_PIXELS) {
		return { ok: false, reason: 'too-many-pixels' };
	}
	// Some WebM files never report a duration. Play at most the cap, then stop.
	if (meta.duration === Number.POSITIVE_INFINITY) {
		return { ok: true, limit: MAX_DURATION_SECONDS, capped: true };
	}
	if (!Number.isFinite(meta.duration) || meta.duration <= 0) {
		return { ok: false, reason: 'unreadable' };
	}
	if (meta.duration > MAX_DURATION_SECONDS) {
		return { ok: false, reason: 'too-long' };
	}
	return { ok: true, limit: meta.duration, capped: false };
}

export function clampMaxEdge(value: number): number {
	if (!Number.isFinite(value)) {
		return DEFAULT_MAX_EDGE;
	}
	const rounded = Math.round(value);
	if (rounded < MIN_EDGE) {
		return MIN_EDGE;
	}
	if (rounded > MAX_EDGE) {
		return MAX_EDGE;
	}
	return rounded;
}

function evenDimension(value: number): number {
	if (!Number.isFinite(value) || value <= 0) {
		return 2;
	}
	const rounded = Math.round(value);
	const even = rounded - (rounded % 2);
	if (even < 2) {
		return 2;
	}
	return even;
}

/** Fit inside the longest edge. Never upscales. Both sides stay even so encoders accept the frame. */
export function fitEven(width: number, height: number, maxEdge: number): { width: number; height: number } {
	if (width < 2 || height < 2) {
		return { width: 2, height: 2 };
	}
	const limit = Math.max(2, evenDimension(maxEdge));
	let nextWidth = width;
	let nextHeight = height;
	for (let attempt = 0; attempt < 4; attempt += 1) {
		const edge = Math.max(nextWidth, nextHeight);
		if (edge > limit) {
			const scale = limit / edge;
			nextWidth = evenDimension(nextWidth * scale);
			nextHeight = evenDimension(nextHeight * scale);
		} else {
			nextWidth = evenDimension(nextWidth);
			nextHeight = evenDimension(nextHeight);
		}
		if (nextWidth % 2 === 0 && nextHeight % 2 === 0 && Math.max(nextWidth, nextHeight) <= limit) {
			return { width: nextWidth, height: nextHeight };
		}
	}
	return {
		width: Math.max(2, Math.min(evenDimension(nextWidth), limit)),
		height: Math.max(2, Math.min(evenDimension(nextHeight), limit))
	};
}

/** Bits per second for the picture. 720p at quality 70 lands near 1.7 Mbps. */
export function targetBitrate(width: number, height: number, qualityPercent: number): number {
	const quality = Math.min(100, Math.max(1, qualityPercent)) / 100;
	const pixels = Math.max(1, width * height);
	const reference = 1_500_000 * (pixels / (1280 * 720));
	const factor = 0.3 + quality * 1.2;
	const raw = reference * factor;
	return Math.round(Math.min(8_000_000, Math.max(120_000, raw)));
}

/**
 * Chrome gives some short WebM files a sub-millisecond duration. play() then
 * rejects with AbortError because playback has already ended. The decoded
 * frame can still be held and recorded.
 */
export function playbackInterruptedByEnd(videoEnded: boolean, errorName: string | undefined): boolean {
	if (videoEnded) {
		return true;
	}
	return errorName === 'AbortError';
}

/** Prefer a mime that can carry audio when the clip has an audio track. Fall back to picture-only. */
export function chooseRecorderMime(supported: (mime: string) => boolean, withAudio: boolean): string | undefined {
	const lists = withAudio ? [AUDIO_MIMES, VIDEO_MIMES] : [VIDEO_MIMES];
	for (const list of lists) {
		for (const mime of list) {
			if (supported(mime)) {
				return mime;
			}
		}
	}
	return undefined;
}

export function containerExtension(mime: string): 'mp4' | 'webm' {
	if (mime.startsWith('video/mp4')) {
		return 'mp4';
	}
	return 'webm';
}

export type OutputCodec = 'VP9' | 'VP8' | 'H.264';

/** Container and codec this browser will actually write for a recorder mime. */
export function outputFormat(mime: string): { container: 'mp4' | 'webm'; codec: OutputCodec | undefined } {
	const container = containerExtension(mime);
	const normalized = mime.toLowerCase();
	if (normalized.includes('vp9')) {
		return { container, codec: 'VP9' };
	}
	if (normalized.includes('vp8')) {
		return { container, codec: 'VP8' };
	}
	if (normalized.includes('avc1')) {
		return { container, codec: 'H.264' };
	}
	return { container, codec: undefined };
}

export function outputFileName(originalName: string, extension: 'mp4' | 'webm'): string {
	const leaf = originalName.replaceAll('\\', '/').split('/').pop() ?? '';
	const trimmed = leaf.replace(/[\u0000-\u001f]/g, '').trim();
	const dot = trimmed.lastIndexOf('.');
	const stem = dot > 0 ? trimmed.slice(0, dot) : trimmed;
	const safe = stem.trim();
	const base = safe === '' || safe === '.' || safe === '..' ? 'video' : safe;
	return `${base}.${extension}`;
}

export function formatClock(seconds: number): string {
	if (seconds > 0 && seconds < 0.5) {
		return '0:01';
	}
	const total = Math.max(0, Math.round(seconds));
	const minutes = Math.floor(total / 60);
	const remain = total % 60;
	return `${minutes}:${remain.toString().padStart(2, '0')}`;
}

/** Percentage saved relative to the original (negative when the result is larger). */
export function percentSaved(original: number, result: number): number {
	if (original <= 0) {
		return 0;
	}
	return Math.round(((original - result) / original) * 1000) / 10;
}

export function formatPercent(value: number): string {
	const sign = value > 0 ? '-' : value < 0 ? '+' : '';
	return `${sign}${Math.abs(value).toFixed(1)}%`;
}
