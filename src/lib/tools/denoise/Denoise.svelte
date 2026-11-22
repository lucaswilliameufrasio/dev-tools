<script lang="ts">
	import { onDestroy, onMount, tick } from 'svelte';
	import { formatBytes } from '#lib/download.js';
	import { t } from '#lib/i18n/index.svelte.js';
	import { codecSupport, markChosen, pendingCodecs, type CodecView } from '#lib/tools/codecSupport.js';
	import Notice from '#lib/ui/Notice.svelte';
	import {
		AUDIO_OUTPUT,
		MAX_AUDIO_BYTES,
		MAX_DURATION_SECONDS as MAX_AUDIO_SECONDS,
		MAX_PCM_BYTES,
		checkAudioMeta,
		encodeWav,
		formatSeconds,
		pcmDuration,
		type Pcm
	} from '#lib/tools/audio/audio.js';
	import {
		MAX_DURATION_SECONDS as MAX_VIDEO_SECONDS,
		VIDEO_OUTPUT_CODECS,
		checkVideoMeta,
		chooseRecorderMime,
		fitEven,
		outputFormat,
		playbackInterruptedByEnd,
		targetBitrate
	} from '#lib/tools/video/video.js';
	import {
		DEFAULT_NOISE_SECONDS,
		DEFAULT_STRENGTH,
		MAX_VIDEO_BYTES,
		PICTURE_MAX_EDGE,
		PICTURE_QUALITY,
		classifyMedia,
		denoiseAudioName,
		denoiseFrame,
		denoisePcm,
		denoiseVideoName,
		dropSilentChannels,
		resampleLinear,
		type FileRejectReason,
		type MediaKind
	} from './denoise.js';

	type RejectReason =
		| FileRejectReason
		| 'too-long'
		| 'too-many-channels'
		| 'too-heavy'
		| 'too-many-pixels'
		| 'unreadable';
	type ProcessFailure = 'export' | 'no-audio' | 'no-recorder' | 'no-capture' | 'play';
	type Note = 'only-first' | 'audio-skipped' | 'capture-skipped';
	type Loaded = {
		file: File;
		url: string;
		kind: MediaKind;
		duration: number;
		sampleRate: number;
		channels: number;
		width: number;
		height: number;
		capped: boolean;
	};
	type Phase =
		| { type: 'empty' }
		| { type: 'rejected'; reason: RejectReason }
		| ({ type: 'opening' } & Pick<Loaded, 'file' | 'url' | 'kind'>)
		| ({ type: 'ready' } & Loaded)
		| ({ type: 'working'; step: 'decode' | 'audio' | 'picture'; progress: number } & Loaded)
		| ({
				type: 'done';
				resultUrl: string;
				resultBytes: number;
				resultKind: 'wav' | 'mp4' | 'webm';
				resultFormat: string;
		  } & Loaded)
		| ({ type: 'failed'; reason: ProcessFailure } & Loaded);

	type Capture =
		| { ok: true; pcm: Pcm }
		| { ok: false; reason: 'no-audio' | 'no-capture' | 'cancelled' | 'play' };

	let phase = $state<Phase>({ type: 'empty' });
	let note = $state<Note | undefined>(undefined);
	let dragging = $state(false);
	let strength = $state(Math.round(DEFAULT_STRENGTH * 100));
	let noiseSeconds = $state(DEFAULT_NOISE_SECONDS);
	let cleanAudio = $state(true);
	let cleanPicture = $state(true);
	let videoOutput = $state<CodecView[]>(pendingCodecs(VIDEO_OUTPUT_CODECS));
	let recorderSupport = $state<'pending' | 'ready' | 'missing'>('pending');
	let videoEl = $state<HTMLVideoElement | undefined>(undefined);
	let probeTimer: ReturnType<typeof setTimeout> | undefined;
	let recorder: MediaRecorder | undefined;
	let extraTracks: MediaStreamTrack[] = [];
	let frameId = 0;
	let audioContext: AudioContext | undefined;
	let mediaSource: MediaElementAudioSourceNode | undefined;
	let routedUrl: string | undefined;
	let sourceConnected = false;
	let job = 0;
	let samples: Pcm | undefined;

	const audioOutput: CodecView[] = [{ id: AUDIO_OUTPUT.id, label: AUDIO_OUTPUT.label, accepted: true, chosen: true }];
	const media = $derived(
		phase.type === 'opening' ||
			phase.type === 'ready' ||
			phase.type === 'working' ||
			phase.type === 'done' ||
			phase.type === 'failed'
			? phase
			: undefined
	);
	const editable = $derived(
		phase.type === 'ready' || phase.type === 'done' || phase.type === 'failed' ? phase : undefined
	);
	const busy = $derived(phase.type === 'working' || phase.type === 'opening');

	onMount(() => {
		videoOutput = markChosen(
			codecSupport(VIDEO_OUTPUT_CODECS, (mime) => {
				return typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(mime);
			})
		);
		const mime = chooseRecorderMime((candidate) => {
			return typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(candidate);
		}, false);
		const canvas = document.createElement('canvas');
		if (mime !== undefined && typeof canvas.captureStream === 'function') {
			recorderSupport = 'ready';
		} else {
			recorderSupport = 'missing';
		}
	});

	onDestroy(() => {
		job += 1;
		clearProbeTimer();
		releaseJob();
		closeAudio();
		if (phase.type !== 'empty' && phase.type !== 'rejected') {
			URL.revokeObjectURL(phase.url);
		}
		if (phase.type === 'done') {
			URL.revokeObjectURL(phase.resultUrl);
		}
	});

	function codecStatus(codec: CodecView): string {
		if (codec.accepted === undefined) {
			return codec.label;
		}
		if (codec.chosen) {
			return `${codec.label}, ${t('denoise.codecChosen')}`;
		}
		if (codec.accepted) {
			return `${codec.label}, ${t('denoise.codecYes')}`;
		}
		return `${codec.label}, ${t('denoise.codecNo')}`;
	}

	function clearProbeTimer(): void {
		if (probeTimer !== undefined) {
			clearTimeout(probeTimer);
			probeTimer = undefined;
		}
	}

	function releaseJob(): void {
		if (frameId !== 0) {
			cancelAnimationFrame(frameId);
			frameId = 0;
		}
		if (videoEl !== undefined) {
			videoEl.pause();
		}
		const current = recorder;
		recorder = undefined;
		if (current !== undefined && current.state !== 'inactive') {
			current.stop();
		}
		for (const track of extraTracks) {
			track.stop();
		}
		extraTracks = [];
	}

	function closeAudio(): void {
		const context = audioContext;
		audioContext = undefined;
		mediaSource = undefined;
		routedUrl = undefined;
		sourceConnected = false;
		if (context !== undefined && context.state !== 'closed') {
			void context.close();
		}
	}

	function snapshot(current: Loaded): Loaded {
		return {
			file: current.file,
			url: current.url,
			kind: current.kind,
			duration: current.duration,
			sampleRate: current.sampleRate,
			channels: current.channels,
			width: current.width,
			height: current.height,
			capped: current.capped
		};
	}

	function rejectionMessage(reason: RejectReason): string {
		if (reason === 'unsupported') {
			return t('denoise.errUnsupported');
		}
		if (reason === 'empty') {
			return t('denoise.errEmpty');
		}
		if (reason === 'too-big-audio') {
			return t('denoise.errTooBigAudio', { size: formatBytes(MAX_AUDIO_BYTES) });
		}
		if (reason === 'too-big-video') {
			return t('denoise.errTooBigVideo', { size: formatBytes(MAX_VIDEO_BYTES) });
		}
		if (reason === 'too-long') {
			return t('denoise.errTooLong', { audio: MAX_AUDIO_SECONDS, video: MAX_VIDEO_SECONDS });
		}
		if (reason === 'too-many-channels') {
			return t('denoise.errChannels');
		}
		if (reason === 'too-heavy') {
			return t('denoise.errHeavy', { memory: formatBytes(MAX_PCM_BYTES) });
		}
		if (reason === 'too-many-pixels') {
			return t('denoise.errPixels');
		}
		return t('denoise.errUnreadable');
	}

	function failureMessage(reason: ProcessFailure): string {
		if (reason === 'no-audio') {
			return t('denoise.errNoAudio');
		}
		if (reason === 'no-recorder') {
			return t('denoise.errNoRecorder');
		}
		if (reason === 'no-capture') {
			return t('denoise.errNoCapture');
		}
		if (reason === 'play') {
			return t('denoise.errPlay');
		}
		return t('denoise.errExport');
	}

	function workingLabel(step: 'decode' | 'audio' | 'picture', progress: number): string {
		if (step === 'audio') {
			return t('denoise.workingAudio', { progress });
		}
		if (step === 'picture') {
			return t('denoise.workingPicture', { progress });
		}
		return t('denoise.workingDecode');
	}

	function downloadText(kind: 'wav' | 'mp4' | 'webm'): string {
		if (kind === 'mp4') {
			return t('denoise.downloadMp4');
		}
		if (kind === 'webm') {
			return t('denoise.downloadWebm');
		}
		return t('denoise.downloadWav');
	}

	function formatName(mime: string): string {
		const described = outputFormat(mime);
		const container = described.container === 'mp4' ? t('denoise.formatMp4') : t('denoise.formatWebm');
		if (described.codec === undefined) {
			return container;
		}
		return `${container} (${described.codec})`;
	}

	function optionsFromUi(): { strength: number; noiseSeconds: number } {
		return { strength: Number(strength) / 100, noiseSeconds: Number(noiseSeconds) };
	}

	function wavUrl(pcm: Pcm): { url: string; bytes: number } {
		const encoded = encodeWav(pcm);
		const copy = new ArrayBuffer(encoded.byteLength);
		new Uint8Array(copy).set(encoded);
		return { url: URL.createObjectURL(new Blob([copy], { type: 'audio/wav' })), bytes: encoded.byteLength };
	}

	function readCaptureStream(video: HTMLVideoElement): MediaStream | undefined {
		const direct: unknown = Reflect.get(video, 'captureStream');
		const prefixed: unknown = Reflect.get(video, 'mozCaptureStream');
		const candidate = typeof direct === 'function' ? direct : prefixed;
		if (typeof candidate !== 'function') {
			return undefined;
		}
		const stream: unknown = candidate.call(video);
		if (stream instanceof MediaStream) {
			return stream;
		}
		return undefined;
	}

	function wait(ms: number): Promise<void> {
		return new Promise((resolve) => {
			setTimeout(resolve, ms);
		});
	}

	function waitForSeek(video: HTMLVideoElement): Promise<void> {
		if (video.currentTime < 0.05 && video.readyState >= 2) {
			return Promise.resolve();
		}
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				finish(new Error('seek'));
			}, 2000);
			const finish = (error?: Error) => {
				clearTimeout(timer);
				video.removeEventListener('seeked', onSeeked);
				video.removeEventListener('error', onError);
				if (error === undefined) {
					resolve();
					return;
				}
				reject(error);
			};
			const onSeeked = () => {
				finish();
			};
			const onError = () => {
				finish(new Error('seek'));
			};
			video.addEventListener('seeked', onSeeked);
			video.addEventListener('error', onError);
			video.currentTime = 0;
		});
	}

	function waitForEnd(
		video: HTMLVideoElement,
		duration: number,
		capped: boolean,
		cancelled: () => boolean,
		onProgress: (progress: number) => void
	): Promise<void> {
		return new Promise((resolve) => {
			const finish = () => {
				video.removeEventListener('ended', finish);
				video.removeEventListener('timeupdate', onTime);
				resolve();
			};
			const onTime = () => {
				if (cancelled()) {
					video.pause();
					finish();
					return;
				}
				if (duration > 0) {
					onProgress(Math.min(100, Math.round((video.currentTime / duration) * 100)));
				}
				if (capped && video.currentTime >= duration) {
					video.pause();
					finish();
				}
			};
			video.addEventListener('ended', finish);
			video.addEventListener('timeupdate', onTime);
			if (video.ended || video.paused) {
				finish();
			}
		});
	}

	function requestCanvasFrame(track: MediaStreamTrack): void {
		const request = Reflect.get(track, 'requestFrame');
		if (typeof request === 'function') {
			request.call(track);
		}
	}

	function ensureSource(video: HTMLVideoElement, url: string): MediaElementAudioSourceNode | undefined {
		if (mediaSource !== undefined && routedUrl === url && audioContext !== undefined && audioContext.state !== 'closed') {
			return mediaSource;
		}
		closeAudio();
		const context = new AudioContext();
		try {
			const source = context.createMediaElementSource(video);
			audioContext = context;
			mediaSource = source;
			routedUrl = url;
			return source;
		} catch {
			// The element can only be routed once. A new file replaces the element.
			void context.close();
			return undefined;
		}
	}

	function mergeParts(parts: Float32Array[][]): Float32Array[] {
		const channels: Float32Array[] = [];
		for (const pieces of parts) {
			let total = 0;
			for (const piece of pieces) {
				total += piece.length;
			}
			const merged = new Float32Array(total);
			let offset = 0;
			for (const piece of pieces) {
				merged.set(piece, offset);
				offset += piece.length;
			}
			channels.push(merged);
		}
		return channels;
	}

	async function captureSoundtrack(
		video: HTMLVideoElement,
		loaded: Loaded,
		cancelled: () => boolean,
		onProgress: (progress: number) => void
	): Promise<Capture> {
		const context = audioContext;
		const source = ensureSource(video, loaded.url);
		if (source === undefined || audioContext === undefined) {
			return { ok: false, reason: 'no-capture' };
		}
		const live = audioContext;
		if (context !== live && live.state === 'suspended') {
			await live.resume();
		}
		if (live.state === 'suspended') {
			await live.resume();
		}
		if (typeof live.createScriptProcessor !== 'function') {
			return { ok: false, reason: 'no-capture' };
		}
		const processor = live.createScriptProcessor(4096, 2, 2);
		const silent = live.createGain();
		silent.gain.value = 0;
		if (sourceConnected) {
			source.disconnect();
		}
		source.connect(processor);
		processor.connect(silent);
		silent.connect(live.destination);
		sourceConnected = true;
		const parts: Float32Array[][] = [[], []];
		let peak = 0;
		processor.onaudioprocess = (event) => {
			for (let channel = 0; channel < 2; channel += 1) {
				const data = event.inputBuffer.getChannelData(channel);
				parts[channel]?.push(new Float32Array(data));
				if (peak >= 1e-4) {
					continue;
				}
				for (let index = 0; index < data.length; index += 1) {
					const value = data[index] ?? 0;
					const abs = value < 0 ? -value : value;
					if (abs > peak) {
						peak = abs;
					}
				}
			}
		};
		const stopGraph = () => {
			processor.onaudioprocess = null;
			source.disconnect();
			processor.disconnect();
			silent.disconnect();
			sourceConnected = false;
		};
		try {
			await waitForSeek(video);
			if (cancelled()) {
				stopGraph();
				return { ok: false, reason: 'cancelled' };
			}
			await video.play();
		} catch (error) {
			const name = error instanceof Error ? error.name : undefined;
			if (!playbackInterruptedByEnd(video.ended, name)) {
				stopGraph();
				return { ok: false, reason: 'play' };
			}
		}
		const probe = Math.min(1200, Math.max(300, loaded.duration * 1000));
		await wait(probe);
		if (cancelled()) {
			video.pause();
			stopGraph();
			return { ok: false, reason: 'cancelled' };
		}
		const tracks = readCaptureStream(video)?.getAudioTracks().length ?? 0;
		const heard = tracks > 0 || peak >= 1e-4;
		if (!heard) {
			video.pause();
			stopGraph();
			return { ok: false, reason: 'no-audio' };
		}
		if (!video.ended && !video.paused) {
			await waitForEnd(video, loaded.duration, loaded.capped, cancelled, onProgress);
		}
		video.pause();
		stopGraph();
		if (cancelled()) {
			return { ok: false, reason: 'cancelled' };
		}
		const channels = dropSilentChannels(mergeParts(parts));
		const first = channels[0];
		if (first === undefined || first.length === 0) {
			return { ok: false, reason: 'no-audio' };
		}
		return { ok: true, pcm: { sampleRate: live.sampleRate, channels } };
	}

	function replacementTrack(pcm: Pcm): { track: MediaStreamTrack; start: () => void; stop: () => void } | undefined {
		const context = audioContext ?? new AudioContext();
		audioContext = context;
		const rate = context.sampleRate;
		const channels = pcm.channels.map((channel) => resampleLinear(channel, pcm.sampleRate, rate));
		const frames = channels[0]?.length ?? 0;
		if (frames === 0) {
			return undefined;
		}
		const buffer = context.createBuffer(channels.length, frames, rate);
		for (let index = 0; index < channels.length; index += 1) {
			const channel = channels[index];
			if (channel === undefined) {
				continue;
			}
			const copy = new Float32Array(channel.length);
			for (let sample = 0; sample < channel.length; sample += 1) {
				copy[sample] = channel[sample] ?? 0;
			}
			buffer.copyToChannel(copy, index);
		}
		const destination = context.createMediaStreamDestination();
		const node = context.createBufferSource();
		node.buffer = buffer;
		node.connect(destination);
		const track = destination.stream.getAudioTracks()[0];
		if (track === undefined) {
			return undefined;
		}
		return {
			track,
			start: () => {
				node.start();
			},
			stop: () => {
				if (node.buffer !== null) {
					try {
						node.stop();
					} catch {
						// stop throws when the node was already stopped or never started.
					}
				}
			}
		};
	}

	function recordPicture(
		video: HTMLVideoElement,
		loaded: Loaded,
		smooth: boolean,
		amount: number,
		soundtrack: Pcm | undefined,
		cancelled: () => boolean,
		onProgress: (progress: number) => void
	): Promise<Blob | undefined> {
		const size = fitEven(loaded.width, loaded.height, PICTURE_MAX_EDGE);
		const canvas = document.createElement('canvas');
		canvas.width = size.width;
		canvas.height = size.height;
		const context = canvas.getContext('2d', { alpha: false });
		if (context === null || typeof canvas.captureStream !== 'function') {
			return Promise.reject(new Error('recorder'));
		}
		const replacement = soundtrack === undefined ? undefined : replacementTrack(soundtrack);
		return new Promise((resolve, reject) => {
			let settled = false;
			let drawing = true;
			let startedAt = 0;
			const onEnded = () => {
				const elapsed = startedAt === 0 ? 0 : performance.now() - startedAt;
				const waitMs = Math.max(0, 400 - elapsed);
				setTimeout(() => {
					if (recorder !== undefined && recorder.state === 'recording') {
						recorder.stop();
					}
				}, waitMs);
			};
			const stopTracks = () => {
				replacement?.stop();
				for (const track of extraTracks) {
					track.stop();
				}
				extraTracks = [];
			};
			const finish = (value: Blob | undefined, error?: Error) => {
				if (settled) {
					return;
				}
				settled = true;
				drawing = false;
				if (frameId !== 0) {
					cancelAnimationFrame(frameId);
					frameId = 0;
				}
				video.removeEventListener('ended', onEnded);
				video.removeEventListener('timeupdate', onTime);
				if (recorder !== undefined && recorder.state === 'recording') {
					recorder.stop();
				}
				stopTracks();
				recorder = undefined;
				if (error !== undefined) {
					reject(error);
					return;
				}
				resolve(value);
			};
			const onTime = () => {
				if (loaded.duration > 0) {
					onProgress(Math.min(100, Math.round((video.currentTime / loaded.duration) * 100)));
				}
				if (loaded.capped && video.currentTime >= loaded.duration) {
					video.pause();
					onEnded();
				}
			};
			const captured = soundtrack === undefined && routedUrl !== loaded.url ? readCaptureStream(video) : undefined;
			const audioTracks = captured === undefined ? [] : captured.getAudioTracks();
			const withAudio = replacement !== undefined || audioTracks.length > 0;
			const mime = chooseRecorderMime((candidate) => {
				return typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(candidate);
			}, withAudio);
			if (mime === undefined) {
				reject(new Error('recorder'));
				return;
			}
			const carriesAudio = mime.includes('opus') || mime.includes('mp4a');
			const usedAudio = !carriesAudio ? [] : replacement !== undefined ? [replacement.track] : audioTracks;
			const canvasStream = canvas.captureStream(0);
			const canvasTrack = canvasStream.getVideoTracks()[0];
			if (canvasTrack === undefined) {
				reject(new Error('recorder'));
				return;
			}
			extraTracks = [canvasTrack, ...usedAudio];
			const mixed = new MediaStream(extraTracks);
			let next: MediaRecorder;
			try {
				const recorderOptions: MediaRecorderOptions = {
					mimeType: mime,
					videoBitsPerSecond: targetBitrate(size.width, size.height, PICTURE_QUALITY)
				};
				if (usedAudio.length > 0) {
					recorderOptions.audioBitsPerSecond = 96_000;
				}
				next = new MediaRecorder(mixed, recorderOptions);
			} catch (error) {
				stopTracks();
				reject(error instanceof Error ? error : new Error('recorder'));
				return;
			}
			recorder = next;
			const chunks: Blob[] = [];
			next.addEventListener('dataavailable', (event) => {
				if (event.data.size > 0) {
					chunks.push(event.data);
				}
			});
			next.addEventListener('error', () => {
				finish(undefined, new Error('recorder'));
			});
			next.addEventListener('stop', () => {
				if (cancelled()) {
					finish(undefined);
					return;
				}
				const type = next.mimeType === '' ? mime : next.mimeType;
				finish(new Blob(chunks, { type }));
			});
			video.addEventListener('ended', onEnded);
			video.addEventListener('timeupdate', onTime);
			const draw = () => {
				if (!drawing || cancelled()) {
					return;
				}
				context.drawImage(video, 0, 0, size.width, size.height);
				if (smooth && amount > 0) {
					const frame = context.getImageData(0, 0, size.width, size.height);
					const cleaned = denoiseFrame(frame.data, size.width, size.height, amount);
					frame.data.set(cleaned);
					context.putImageData(frame, 0, 0);
				}
				requestCanvasFrame(canvasTrack);
				frameId = requestAnimationFrame(draw);
			};
			const startPlayback = async () => {
				await waitForSeek(video);
				if (cancelled()) {
					finish(undefined);
					return;
				}
				context.drawImage(video, 0, 0, size.width, size.height);
				requestCanvasFrame(canvasTrack);
				next.start(250);
				startedAt = performance.now();
				replacement?.start();
				let playError: unknown;
				try {
					await video.play();
				} catch (error) {
					playError = error;
				}
				const errorName = playError instanceof Error ? playError.name : undefined;
				if (playError !== undefined && !playbackInterruptedByEnd(video.ended, errorName)) {
					throw playError instanceof Error ? playError : new Error('play');
				}
				draw();
				if (playError !== undefined || video.ended) {
					onEnded();
				}
			};
			startPlayback().catch((error: unknown) => {
				finish(undefined, error instanceof Error ? error : new Error('play'));
			});
		});
	}

	function armProbeTimer(url: string): void {
		clearProbeTimer();
		probeTimer = setTimeout(() => {
			probeTimer = undefined;
			if (phase.type !== 'opening' || phase.url !== url) {
				return;
			}
			phase = { type: 'rejected', reason: 'unreadable' };
			URL.revokeObjectURL(url);
		}, 2000);
	}

	async function openAudio(file: File, url: string, token: number): Promise<void> {
		try {
			const context = new AudioContext();
			const bytes = await file.arrayBuffer();
			const decoded = await context.decodeAudioData(bytes.slice(0));
			const channels: Float32Array[] = [];
			for (let index = 0; index < decoded.numberOfChannels; index += 1) {
				channels.push(new Float32Array(decoded.getChannelData(index)));
			}
			const pcm = { sampleRate: decoded.sampleRate, channels };
			await context.close();
			if (token !== job) {
				URL.revokeObjectURL(url);
				return;
			}
			const admission = checkAudioMeta({
				duration: pcmDuration(pcm),
				channels: channels.length,
				sampleRate: decoded.sampleRate
			});
			if (!admission.ok) {
				phase = { type: 'rejected', reason: admission.reason };
				URL.revokeObjectURL(url);
				return;
			}
			samples = pcm;
			phase = {
				type: 'ready',
				file,
				url,
				kind: 'audio',
				duration: pcmDuration(pcm),
				sampleRate: decoded.sampleRate,
				channels: channels.length,
				width: 0,
				height: 0,
				capped: false
			};
		} catch {
			// decodeAudioData rejects files the browser cannot play.
			if (token !== job) {
				URL.revokeObjectURL(url);
				return;
			}
			phase = { type: 'rejected', reason: 'unreadable' };
			URL.revokeObjectURL(url);
		}
	}

	function openFile(file: File): void {
		const token = ++job;
		note = undefined;
		clearProbeTimer();
		releaseJob();
		closeAudio();
		samples = undefined;
		if (phase.type !== 'empty' && phase.type !== 'rejected') {
			URL.revokeObjectURL(phase.url);
		}
		if (phase.type === 'done') {
			URL.revokeObjectURL(phase.resultUrl);
		}
		const admission = classifyMedia({ name: file.name, type: file.type, size: file.size });
		if (!admission.ok) {
			phase = { type: 'rejected', reason: admission.reason };
			return;
		}
		const url = URL.createObjectURL(file);
		phase = { type: 'opening', file, url, kind: admission.kind };
		if (admission.kind === 'audio') {
			void openAudio(file, url, token);
			return;
		}
		armProbeTimer(url);
	}

	function take(list: FileList): void {
		const file = list.item(0);
		if (file === null) {
			return;
		}
		note = list.length > 1 ? 'only-first' : undefined;
		openFile(file);
	}

	function onPick(event: Event): void {
		const input = event.currentTarget;
		if (!(input instanceof HTMLInputElement) || input.files === null || input.files.length === 0) {
			return;
		}
		take(input.files);
		input.value = '';
	}

	function onDrop(event: DragEvent): void {
		event.preventDefault();
		dragging = false;
		const transfer = event.dataTransfer;
		if (transfer === null || transfer.files.length === 0) {
			return;
		}
		take(transfer.files);
	}

	function clear(): void {
		job += 1;
		note = undefined;
		clearProbeTimer();
		releaseJob();
		closeAudio();
		samples = undefined;
		if (phase.type !== 'empty' && phase.type !== 'rejected') {
			URL.revokeObjectURL(phase.url);
		}
		if (phase.type === 'done') {
			URL.revokeObjectURL(phase.resultUrl);
		}
		phase = { type: 'empty' };
	}

	function readMeta(): void {
		if (phase.type !== 'opening' || phase.kind !== 'video' || videoEl === undefined) {
			return;
		}
		const width = videoEl.videoWidth;
		const height = videoEl.videoHeight;
		if (width === 0 || height === 0) {
			return;
		}
		const admission = checkVideoMeta({ duration: videoEl.duration, width, height });
		const file = phase.file;
		const url = phase.url;
		if (!admission.ok) {
			clearProbeTimer();
			phase = { type: 'rejected', reason: admission.reason };
			URL.revokeObjectURL(url);
			return;
		}
		clearProbeTimer();
		phase = {
			type: 'ready',
			file,
			url,
			kind: 'video',
			duration: admission.limit,
			sampleRate: 0,
			channels: 0,
			width,
			height,
			capped: admission.capped
		};
	}

	function onVideoError(): void {
		if (phase.type !== 'opening' || phase.kind !== 'video') {
			return;
		}
		clearProbeTimer();
		const url = phase.url;
		phase = { type: 'rejected', reason: 'unreadable' };
		URL.revokeObjectURL(url);
	}

	function report(token: number, progress: number): void {
		if (token !== job || phase.type !== 'working' || phase.progress === progress) {
			return;
		}
		phase = { ...phase, progress };
	}

	async function start(): Promise<void> {
		const current = phase;
		if (current.type !== 'ready' && current.type !== 'done' && current.type !== 'failed') {
			return;
		}
		const token = ++job;
		note = undefined;
		if (current.type === 'done') {
			URL.revokeObjectURL(current.resultUrl);
		}
		const base = snapshot(current);
		const edited = optionsFromUi();
		const wantAudio = cleanAudio;
		const wantPicture = cleanPicture && current.kind === 'video' && recorderSupport === 'ready';
		if (current.kind === 'video' && cleanPicture && recorderSupport !== 'ready' && !wantAudio) {
			phase = { ...base, type: 'failed', reason: 'no-recorder' };
			return;
		}
		if (current.kind === 'video' && !wantAudio && !wantPicture) {
			return;
		}
		try {
			if (current.kind === 'audio') {
				const decoded = samples;
				if (decoded === undefined) {
					phase = { ...base, type: 'failed', reason: 'export' };
					return;
				}
				phase = { ...base, type: 'working', step: 'decode', progress: 0 };
				await tick();
				const cleaned = await denoisePcm(decoded, edited, () => token !== job);
				if (token !== job || cleaned === undefined) {
					return;
				}
				const result = wavUrl(cleaned);
				phase = {
					...base,
					type: 'done',
					resultUrl: result.url,
					resultBytes: result.bytes,
					resultKind: 'wav',
					resultFormat: t('denoise.formatWav')
				};
				return;
			}
			const video = videoEl;
			if (video === undefined) {
				phase = { ...base, type: 'failed', reason: 'play' };
				return;
			}
			let soundtrack: Pcm | undefined;
			if (wantAudio) {
				phase = { ...base, type: 'working', step: 'audio', progress: 0 };
				await tick();
				const captured = await captureSoundtrack(video, base, () => token !== job, (progress) => {
					report(token, progress);
				});
				if (token !== job) {
					return;
				}
				if (!captured.ok && captured.reason === 'cancelled') {
					return;
				}
				if (!captured.ok) {
					if (!wantPicture) {
						const reason = captured.reason === 'cancelled' ? 'export' : captured.reason;
						phase = { ...base, type: 'failed', reason };
						return;
					}
					note = captured.reason === 'no-capture' ? 'capture-skipped' : 'audio-skipped';
				} else {
					phase = { ...base, type: 'working', step: 'decode', progress: 0 };
					const cleaned = await denoisePcm(captured.pcm, edited, () => token !== job);
					if (token !== job || cleaned === undefined) {
						return;
					}
					soundtrack = cleaned;
				}
			}
			if (!wantPicture) {
				if (soundtrack === undefined) {
					phase = { ...base, type: 'failed', reason: 'no-audio' };
					return;
				}
				const result = wavUrl(soundtrack);
				phase = {
					...base,
					type: 'done',
					resultUrl: result.url,
					resultBytes: result.bytes,
					resultKind: 'wav',
					resultFormat: t('denoise.formatWav')
				};
				return;
			}
			phase = { ...base, type: 'working', step: 'picture', progress: 0 };
			await tick();
			const blob = await recordPicture(
				video,
				base,
				cleanPicture,
				edited.strength,
				soundtrack,
				() => token !== job,
				(progress) => {
					report(token, progress);
				}
			);
			if (token !== job) {
				return;
			}
			if (blob === undefined) {
				phase = { ...base, type: 'failed', reason: 'export' };
				return;
			}
			const described = outputFormat(blob.type === '' ? 'video/webm' : blob.type);
			phase = {
				...base,
				type: 'done',
				resultUrl: URL.createObjectURL(blob),
				resultBytes: blob.size,
				resultKind: described.container,
				resultFormat: formatName(blob.type === '' ? 'video/webm' : blob.type)
			};
		} catch {
			if (token !== job) {
				return;
			}
			phase = { ...base, type: 'failed', reason: 'export' };
		}
	}

	function downloadResult(): void {
		if (phase.type !== 'done') {
			return;
		}
		const anchor = document.createElement('a');
		anchor.href = phase.resultUrl;
		anchor.download =
			phase.resultKind === 'wav'
				? denoiseAudioName(phase.file.name)
				: denoiseVideoName(phase.file.name, phase.resultKind);
		anchor.click();
	}
</script>

{#snippet codecs(id: string, label: string, items: CodecView[])}
	<div {id} class="codecs" role="group" aria-label={label}>
		<span class="codecs-label" aria-hidden="true">{label}</span>
		<ul>
			{#each items as codec (codec.id)}
				<li
					class={['codec', { on: codec.accepted === true, chosen: codec.chosen }]}
					data-codec={codec.id}
					data-accepted={codec.accepted === undefined ? 'pending' : codec.accepted ? 'yes' : 'no'}
					data-chosen={codec.chosen ? 'yes' : 'no'}
					aria-label={codecStatus(codec)}
				>
					{codec.label}
				</li>
			{/each}
		</ul>
	</div>
{/snippet}

<div class="stack">
	<div class="panel">
		<div class="panel-head">
			<span>{t('denoise.pick')}</span>
			<div class="row tight">
				{#if phase.type !== 'empty'}
					<button type="button" class="btn small" onclick={clear}>{t('denoise.clear')}</button>
				{/if}
				<label class="btn small file-pick">
					{t('denoise.pick')}
					<input
						id="denoise-file"
						type="file"
						accept="audio/*,video/*,.mp3,.wav,.ogg,.oga,.m4a,.aac,.flac,.opus,.weba,.mp4,.webm,.mov,.m4v,.mkv,.ogv"
						onchange={onPick}
					/>
				</label>
			</div>
		</div>
		<div
			class={['dropzone', { dragging }]}
			role="group"
			aria-label={t('denoise.dropLabel')}
			ondragover={(event) => {
				event.preventDefault();
				dragging = true;
			}}
			ondragleave={() => {
				dragging = false;
			}}
			ondrop={onDrop}
		>
			<span class="muted">{t('denoise.dropHint')}</span>
		</div>
		<p class="small-text muted">
			{t('denoise.limits', {
				audioSize: formatBytes(MAX_AUDIO_BYTES),
				audioSeconds: MAX_AUDIO_SECONDS,
				videoSize: formatBytes(MAX_VIDEO_BYTES),
				videoSeconds: MAX_VIDEO_SECONDS
			})}
		</p>
		{@render codecs('denoise-audio-output', t('denoise.audioOutput'), audioOutput)}
		{@render codecs('denoise-video-output', t('denoise.videoOutput'), videoOutput)}
		<p class="small-text muted">{t('denoise.outputHint')}</p>
		{#if recorderSupport === 'missing'}
			<Notice tone="info">{t('denoise.noRecorder')}</Notice>
		{/if}
	</div>

	{#if note === 'only-first'}
		<Notice tone="info">{t('denoise.onlyFirst')}</Notice>
	{/if}
	{#if note === 'audio-skipped'}
		<Notice tone="info">{t('denoise.audioSkipped')}</Notice>
	{/if}
	{#if note === 'capture-skipped'}
		<Notice tone="info">{t('denoise.captureSkipped')}</Notice>
	{/if}
	{#if phase.type === 'rejected'}
		<Notice tone="error">{rejectionMessage(phase.reason)}</Notice>
	{/if}
	{#if phase.type === 'failed'}
		<Notice tone="error">{failureMessage(phase.reason)}</Notice>
	{/if}
	{#if phase.type === 'opening'}
		<Notice tone="info">{t('denoise.opening')}</Notice>
	{/if}

	{#if media}
		<div class="compare">
			<section class="panel">
				<div class="panel-head"><span>{t('denoise.original')}</span></div>
				{#if media.kind === 'video'}
					{#key media.url}
						<!-- The element stays in the page so metadata and capture can run. Controls stay off while a pass is playing it. -->
						<video
							bind:this={videoEl}
							src={media.url}
							playsinline
							preload="auto"
							controls={phase.type !== 'working'}
							aria-label={t('denoise.original')}
							onloadedmetadata={readMeta}
							onloadeddata={readMeta}
							onerror={onVideoError}
						>
							<track kind="captions" />
						</video>
					{/key}
				{:else}
					<audio controls src={media.url}></audio>
				{/if}
				<dl class="facts">
					<div>
						<dt>{t('denoise.name')}</dt>
						<dd>{media.file.name}</dd>
					</div>
					<div>
						<dt>{t('denoise.kind')}</dt>
						<dd>{media.kind === 'audio' ? t('denoise.kindAudio') : t('denoise.kindVideo')}</dd>
					</div>
					{#if media.type !== 'opening'}
						<div>
							<dt>{t('denoise.duration')}</dt>
							<dd id="denoise-duration">{formatSeconds(media.duration)}</dd>
						</div>
					{/if}
					{#if media.kind === 'audio' && media.type !== 'opening'}
						<div>
							<dt>{t('denoise.rate')}</dt>
							<dd>{t('denoise.rateValue', { rate: media.sampleRate })}</dd>
						</div>
						<div>
							<dt>{t('denoise.channels')}</dt>
							<dd>{media.channels}</dd>
						</div>
					{/if}
					{#if media.kind === 'video' && media.type !== 'opening'}
						<div>
							<dt>{t('denoise.dimensions')}</dt>
							<dd>{media.width} × {media.height}</dd>
						</div>
					{/if}
				</dl>
			</section>
			{#if phase.type === 'done'}
				<section class="panel">
					<div class="panel-head">
						<span>{t('denoise.result')}</span>
						<button id="denoise-download" type="button" class="btn small primary" onclick={downloadResult}>
							{downloadText(phase.resultKind)}
						</button>
					</div>
					{#if phase.resultKind === 'wav'}
						<audio controls src={phase.resultUrl}></audio>
					{:else}
						<video controls playsinline src={phase.resultUrl} aria-label={t('denoise.result')}>
							<track kind="captions" />
						</video>
					{/if}
					<dl class="facts">
						<div>
							<dt>{t('denoise.kind')}</dt>
							<dd id="denoise-result-format">{phase.resultFormat}</dd>
						</div>
						<div>
							<dt>{t('denoise.name')}</dt>
							<dd>{formatBytes(phase.resultBytes)}</dd>
						</div>
					</dl>
				</section>
			{/if}
		</div>

		{#if editable || phase.type === 'working'}
			<div class="panel">
				<div class="field">
					<label for="denoise-strength">{t('denoise.strength', { value: strength })}</label>
					<input
						id="denoise-strength"
						type="range"
						min="0"
						max="100"
						step="1"
						bind:value={strength}
						disabled={busy}
					/>
				</div>
				<div class="field">
					<label for="denoise-noise">{t('denoise.noise')}</label>
					<input
						id="denoise-noise"
						class="input mono"
						type="number"
						min="0"
						max="30"
						step="0.1"
						bind:value={noiseSeconds}
						disabled={busy}
						aria-describedby="denoise-noise-hint"
					/>
					<span id="denoise-noise-hint" class="muted small-text">{t('denoise.noiseHint')}</span>
				</div>
				{#if media.kind === 'video'}
					<label class="check" for="denoise-audio">
						<input id="denoise-audio" type="checkbox" bind:checked={cleanAudio} disabled={busy} />
						{t('denoise.cleanAudio')}
					</label>
					<label class="check" for="denoise-picture">
						<input
							id="denoise-picture"
							type="checkbox"
							bind:checked={cleanPicture}
							disabled={busy || recorderSupport !== 'ready'}
						/>
						{t('denoise.cleanPicture')}
					</label>
					<p id="denoise-picture-hint" class="small-text muted">{t('denoise.pictureHint')}</p>
				{/if}
				{#if phase.type === 'working'}
					<div class="field">
						<label for="denoise-progress">{workingLabel(phase.step, phase.progress)}</label>
						<progress id="denoise-progress" max="100" value={phase.progress}></progress>
					</div>
				{:else}
					<button
						id="denoise-start"
						type="button"
						class="btn primary"
						onclick={start}
						disabled={busy ||
							(media.kind === 'video' && !cleanAudio && (!cleanPicture || recorderSupport !== 'ready'))}
					>
						{t('denoise.start')}
					</button>
				{/if}
			</div>
		{/if}
	{/if}
</div>

<style>
	.dropzone {
		display: grid;
		place-items: center;
		min-height: 110px;
		padding: 16px;
		text-align: center;
		border: 2px dashed var(--line);
		border-radius: var(--radius);
		background: var(--surface-2);
	}

	.dropzone.dragging {
		border-color: var(--accent);
		background: var(--accent-soft);
	}

	.compare {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 12px;
		align-items: start;
	}

	audio,
	video {
		width: 100%;
		max-height: 320px;
		border-radius: var(--radius);
		background: var(--surface-2);
	}

	.facts {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 8px 12px;
		margin: 0;
	}

	.facts div {
		min-width: 0;
	}

	.facts dt {
		font-size: 0.78rem;
		font-weight: 650;
		letter-spacing: 0.04em;
		text-transform: uppercase;
		color: var(--ink-2);
	}

	.facts dd {
		margin: 0;
		overflow-wrap: anywhere;
	}

	input[type='range'] {
		width: 100%;
	}

	.check {
		text-transform: none;
		letter-spacing: 0;
		font-size: 0.95rem;
		font-weight: 500;
		color: var(--ink);
	}

	progress {
		width: 100%;
	}

	@media (max-width: 720px) {
		.compare {
			grid-template-columns: minmax(0, 1fr);
		}
	}
</style>
