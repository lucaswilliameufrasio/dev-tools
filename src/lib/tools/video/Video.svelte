<script lang="ts">
	import { onDestroy, onMount, tick } from 'svelte';
	import { formatBytes } from '#lib/download.js';
	import { t } from '#lib/i18n/index.svelte.js';
	import { codecSupport, markChosen, pendingCodecs, type CodecView } from '#lib/tools/codecSupport.js';
	import Notice from '#lib/ui/Notice.svelte';
	import {
		MAX_DURATION_SECONDS,
		MAX_EDGE,
		MAX_VIDEO_BYTES,
		MIN_EDGE,
		VIDEO_INPUT_CODECS,
		VIDEO_OUTPUT_CODECS,
		checkVideoFile,
		checkVideoMeta,
		chooseRecorderMime,
		playbackInterruptedByEnd,
		clampMaxEdge,
		containerExtension,
		outputFormat,
		fitEven,
		formatClock,
		formatPercent,
		outputFileName,
		percentSaved,
		targetBitrate,
		type FileRejectReason,
		type MetaRejectReason
	} from './video';

	type RejectReason = FileRejectReason | MetaRejectReason;
	type Media = {
		file: File;
		url: string;
		duration: number;
		capped: boolean;
		width: number;
		height: number;
	};
	type Phase =
		| { type: 'empty' }
		| { type: 'rejected'; reason: RejectReason }
		| { type: 'probing'; file: File; url: string }
		| ({ type: 'ready' } & Media)
		| ({ type: 'encoding'; progress: number; outWidth: number; outHeight: number } & Media)
		| ({
				type: 'done';
				outWidth: number;
				outHeight: number;
				resultUrl: string;
				resultBytes: number;
				resultMime: string;
		  } & Media)
		| ({ type: 'failed' } & Media);

	let phase = $state<Phase>({ type: 'empty' });
	let notice = $state<'only-first' | undefined>(undefined);
	let dragging = $state(false);
	let maxEdge = $state(1280);
	let quality = $state(70);
	let recorderSupport = $state<'unknown' | 'ready' | 'missing'>('unknown');
	let outputMime = $state<string | undefined>(undefined);
	let inputCodecs = $state<CodecView[]>(pendingCodecs(VIDEO_INPUT_CODECS));
	let outputCodecs = $state<CodecView[]>(pendingCodecs(VIDEO_OUTPUT_CODECS));
	let canCaptureAudio = $state(true);
	let videoEl = $state<HTMLVideoElement | undefined>(undefined);

	let job = 0;
	let frameId = 0;
	let probeTimer: ReturnType<typeof setTimeout> | undefined;
	let recorder: MediaRecorder | undefined;
	let extraTracks: MediaStreamTrack[] = [];

	const sourceUrl = $derived(phase.type === 'empty' || phase.type === 'rejected' ? undefined : phase.url);
	const stats = $derived(
		phase.type === 'ready' || phase.type === 'encoding' || phase.type === 'done' || phase.type === 'failed'
			? phase
			: undefined
	);
	const planned = $derived.by(() => {
		if (stats === undefined) {
			return undefined;
		}
		if (phase.type === 'encoding' || phase.type === 'done') {
			return { width: phase.outWidth, height: phase.outHeight };
		}
		return fitEven(stats.width, stats.height, clampMaxEdge(maxEdge));
	});
	const saved = $derived(
		phase.type === 'done' ? percentSaved(phase.file.size, phase.resultBytes) : undefined
	);
	const busy = $derived(phase.type === 'encoding');
	const outputChosen = $derived(outputCodecs.some((codec) => codec.chosen));

	onMount(() => {
		const probe = document.createElement('video');
		canCaptureAudio =
			typeof Reflect.get(probe, 'captureStream') === 'function' ||
			typeof Reflect.get(probe, 'mozCaptureStream') === 'function';
		inputCodecs = codecSupport(VIDEO_INPUT_CODECS, (mime) => {
			const value = probe.canPlayType(mime);
			return value === 'probably' || value === 'maybe';
		});
		outputCodecs = markChosen(codecSupport(VIDEO_OUTPUT_CODECS, recorderSupports));
		const mime = chooseRecorderMime(recorderSupports, false);
		const canvas = document.createElement('canvas');
		if (mime !== undefined && typeof canvas.captureStream === 'function') {
			recorderSupport = 'ready';
			outputMime = mime;
		} else {
			recorderSupport = 'missing';
			outputMime = undefined;
		}
	});

	function codecStatus(codec: CodecView): string {
		if (codec.accepted === undefined) {
			return codec.label;
		}
		if (codec.chosen) {
			return `${codec.label}, ${t('video.codecChosen')}`;
		}
		if (codec.accepted) {
			return `${codec.label}, ${t('video.codecYes')}`;
		}
		return `${codec.label}, ${t('video.codecNo')}`;
	}

	function formatName(mime: string): string {
		const described = outputFormat(mime);
		const container = described.container === 'mp4' ? t('video.formatMp4') : t('video.formatWebm');
		if (described.codec === undefined) {
			return container;
		}
		return `${container} (${described.codec})`;
	}

	function downloadLabel(extension: 'mp4' | 'webm'): string {
		if (extension === 'mp4') {
			return t('video.downloadMp4');
		}
		return t('video.downloadWebm');
	}

	function clearProbeTimer(): void {
		if (probeTimer !== undefined) {
			clearTimeout(probeTimer);
			probeTimer = undefined;
		}
	}

	function armProbeTimer(url: string): void {
		clearProbeTimer();
		probeTimer = setTimeout(() => {
			probeTimer = undefined;
			if (phase.type !== 'probing' || phase.url !== url) {
				return;
			}
			phase = { type: 'rejected', reason: 'unreadable' };
			releaseUrl(url);
		}, 2000);
	}

	onDestroy(() => {
		job += 1;
		clearProbeTimer();
		releaseJob();
		if (phase.type !== 'empty' && phase.type !== 'rejected') {
			URL.revokeObjectURL(phase.url);
		}
		if (phase.type === 'done') {
			URL.revokeObjectURL(phase.resultUrl);
		}
	});

	function releaseUrl(url: string): void {
		setTimeout(() => {
			URL.revokeObjectURL(url);
		}, 0);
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

	function waitForSeek(video: HTMLVideoElement): Promise<void> {
		return new Promise((resolve, reject) => {
			const finish = (error?: Error) => {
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

	function recorderSupports(candidate: string): boolean {
		if (typeof MediaRecorder === 'undefined') {
			return false;
		}
		return MediaRecorder.isTypeSupported(candidate);
	}

	function requestCanvasFrame(track: MediaStreamTrack): void {
		const request = Reflect.get(track, 'requestFrame');
		if (typeof request === 'function') {
			request.call(track);
		}
	}

	function recordCompressed(
		video: HTMLVideoElement,
		size: { width: number; height: number },
		qualityPercent: number,
		cancelled: () => boolean
	): Promise<Blob | undefined> {
		const canvas = document.createElement('canvas');
		canvas.width = size.width;
		canvas.height = size.height;
		const context = canvas.getContext('2d', { alpha: false });
		if (context === null || typeof canvas.captureStream !== 'function') {
			return Promise.reject(new Error('recorder'));
		}

		return new Promise((resolve, reject) => {
			let settled = false;
			let drawing = true;
			let startedAt = 0;
			const onEnded = () => {
				const elapsed = startedAt === 0 ? 0 : performance.now() - startedAt;
				const wait = Math.max(0, 400 - elapsed);
				setTimeout(() => {
					if (recorder !== undefined && recorder.state === 'recording') {
						recorder.stop();
					}
				}, wait);
			};
			const stopTracks = () => {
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

			const captured = readCaptureStream(video);
			const audioTracks = captured === undefined ? [] : captured.getAudioTracks();
			const mime = chooseRecorderMime(recorderSupports, audioTracks.length > 0);
			if (mime === undefined) {
				reject(new Error('recorder'));
				return;
			}
			const carriesAudio = mime.includes('opus') || mime.includes('mp4a');
			const usedAudio = carriesAudio ? audioTracks : [];
			// fps 0: a frame is captured only when requestFrame() runs, including while the
			// canvas is outside the layout. A picture-only mime is used when the clip has no audio.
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
				const options: MediaRecorderOptions = {
					mimeType: mime,
					videoBitsPerSecond: targetBitrate(size.width, size.height, qualityPercent)
				};
				if (usedAudio.length > 0) {
					options.audioBitsPerSecond = 96_000;
				}
				next = new MediaRecorder(mixed, options);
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

			const draw = () => {
				if (!drawing || cancelled()) {
					return;
				}
				context.drawImage(video, 0, 0, size.width, size.height);
				requestCanvasFrame(canvasTrack);
				frameId = requestAnimationFrame(draw);
			};

			const startPlayback = async () => {
				video.playbackRate = 1;
				if (video.currentTime > 0.05) {
					await waitForSeek(video);
				}
				if (cancelled()) {
					finish(undefined);
					return;
				}
				context.drawImage(video, 0, 0, size.width, size.height);
				requestCanvasFrame(canvasTrack);
				next.start(250);
				startedAt = performance.now();
				let playError: unknown;
				try {
					await video.play();
				} catch (error) {
					playError = error;
				}
				const errorName = playError instanceof Error ? playError.name : undefined;
				if (playError !== undefined && !playbackInterruptedByEnd(video.ended, errorName)) {
					if (playError instanceof Error) {
						throw playError;
					}
					throw new Error('play');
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

	function rejectionMessage(reason: RejectReason): string {
		if (reason === 'not-video') {
			return t('video.errNotVideo');
		}
		if (reason === 'empty') {
			return t('video.errEmpty');
		}
		if (reason === 'too-big') {
			return t('video.errTooBig', { size: formatBytes(MAX_VIDEO_BYTES) });
		}
		if (reason === 'too-long') {
			return t('video.errTooLong', { seconds: MAX_DURATION_SECONDS });
		}
		if (reason === 'too-many-pixels') {
			return t('video.errPixels');
		}
		return t('video.errUnreadable');
	}

	function openFile(file: File): void {
		job += 1;
		clearProbeTimer();
		releaseJob();
		if (phase.type !== 'empty' && phase.type !== 'rejected') {
			releaseUrl(phase.url);
		}
		if (phase.type === 'done') {
			releaseUrl(phase.resultUrl);
		}
		const admission = checkVideoFile({ name: file.name, type: file.type, size: file.size });
		if (!admission.ok) {
			phase = { type: 'rejected', reason: admission.reason };
			return;
		}
		const url = URL.createObjectURL(file);
		phase = { type: 'probing', file, url };
		armProbeTimer(url);
	}

	function take(list: FileList): void {
		const file = list.item(0);
		if (file === null) {
			return;
		}
		notice = list.length > 1 ? 'only-first' : undefined;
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

	function readMeta(): void {
		if (phase.type !== 'probing' || videoEl === undefined) {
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
			releaseUrl(url);
			return;
		}
		clearProbeTimer();
		phase = {
			type: 'ready',
			file,
			url,
			duration: admission.limit,
			capped: admission.capped,
			width,
			height
		};
	}

	function onVideoError(): void {
		if (phase.type !== 'probing') {
			return;
		}
		clearProbeTimer();
		const url = phase.url;
		phase = { type: 'rejected', reason: 'unreadable' };
		releaseUrl(url);
	}

	function onTime(): void {
		if (phase.type !== 'encoding' || videoEl === undefined || phase.duration <= 0) {
			return;
		}
		if (phase.capped && videoEl.currentTime >= phase.duration) {
			videoEl.pause();
			if (recorder !== undefined && recorder.state === 'recording') {
				recorder.stop();
			}
		}
		const progress = Math.min(100, Math.round((videoEl.currentTime / phase.duration) * 100));
		if (phase.type === 'encoding' && progress !== phase.progress) {
			phase = { ...phase, progress };
		}
	}

	async function compress(): Promise<void> {
		const current = phase;
		if (current.type !== 'ready' && current.type !== 'done' && current.type !== 'failed') {
			return;
		}
		if (videoEl === undefined || recorderSupport === 'missing') {
			return;
		}
		const video = videoEl;
		const file = current.file;
		const url = current.url;
		const duration = current.duration;
		const capped = current.capped;
		const width = current.width;
		const height = current.height;
		if (current.type === 'done') {
			releaseUrl(current.resultUrl);
		}
		const size = fitEven(width, height, clampMaxEdge(maxEdge));
		const token = ++job;
		phase = {
			type: 'encoding',
			file,
			url,
			duration,
			capped,
			width,
			height,
			progress: 0,
			outWidth: size.width,
			outHeight: size.height
		};
		await tick();
		try {
			const blob = await recordCompressed(video, size, quality, () => token !== job);
			if (token !== job) {
				return;
			}
			if (blob === undefined || blob.size === 0) {
				phase = { type: 'failed', file, url, duration, capped, width, height };
				return;
			}
			phase = {
				type: 'done',
				file,
				url,
				duration,
				capped,
				width,
				height,
				outWidth: size.width,
				outHeight: size.height,
				resultUrl: URL.createObjectURL(blob),
				resultBytes: blob.size,
				resultMime: blob.type === '' ? 'video/webm' : blob.type
			};
		} catch {
			if (token !== job) {
				return;
			}
			phase = { type: 'failed', file, url, duration, capped, width, height };
		}
	}

	function stopEncoding(): void {
		if (phase.type !== 'encoding') {
			return;
		}
		const file = phase.file;
		const url = phase.url;
		const duration = phase.duration;
		const capped = phase.capped;
		const width = phase.width;
		const height = phase.height;
		job += 1;
		releaseJob();
		phase = { type: 'ready', file, url, duration, capped, width, height };
	}

	function downloadResult(): void {
		if (phase.type !== 'done') {
			return;
		}
		const anchor = document.createElement('a');
		anchor.href = phase.resultUrl;
		anchor.download = outputFileName(phase.file.name, containerExtension(phase.resultMime));
		anchor.click();
	}

	function clear(): void {
		job += 1;
		clearProbeTimer();
		releaseJob();
		if (phase.type !== 'empty' && phase.type !== 'rejected') {
			releaseUrl(phase.url);
		}
		if (phase.type === 'done') {
			releaseUrl(phase.resultUrl);
		}
		notice = undefined;
		phase = { type: 'empty' };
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
			<span>{t('video.pick')}</span>
			<div class="row tight">
				{#if phase.type !== 'empty'}
					<button type="button" class="btn small" onclick={clear}>{t('video.clear')}</button>
				{/if}
				<label class="btn small file-pick">
					{t('video.pick')}
					<input id="video-file" type="file" accept="video/*,.mp4,.webm,.mov,.m4v,.mkv,.ogv" onchange={onPick} />
				</label>
			</div>
		</div>
		<div
			class={['dropzone', { dragging }]}
			role="group"
			aria-label={t('video.dropLabel')}
			ondragover={(event) => {
				event.preventDefault();
				dragging = true;
			}}
			ondragleave={() => (dragging = false)}
			ondrop={onDrop}
		>
			<span class="muted">{t('video.dropHint')}</span>
		</div>
		<p class="small-text muted">{t('video.limits', { size: formatBytes(MAX_VIDEO_BYTES), seconds: MAX_DURATION_SECONDS })}</p>
		<p class="small-text muted">{t('video.realtime')}</p>
		{@render codecs('video-input-codecs', t('video.input'), inputCodecs)}
		{@render codecs('video-output-codecs', t('video.output'), outputCodecs)}
		{#if outputChosen}
			<p class="small-text muted">{t('video.outputHint')}</p>
		{/if}
	</div>

	{#if notice === 'only-first'}
		<Notice tone="info">{t('video.onlyFirst')}</Notice>
	{/if}
	{#if phase.type === 'rejected'}
		<Notice tone="error">{rejectionMessage(phase.reason)}</Notice>
	{/if}
	{#if recorderSupport === 'missing'}
		<Notice tone="error">{t('video.errRecorder')}</Notice>
	{/if}
	{#if phase.type === 'failed'}
		<Notice tone="error">{t('video.errEncode')}</Notice>
	{/if}

	{#if sourceUrl}
		<div class="compare">
			<section class="panel">
				<div class="panel-head">
					<h2>{t('video.original')}</h2>
				</div>
				<!-- muted is presentation only; captureStream still receives the audio (mediacapture-fromelement) -->
				<video
					bind:this={videoEl}
					src={sourceUrl}
					controls={!busy}
					muted={busy}
					playsinline
					preload="auto"
					aria-label={t('video.original')}
					onloadedmetadata={readMeta}
					onloadeddata={readMeta}
					ondurationchange={readMeta}
					onerror={onVideoError}
					ontimeupdate={onTime}
				>
					<track kind="captions" />
				</video>
				{#if stats}
					{#if stats.capped}
						<p class="small-text muted">{t('video.capped', { seconds: MAX_DURATION_SECONDS })}</p>
					{/if}
					<dl class="facts">
						<div>
							<dt>{t('video.name')}</dt>
							<dd>{stats.file.name}</dd>
						</div>
						<div>
							<dt>{t('video.duration')}</dt>
							<dd>{formatClock(stats.duration)}</dd>
						</div>
						<div>
							<dt>{t('video.dimensions')}</dt>
							<dd>{stats.width}×{stats.height}</dd>
						</div>
						<div>
							<dt>{t('video.size')}</dt>
							<dd>{formatBytes(stats.file.size)}</dd>
						</div>
					</dl>
				{/if}
			</section>

			{#if phase.type === 'done'}
				<section class="panel">
					<div class="panel-head">
						<h2>{t('video.result')}</h2>
						<button id="video-download" type="button" class="btn small primary" onclick={downloadResult}>
							{downloadLabel(containerExtension(phase.resultMime))}
						</button>
					</div>
					<video src={phase.resultUrl} controls playsinline preload="metadata" aria-label={t('video.result')}>
						<track kind="captions" />
					</video>
					<dl class="facts">
						<div>
							<dt>{t('video.format')}</dt>
							<dd id="video-result-format">{formatName(phase.resultMime)}</dd>
						</div>
						<div>
							<dt>{t('video.dimensions')}</dt>
							<dd>{phase.outWidth}×{phase.outHeight}</dd>
						</div>
						<div>
							<dt>{t('video.size')}</dt>
							<dd>{formatBytes(phase.resultBytes)}</dd>
						</div>
						<div>
							<dt>{t('video.saved')}</dt>
							<dd>{saved === undefined ? '' : formatPercent(saved)}</dd>
						</div>
					</dl>
				</section>
			{/if}
		</div>
	{/if}

	{#if stats}
		<div class="panel">
			<p class="small-text muted">{t('video.browserVariance')}</p>
			{#if !canCaptureAudio}
				<p class="small-text muted">{t('video.noAudio')}</p>
			{/if}
			<div class="fields">
				<div class="field">
					<label for="video-max-edge">{t('video.maxEdge')}</label>
					<input
						id="video-max-edge"
						class="input mono"
						type="number"
						min={MIN_EDGE}
						max={MAX_EDGE}
						step="2"
						bind:value={maxEdge}
						disabled={busy}
						aria-describedby="video-max-edge-hint"
					/>
					<span id="video-max-edge-hint" class="muted small-text">{t('video.maxEdgeHint')}</span>
					{#if planned}
						<span class="small-text">{t('video.outputSize', { width: planned.width, height: planned.height })}</span>
					{/if}
				</div>
				<div class="field">
					<label for="video-quality">{t('video.quality')} ({quality})</label>
					<input id="video-quality" type="range" min="1" max="100" bind:value={quality} disabled={busy} />
				</div>
			</div>
			{#if phase.type === 'encoding'}
				<div class="field">
					<label for="video-progress">{t('video.working', { progress: phase.progress })}</label>
					<progress id="video-progress" max="100" value={phase.progress}></progress>
					<button id="video-stop" type="button" class="btn" onclick={stopEncoding}>{t('video.stop')}</button>
				</div>
			{:else}
				<button
					id="video-start"
					type="button"
					class="btn primary"
					onclick={compress}
					disabled={recorderSupport === 'missing'}
				>
					{t('video.start')}
				</button>
			{/if}
		</div>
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

	video {
		width: 100%;
		max-height: 320px;
		background: var(--surface-2);
		border-radius: var(--radius);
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

	progress {
		width: 100%;
		height: 0.7rem;
	}

	@media (max-width: 720px) {
		.compare {
			grid-template-columns: minmax(0, 1fr);
		}
	}
</style>
