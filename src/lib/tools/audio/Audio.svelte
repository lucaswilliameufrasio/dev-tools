<script lang="ts">
	import { onDestroy, onMount, tick } from 'svelte';
	import { formatBytes } from '#lib/download.js';
	import { t } from '#lib/i18n/index.svelte.js';
	import { theme } from '#lib/theme.svelte.js';
	import { codecSupport, pendingCodecs, type CodecView } from '#lib/tools/codecSupport.js';
	import Notice from '#lib/ui/Notice.svelte';
	import {
		AUDIO_INPUT_CODECS,
		AUDIO_OUTPUT,
		MAX_AUDIO_BYTES,
		MAX_DURATION_SECONDS,
		MAX_PCM_BYTES,
		checkAudioFile,
		checkAudioMeta,
		editPcm,
		encodeWav,
		formatSeconds,
		outputFileName,
		pcmDuration,
		waveformPeaks,
		type FileRejectReason,
		type MetaRejectReason,
		type Pcm
	} from './audio';

	const WAVE_BUCKETS = 960;

	type RejectReason = FileRejectReason | MetaRejectReason;
	type Clip = {
		file: File;
		url: string;
		duration: number;
		sampleRate: number;
		channelCount: number;
	};
	type Phase =
		| { type: 'empty' }
		| { type: 'rejected'; reason: RejectReason }
		| { type: 'decoding'; file: File; url: string }
		| ({ type: 'ready' } & Clip)
		| ({ type: 'rendering' } & Clip)
		| ({ type: 'done'; resultUrl: string; resultBytes: number; resultDuration: number } & Clip)
		| ({ type: 'failed' } & Clip);

	let phase = $state<Phase>({ type: 'empty' });
	let notice = $state<'only-first' | undefined>(undefined);
	let emptySelection = $state(false);
	let dragging = $state(false);
	let startSeconds = $state(0);
	let endSeconds = $state(0);
	let gainDb = $state(0);
	let normalize = $state(false);
	let fadeInSeconds = $state(0);
	let fadeOutSeconds = $state(0);
	let inputCodecs = $state<CodecView[]>(pendingCodecs(AUDIO_INPUT_CODECS));
	const outputCodecs: CodecView[] = [
		{ id: AUDIO_OUTPUT.id, label: AUDIO_OUTPUT.label, accepted: true, chosen: true }
	];
	let peaks = $state.raw<number[]>([]);
	let canvasEl = $state<HTMLCanvasElement | undefined>(undefined);
	let waveWidth = $state(0);

	// Decoded samples stay out of $state: a proxied Float32Array would copy the whole clip.
	let samples: Pcm | undefined;
	let job = 0;

	const sourceUrl = $derived(phase.type === 'empty' || phase.type === 'rejected' ? undefined : phase.url);
	const clip = $derived(
		phase.type === 'ready' || phase.type === 'rendering' || phase.type === 'done' || phase.type === 'failed'
			? phase
			: undefined
	);
	const busy = $derived(phase.type === 'rendering');

	onMount(() => {
		const probe = document.createElement('audio');
		inputCodecs = codecSupport(AUDIO_INPUT_CODECS, (mime) => {
			const value = probe.canPlayType(mime);
			return value === 'probably' || value === 'maybe';
		});
	});

	function codecStatus(codec: CodecView): string {
		if (codec.accepted === undefined) {
			return codec.label;
		}
		if (codec.chosen) {
			return `${codec.label}, ${t('audio.codecChosen')}`;
		}
		if (codec.accepted) {
			return `${codec.label}, ${t('audio.codecYes')}`;
		}
		return `${codec.label}, ${t('audio.codecNo')}`;
	}

	$effect(() => {
		const canvas = canvasEl;
		const data = peaks;
		const duration = clip?.duration;
		const start = startSeconds;
		const end = endSeconds;
		const width = waveWidth;
		const choice = theme.choice;
		if (canvas === undefined || duration === undefined || data.length === 0 || width <= 0) {
			return;
		}
		const media = window.matchMedia('(prefers-color-scheme: dark)');
		const draw = () => {
			paintWaveform(canvas, data, width, duration, start, end);
		};
		draw();
		if (choice !== 'system') {
			return;
		}
		media.addEventListener('change', draw);
		return () => {
			media.removeEventListener('change', draw);
		};
	});

	onDestroy(() => {
		job += 1;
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

	function cssColor(name: string, fallback: string): string {
		const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
		if (value === '') {
			return fallback;
		}
		return value;
	}

	function paintWaveform(
		canvas: HTMLCanvasElement,
		data: number[],
		cssWidth: number,
		duration: number,
		start: number,
		end: number
	): void {
		const cssHeight = 96;
		if (cssWidth <= 0) {
			return;
		}
		const dpr = Math.min(2, window.devicePixelRatio || 1);
		const bitmapWidth = Math.max(1, Math.floor(cssWidth * dpr));
		const bitmapHeight = Math.max(1, Math.floor(cssHeight * dpr));
		if (canvas.width !== bitmapWidth || canvas.height !== bitmapHeight) {
			canvas.width = bitmapWidth;
			canvas.height = bitmapHeight;
		}
		const context = canvas.getContext('2d');
		if (context === null) {
			return;
		}
		const accent = cssColor('--accent', '#2447e0');
		const ink = cssColor('--ink-2', '#46515f');
		const surface = cssColor('--surface-2', '#f3f6f9');
		context.setTransform(dpr, 0, 0, dpr, 0, 0);
		context.clearRect(0, 0, cssWidth, cssHeight);
		context.fillStyle = surface;
		context.fillRect(0, 0, cssWidth, cssHeight);
		const startX = duration > 0 ? (Math.min(start, end) / duration) * cssWidth : 0;
		const endX = duration > 0 ? (Math.max(start, end) / duration) * cssWidth : cssWidth;
		context.fillStyle = accent;
		context.globalAlpha = 0.18;
		context.fillRect(startX, 0, Math.max(0, endX - startX), cssHeight);
		context.globalAlpha = 1;
		const mid = cssHeight / 2;
		const step = cssWidth / data.length;
		for (let index = 0; index < data.length; index += 1) {
			const x = index * step;
			const selected = x + step >= startX && x <= endX;
			context.fillStyle = selected ? accent : ink;
			const amp = Math.min(1, data[index] ?? 0);
			const height = Math.max(1, amp * (cssHeight - 8));
			context.fillRect(x, mid - height / 2, Math.max(1, step - 0.4), height);
		}
	}

	function rejectionMessage(reason: RejectReason): string {
		if (reason === 'not-audio') {
			return t('audio.errNotAudio');
		}
		if (reason === 'empty') {
			return t('audio.errEmpty');
		}
		if (reason === 'too-big') {
			return t('audio.errTooBig', { size: formatBytes(MAX_AUDIO_BYTES) });
		}
		if (reason === 'too-long') {
			return t('audio.errTooLong', { seconds: MAX_DURATION_SECONDS });
		}
		if (reason === 'too-many-channels') {
			return t('audio.errChannels');
		}
		if (reason === 'too-heavy') {
			return t('audio.errHeavy', { memory: formatBytes(MAX_PCM_BYTES) });
		}
		return t('audio.errUnreadable');
	}

	function channelLabel(count: number): string {
		if (count === 1) {
			return t('audio.mono');
		}
		return t('audio.stereo');
	}

	async function closeContext(context: AudioContext | undefined): Promise<void> {
		if (context === undefined) {
			return;
		}
		try {
			await context.close();
		} catch {
			// Already closing. Nothing else holds this context.
		}
	}

	async function decode(file: File, url: string, token: number): Promise<void> {
		if (typeof AudioContext === 'undefined') {
			if (token !== job) {
				return;
			}
			phase = { type: 'rejected', reason: 'unreadable' };
			releaseUrl(url);
			return;
		}
		let context: AudioContext | undefined;
		try {
			context = new AudioContext();
			const bytes = await file.arrayBuffer();
			if (token !== job) {
				return;
			}
			const buffer = await context.decodeAudioData(bytes);
			if (token !== job) {
				return;
			}
			const admission = checkAudioMeta({
				duration: buffer.duration,
				channels: buffer.numberOfChannels,
				sampleRate: buffer.sampleRate
			});
			if (!admission.ok) {
				phase = { type: 'rejected', reason: admission.reason };
				releaseUrl(url);
				return;
			}
			const channels: Float32Array[] = [];
			for (let index = 0; index < buffer.numberOfChannels; index += 1) {
				const data = buffer.getChannelData(index);
				const copy = new Float32Array(data.length);
				copy.set(data);
				channels.push(copy);
			}
			samples = { sampleRate: buffer.sampleRate, channels };
			peaks = waveformPeaks(channels, WAVE_BUCKETS);
			startSeconds = 0;
			endSeconds = buffer.duration;
			gainDb = 0;
			normalize = false;
			fadeInSeconds = 0;
			fadeOutSeconds = 0;
			phase = {
				type: 'ready',
				file,
				url,
				duration: buffer.duration,
				sampleRate: buffer.sampleRate,
				channelCount: buffer.numberOfChannels
			};
		} catch {
			if (token !== job) {
				return;
			}
			samples = undefined;
			peaks = [];
			phase = { type: 'rejected', reason: 'unreadable' };
			releaseUrl(url);
		} finally {
			await closeContext(context);
		}
	}

	function openFile(file: File): void {
		job += 1;
		const token = job;
		emptySelection = false;
		samples = undefined;
		peaks = [];
		if (phase.type !== 'empty' && phase.type !== 'rejected') {
			releaseUrl(phase.url);
		}
		if (phase.type === 'done') {
			releaseUrl(phase.resultUrl);
		}
		const admission = checkAudioFile({ name: file.name, type: file.type, size: file.size });
		if (!admission.ok) {
			phase = { type: 'rejected', reason: admission.reason };
			return;
		}
		const url = URL.createObjectURL(file);
		phase = { type: 'decoding', file, url };
		void decode(file, url, token);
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

	async function apply(): Promise<void> {
		const current = phase;
		if (current.type !== 'ready' && current.type !== 'done' && current.type !== 'failed') {
			return;
		}
		const pcm = samples;
		if (pcm === undefined) {
			return;
		}
		const token = ++job;
		if (current.type === 'done') {
			releaseUrl(current.resultUrl);
		}
		const next: Clip = {
			file: current.file,
			url: current.url,
			duration: current.duration,
			sampleRate: current.sampleRate,
			channelCount: current.channelCount
		};
		phase = { type: 'rendering', ...next };
		await tick();
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 0);
		});
		if (token !== job) {
			return;
		}
		const edited = editPcm(pcm, {
			startSeconds,
			endSeconds,
			gainDb: normalize ? 0 : gainDb,
			normalize,
			fadeInSeconds,
			fadeOutSeconds
		});
		if ((edited.channels[0]?.length ?? 0) === 0) {
			emptySelection = true;
			phase = { type: 'ready', ...next };
			return;
		}
		emptySelection = false;
		try {
			const encoded = encodeWav(edited);
			const copy = new ArrayBuffer(encoded.byteLength);
			new Uint8Array(copy).set(encoded);
			const blob = new Blob([copy], { type: 'audio/wav' });
			if (token !== job) {
				return;
			}
			phase = {
				type: 'done',
				...next,
				resultUrl: URL.createObjectURL(blob),
				resultBytes: blob.size,
				resultDuration: pcmDuration(edited)
			};
		} catch {
			if (token !== job) {
				return;
			}
			phase = { type: 'failed', ...next };
		}
	}

	function downloadResult(): void {
		if (phase.type !== 'done') {
			return;
		}
		const anchor = document.createElement('a');
		anchor.href = phase.resultUrl;
		anchor.download = outputFileName(phase.file.name);
		anchor.click();
	}

	function clear(): void {
		job += 1;
		samples = undefined;
		peaks = [];
		emptySelection = false;
		notice = undefined;
		if (phase.type !== 'empty' && phase.type !== 'rejected') {
			releaseUrl(phase.url);
		}
		if (phase.type === 'done') {
			releaseUrl(phase.resultUrl);
		}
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
			<span>{t('audio.pick')}</span>
			<div class="row tight">
				{#if phase.type !== 'empty'}
					<button type="button" class="btn small" onclick={clear}>{t('audio.clear')}</button>
				{/if}
				<label class="btn small file-pick">
					{t('audio.pick')}
					<input
						id="audio-file"
						type="file"
						accept="audio/*,.mp3,.wav,.ogg,.oga,.m4a,.aac,.flac,.opus,.weba"
						onchange={onPick}
					/>
				</label>
			</div>
		</div>
		<div
			class={['dropzone', { dragging }]}
			role="group"
			aria-label={t('audio.dropLabel')}
			ondragover={(event) => {
				event.preventDefault();
				dragging = true;
			}}
			ondragleave={() => {
				dragging = false;
			}}
			ondrop={onDrop}
		>
			<span class="muted">{t('audio.dropHint')}</span>
		</div>
		<p class="small-text muted">
			{t('audio.limits', {
				size: formatBytes(MAX_AUDIO_BYTES),
				seconds: MAX_DURATION_SECONDS,
				memory: formatBytes(MAX_PCM_BYTES)
			})}
		</p>
		{@render codecs('audio-input-codecs', t('audio.input'), inputCodecs)}
		{@render codecs('audio-output-codecs', t('audio.output'), outputCodecs)}
		<p class="small-text muted">{t('audio.outputHint')}</p>
	</div>

	{#if notice === 'only-first'}
		<Notice tone="info">{t('audio.onlyFirst')}</Notice>
	{/if}
	{#if phase.type === 'decoding'}
		<Notice tone="info">{t('audio.opening')}</Notice>
	{/if}
	{#if phase.type === 'rejected'}
		<Notice tone="error">{rejectionMessage(phase.reason)}</Notice>
	{/if}
	{#if emptySelection}
		<Notice tone="error">{t('audio.emptySelection')}</Notice>
	{/if}
	{#if phase.type === 'failed'}
		<Notice tone="error">{t('audio.errExport')}</Notice>
	{/if}

	{#if sourceUrl}
		<div class="compare">
			<section class="panel">
				<div class="panel-head">
					<h2>{t('audio.original')}</h2>
				</div>
				<audio src={sourceUrl} controls preload="metadata" aria-label={t('audio.original')}>
					<track kind="captions" />
				</audio>
				{#if clip}
					<dl class="facts">
						<div>
							<dt>{t('audio.name')}</dt>
							<dd>{clip.file.name}</dd>
						</div>
						<div>
							<dt>{t('audio.duration')}</dt>
							<dd id="audio-duration">{formatSeconds(clip.duration)}</dd>
						</div>
						<div>
							<dt>{t('audio.rate')}</dt>
							<dd>{t('audio.rateValue', { rate: clip.sampleRate })}</dd>
						</div>
						<div>
							<dt>{t('audio.channels')}</dt>
							<dd>{channelLabel(clip.channelCount)}</dd>
						</div>
						<div>
							<dt>{t('audio.size')}</dt>
							<dd>{formatBytes(clip.file.size)}</dd>
						</div>
					</dl>
				{/if}
			</section>

			{#if phase.type === 'done'}
				<section class="panel">
					<div class="panel-head">
						<h2>{t('audio.result')}</h2>
						<button id="audio-download" type="button" class="btn small primary" onclick={downloadResult}>
							{t('audio.download')}
						</button>
					</div>
					<audio src={phase.resultUrl} controls preload="metadata" aria-label={t('audio.result')}>
						<track kind="captions" />
					</audio>
					<dl class="facts">
						<div>
							<dt>{t('audio.format')}</dt>
							<dd id="audio-result-format">{t('audio.formatWav')}</dd>
						</div>
						<div>
							<dt>{t('audio.duration')}</dt>
							<dd id="audio-result-duration">{formatSeconds(phase.resultDuration)}</dd>
						</div>
						<div>
							<dt>{t('audio.size')}</dt>
							<dd>{formatBytes(phase.resultBytes)}</dd>
						</div>
					</dl>
				</section>
			{/if}
		</div>
	{/if}

	{#if clip}
		<div class="panel">
			<div class="wave" bind:clientWidth={waveWidth} role="img" aria-label={t('audio.waveform', { duration: formatSeconds(clip.duration) })}>
				<canvas bind:this={canvasEl} aria-hidden="true"></canvas>
			</div>
			<div class="fields">
				<div class="field">
					<label for="audio-start">{t('audio.trimStart')}</label>
					<input
						id="audio-start"
						class="input mono"
						type="number"
						min="0"
						max={clip.duration}
						step="0.01"
						bind:value={startSeconds}
						disabled={busy}
						aria-describedby="audio-trim-hint"
					/>
				</div>
				<div class="field">
					<label for="audio-end">{t('audio.trimEnd')}</label>
					<input
						id="audio-end"
						class="input mono"
						type="number"
						min="0"
						max={clip.duration}
						step="0.01"
						bind:value={endSeconds}
						disabled={busy}
						aria-describedby="audio-trim-hint"
					/>
					<span id="audio-trim-hint" class="muted small-text">{t('audio.trimHint')}</span>
				</div>
				<div class="field">
					<label for="audio-gain">{t('audio.gain')} ({gainDb})</label>
					<input
						id="audio-gain"
						type="range"
						min="-24"
						max="24"
						step="1"
						bind:value={gainDb}
						disabled={busy || normalize}
						aria-describedby="audio-gain-hint"
					/>
					<span id="audio-gain-hint" class="muted small-text">{t('audio.gainHint')}</span>
					<label class="check" for="audio-normalize">
						<input id="audio-normalize" type="checkbox" bind:checked={normalize} disabled={busy} />
						{t('audio.normalize')}
					</label>
				</div>
				<div class="field">
					<label for="audio-fade-in">{t('audio.fadeIn')}</label>
					<input
						id="audio-fade-in"
						class="input mono"
						type="number"
						min="0"
						max={clip.duration}
						step="0.01"
						bind:value={fadeInSeconds}
						disabled={busy}
						aria-describedby="audio-fade-hint"
					/>
				</div>
				<div class="field">
					<label for="audio-fade-out">{t('audio.fadeOut')}</label>
					<input
						id="audio-fade-out"
						class="input mono"
						type="number"
						min="0"
						max={clip.duration}
						step="0.01"
						bind:value={fadeOutSeconds}
						disabled={busy}
						aria-describedby="audio-fade-hint"
					/>
					<span id="audio-fade-hint" class="muted small-text">{t('audio.fadeHint')}</span>
				</div>
			</div>
			<button id="audio-apply" type="button" class="btn primary" onclick={apply} disabled={busy}>
				{busy ? t('audio.working') : t('audio.apply')}
			</button>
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

	audio {
		width: 100%;
	}

	.wave {
		width: 100%;
	}

	.wave canvas {
		display: block;
		width: 100%;
		height: 96px;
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

	@media (max-width: 720px) {
		.compare {
			grid-template-columns: minmax(0, 1fr);
		}
	}
</style>
