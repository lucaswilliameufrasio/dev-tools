/**
 * Local audio edits. The browser decodes the file with AudioContext; the export
 * is 16-bit PCM WAV written here, so the format is the same in every browser
 * and this tool ships no encoder library. MediaRecorder was set aside: the
 * container would vary by browser and the encode would run in real time.
 * Caps exist because decoded samples are much larger than the file on disk.
 */

import type { CodecCandidate } from '#lib/tools/codecSupport.js';

export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
export const MAX_DURATION_SECONDS = 600;
export const MAX_CHANNELS = 2;
/** Float32 samples kept after decode. */
export const MAX_PCM_BYTES = 96 * 1024 * 1024;
/** Peak normalize target, -1 dBFS, so the export does not sit on the rail. */
export const TARGET_PEAK = 10 ** (-1 / 20);

const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'wave', 'ogg', 'oga', 'm4a', 'aac', 'flac', 'opus', 'weba']);

/** Mimes passed to HTMLAudioElement.canPlayType. Several spellings cover picky browsers. */
export const AUDIO_INPUT_CODECS: readonly CodecCandidate[] = [
	{ id: 'mp3', label: 'MP3', mimes: ['audio/mpeg'] },
	{ id: 'wav', label: 'WAV', mimes: ['audio/wav', 'audio/wave', 'audio/x-wav'] },
	{ id: 'ogg', label: 'OGG', mimes: ['audio/ogg; codecs="vorbis"', 'audio/ogg'] },
	{ id: 'm4a', label: 'M4A', mimes: ['audio/mp4; codecs="mp4a.40.2"', 'audio/mp4'] },
	{ id: 'aac', label: 'AAC', mimes: ['audio/aac'] },
	{ id: 'flac', label: 'FLAC', mimes: ['audio/flac'] },
	{ id: 'opus', label: 'Opus', mimes: ['audio/ogg; codecs="opus"', 'audio/opus'] },
	{ id: 'weba', label: 'WEBA', mimes: ['audio/webm; codecs="opus"', 'audio/webm'] }
];

/** The writer always emits this. It does not depend on what the browser can encode. */
export const AUDIO_OUTPUT = { id: 'wav-pcm', label: 'WAV PCM' };

export type FileRejectReason = 'not-audio' | 'empty' | 'too-big';
export type MetaRejectReason = 'too-long' | 'too-many-channels' | 'too-heavy' | 'unreadable';

export type Pcm = {
	sampleRate: number;
	channels: Float32Array[];
};

export type AudioEdit = {
	startSeconds: number;
	endSeconds: number;
	gainDb: number;
	normalize: boolean;
	fadeInSeconds: number;
	fadeOutSeconds: number;
};

export function looksLikeAudio(file: { name: string; type: string }): boolean {
	const type = file.type.toLowerCase();
	if (type.startsWith('video/')) {
		return false;
	}
	if (type.startsWith('audio/')) {
		return true;
	}
	const leaf = file.name.toLowerCase().split(/[/\\]/).pop() ?? '';
	const dot = leaf.lastIndexOf('.');
	if (dot < 0) {
		return false;
	}
	return AUDIO_EXTENSIONS.has(leaf.slice(dot + 1));
}

export function checkAudioFile(file: { name: string; type: string; size: number }):
	| { ok: true }
	| { ok: false; reason: FileRejectReason } {
	if (!looksLikeAudio(file)) {
		return { ok: false, reason: 'not-audio' };
	}
	if (!Number.isFinite(file.size) || file.size <= 0) {
		return { ok: false, reason: 'empty' };
	}
	if (file.size > MAX_AUDIO_BYTES) {
		return { ok: false, reason: 'too-big' };
	}
	return { ok: true };
}

export function checkAudioMeta(meta: { duration: number; channels: number; sampleRate: number }):
	| { ok: true }
	| { ok: false; reason: MetaRejectReason } {
	if (
		!Number.isFinite(meta.duration) ||
		meta.duration <= 0 ||
		!Number.isFinite(meta.sampleRate) ||
		meta.sampleRate < 1000 ||
		meta.sampleRate > 192_000 ||
		!Number.isInteger(meta.channels)
	) {
		return { ok: false, reason: 'unreadable' };
	}
	if (meta.channels < 1 || meta.channels > MAX_CHANNELS) {
		return { ok: false, reason: 'too-many-channels' };
	}
	if (meta.duration > MAX_DURATION_SECONDS) {
		return { ok: false, reason: 'too-long' };
	}
	const frames = Math.ceil(meta.duration * meta.sampleRate);
	if (frames * meta.channels * 4 > MAX_PCM_BYTES) {
		return { ok: false, reason: 'too-heavy' };
	}
	return { ok: true };
}

function clampSeconds(value: number, fallback: number, max: number): number {
	if (!Number.isFinite(value)) {
		return fallback;
	}
	if (value < 0) {
		return 0;
	}
	if (value > max) {
		return max;
	}
	return value;
}

function fadeGain(index: number, length: number, fadeIn: number, fadeOut: number): number {
	let gain = 1;
	if (fadeIn > 0 && index < fadeIn) {
		gain = index / fadeIn;
	}
	if (fadeOut > 0 && index > length - 1 - fadeOut) {
		const remaining = (length - 1 - index) / fadeOut;
		const out = remaining < 0 ? 0 : remaining;
		if (out < gain) {
			gain = out;
		}
	}
	return gain;
}

/** Trim, fade, gain, then optional peak normalize. The input buffers stay unchanged. */
export function editPcm(pcm: Pcm, edit: AudioEdit): Pcm {
	const frames = pcm.channels[0]?.length ?? 0;
	const rate = pcm.sampleRate;
	const duration = rate > 0 ? frames / rate : 0;
	const start = clampSeconds(edit.startSeconds, 0, duration);
	let end = clampSeconds(edit.endSeconds, duration, duration);
	if (end < start) {
		end = start;
	}
	const startFrame = Math.min(frames, Math.floor(start * rate));
	const endFrame = Math.min(frames, Math.ceil(end * rate));
	const length = Math.max(0, endFrame - startFrame);
	const next: Float32Array[] = [];
	for (const channel of pcm.channels) {
		next.push(channel.slice(startFrame, endFrame));
	}
	if (length === 0) {
		return { sampleRate: rate, channels: next };
	}

	let fadeIn = Math.round(Math.max(0, Number.isFinite(edit.fadeInSeconds) ? edit.fadeInSeconds : 0) * rate);
	let fadeOut = Math.round(Math.max(0, Number.isFinite(edit.fadeOutSeconds) ? edit.fadeOutSeconds : 0) * rate);
	if (fadeIn + fadeOut > length) {
		const scale = length / (fadeIn + fadeOut);
		fadeIn = Math.floor(fadeIn * scale);
		fadeOut = Math.floor(fadeOut * scale);
	}
	const gainDb = Number.isFinite(edit.gainDb) ? edit.gainDb : 0;
	const linear = 10 ** (gainDb / 20);
	let peak = 0;
	for (let index = 0; index < length; index += 1) {
		const envelope = fadeGain(index, length, fadeIn, fadeOut) * linear;
		for (const channel of next) {
			const sample = (channel[index] ?? 0) * envelope;
			channel[index] = sample;
			const abs = sample < 0 ? -sample : sample;
			if (abs > peak) {
				peak = abs;
			}
		}
	}
	if (edit.normalize && peak > 0) {
		const scale = TARGET_PEAK / peak;
		for (const channel of next) {
			for (let index = 0; index < channel.length; index += 1) {
				channel[index] = (channel[index] ?? 0) * scale;
			}
		}
	}
	return { sampleRate: rate, channels: next };
}

export function waveformPeaks(channels: Float32Array[], buckets: number): number[] {
	const frames = channels[0]?.length ?? 0;
	if (frames === 0 || buckets < 1) {
		return [];
	}
	const count = Math.min(buckets, frames);
	const peaks: number[] = [];
	for (let bucket = 0; bucket < count; bucket += 1) {
		const start = Math.floor((bucket * frames) / count);
		const end = Math.floor(((bucket + 1) * frames) / count);
		let peak = 0;
		for (let index = start; index < end; index += 1) {
			for (const channel of channels) {
				const sample = channel[index] ?? 0;
				const abs = sample < 0 ? -sample : sample;
				if (abs > peak) {
					peak = abs;
				}
			}
		}
		peaks.push(peak);
	}
	return peaks;
}

function writeAscii(view: DataView, offset: number, text: string): void {
	for (let index = 0; index < text.length; index += 1) {
		view.setUint8(offset + index, text.charCodeAt(index));
	}
}

/** 16-bit little-endian PCM. Samples outside [-1, 1] are clipped. */
export function encodeWav(pcm: Pcm): Uint8Array {
	const channelCount = pcm.channels.length;
	const frames = pcm.channels[0]?.length ?? 0;
	const blockAlign = channelCount * 2;
	const dataSize = frames * blockAlign;
	const bytes = new Uint8Array(44 + dataSize);
	const view = new DataView(bytes.buffer);
	writeAscii(view, 0, 'RIFF');
	view.setUint32(4, 36 + dataSize, true);
	writeAscii(view, 8, 'WAVE');
	writeAscii(view, 12, 'fmt ');
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, channelCount, true);
	view.setUint32(24, pcm.sampleRate, true);
	view.setUint32(28, pcm.sampleRate * blockAlign, true);
	view.setUint16(32, blockAlign, true);
	view.setUint16(34, 16, true);
	writeAscii(view, 36, 'data');
	view.setUint32(40, dataSize, true);
	let offset = 44;
	for (let index = 0; index < frames; index += 1) {
		for (let channel = 0; channel < channelCount; channel += 1) {
			const sample = pcm.channels[channel]?.[index] ?? 0;
			const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;
			const integer = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
			view.setInt16(offset, integer, true);
			offset += 2;
		}
	}
	return bytes;
}

export function outputFileName(originalName: string): string {
	const leaf = originalName.replaceAll('\\', '/').split('/').pop() ?? '';
	const trimmed = leaf.replace(/[\u0000-\u001f]/g, '').trim();
	const dot = trimmed.lastIndexOf('.');
	const stem = dot > 0 ? trimmed.slice(0, dot) : trimmed;
	const safe = stem.trim();
	const base = safe === '' || safe === '.' || safe === '..' ? 'audio' : safe;
	return `${base}.wav`;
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

export function formatSeconds(seconds: number): string {
	if (!Number.isFinite(seconds) || seconds < 0) {
		return '0.00 s';
	}
	return `${seconds.toFixed(2)} s`;
}

export function pcmDuration(pcm: Pcm): number {
	const frames = pcm.channels[0]?.length ?? 0;
	if (pcm.sampleRate <= 0) {
		return 0;
	}
	return frames / pcm.sampleRate;
}
