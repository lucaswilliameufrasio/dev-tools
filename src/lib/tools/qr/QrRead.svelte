<script lang="ts">
	import { onDestroy } from 'svelte';
	import type { Attachment } from 'svelte/attachments';
	import { t } from '#lib/i18n/index.svelte.js';
	import CopyButton from '#lib/ui/CopyButton.svelte';
	import Notice from '#lib/ui/Notice.svelte';
	import {
		cameraProblem,
		codeKey,
		confirmedCodes,
		fitWithin,
		formatLabel,
		type CameraProblem,
		type ScannedCode
	} from './codes';
	import { looksLikeUrl } from './qr';
	import { createScanner, type Scanner, type ScanOutcome } from './scanRunner';

	type ReadState =
		| { kind: 'idle' }
		| { kind: 'busy' }
		| { kind: 'starting' }
		| { kind: 'live'; stream: MediaStream; cameras: MediaDeviceInfo[]; cameraId: string }
		| { kind: 'error'; message: 'noCode' | 'notImage' | 'scanner' }
		| { kind: 'cameraError'; problem: CameraProblem }
		| { kind: 'ok'; codes: ScannedCode[]; preview: string | undefined };

	const MAX_IMAGE_DIMENSION = 2000;
	const MAX_FRAME_DIMENSION = 1920;
	const FRAME_PAUSE_MS = 80;

	const CAMERA_ERRORS = {
		unsupported: 'qr.camUnsupported',
		denied: 'qr.camDenied',
		notFound: 'qr.camNotFound',
		inUse: 'qr.camInUse',
		generic: 'qr.camGeneric'
	} as const;
	const READ_ERRORS = {
		noCode: 'qr.errNoCode',
		notImage: 'qr.errNotImage',
		scanner: 'qr.errScanner'
	} as const;

	let readState = $state.raw<ReadState>({ kind: 'idle' });
	let linkOpenedFor = $state<string | undefined>(undefined);
	let dragging = $state(false);
	let scanner: Scanner | undefined;
	// Bumped whenever a new read starts or the current one is dropped, so late
	// answers (permission prompt, decoder) from an older one are ignored.
	let session = 0;

	const cameraOn = $derived(readState.kind === 'live' || readState.kind === 'starting');

	function stopStream(stream: MediaStream): void {
		for (const track of stream.getTracks()) {
			track.stop();
		}
	}

	/** Releases what the current state holds and moves to the next one. */
	function transition(next: ReadState): void {
		if (readState.kind === 'live') {
			stopStream(readState.stream);
		}
		if (readState.kind === 'ok' && readState.preview !== undefined) {
			URL.revokeObjectURL(readState.preview);
		}
		readState = next;
	}

	function begin(next: ReadState): number {
		session += 1;
		linkOpenedFor = undefined;
		transition(next);
		return session;
	}

	/** Reads an image; a browser that cannot run the worker counts as a failure. */
	async function scan(image: ImageData): Promise<ScanOutcome> {
		try {
			scanner ??= createScanner();
			return await scanner.scan(image);
		} catch {
			return { ok: false };
		}
	}

	function dropScanner(): void {
		scanner?.close();
		scanner = undefined;
	}

	onDestroy(() => {
		session += 1;
		transition({ kind: 'idle' });
		dropScanner();
	});

	async function imagePixels(file: File): Promise<ImageData | undefined> {
		let bitmap: ImageBitmap | undefined;
		try {
			bitmap = await createImageBitmap(file);
			const { width, height } = fitWithin(bitmap.width, bitmap.height, MAX_IMAGE_DIMENSION);
			const canvas = document.createElement('canvas');
			canvas.width = width;
			canvas.height = height;
			const context = canvas.getContext('2d', { willReadFrequently: true });
			if (!context) {
				return undefined;
			}
			// Transparent pixels would read as black and hide the code.
			context.fillStyle = '#ffffff';
			context.fillRect(0, 0, width, height);
			context.drawImage(bitmap, 0, 0, width, height);
			return context.getImageData(0, 0, width, height);
		} catch {
			return undefined;
		} finally {
			bitmap?.close();
		}
	}

	async function readFile(file: File): Promise<void> {
		const mine = begin({ kind: 'busy' });
		const pixels = await imagePixels(file);
		if (mine !== session) {
			return;
		}
		if (pixels === undefined) {
			transition({ kind: 'error', message: 'notImage' });
			return;
		}
		const outcome = await scan(pixels);
		if (mine !== session) {
			return;
		}
		if (!outcome.ok) {
			dropScanner();
			transition({ kind: 'error', message: 'scanner' });
		} else if (outcome.codes.length === 0) {
			transition({ kind: 'error', message: 'noCode' });
		} else {
			transition({ kind: 'ok', codes: outcome.codes, preview: URL.createObjectURL(file) });
		}
	}

	async function startCamera(cameraId?: string): Promise<void> {
		const mine = begin({ kind: 'starting' });
		if (navigator.mediaDevices === undefined) {
			transition({ kind: 'cameraError', problem: 'unsupported' });
			return;
		}
		let stream: MediaStream | undefined;
		try {
			stream = await navigator.mediaDevices.getUserMedia({
				audio: false,
				video: {
					...(cameraId === undefined
						? { facingMode: { ideal: 'environment' } }
						: { deviceId: { exact: cameraId } }),
					width: { ideal: 1920 },
					height: { ideal: 1080 }
				}
			});
			if (mine !== session) {
				stopStream(stream);
				return;
			}
			const track = stream.getVideoTracks()[0];
			track?.addEventListener('ended', () => {
				if (mine === session) {
					begin({ kind: 'cameraError', problem: 'inUse' });
				}
			});
			// Names are only available after the permission is granted.
			const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
			if (mine !== session) {
				stopStream(stream);
				return;
			}
			// The tab may have been left while the permission was being asked.
			if (document.visibilityState === 'hidden') {
				stopStream(stream);
				begin({ kind: 'idle' });
				return;
			}
			transition({
				kind: 'live',
				stream,
				cameras: devices.filter((device) => device.kind === 'videoinput'),
				cameraId: track?.getSettings().deviceId ?? ''
			});
		} catch (error) {
			if (stream !== undefined) {
				stopStream(stream);
			}
			if (mine === session) {
				transition({ kind: 'cameraError', problem: cameraProblem(error) });
			}
		}
	}

	function stopCamera(): void {
		begin({ kind: 'idle' });
	}

	function wait(ms: number): Promise<void> {
		return new Promise((resolve) => {
			setTimeout(resolve, ms);
		});
	}

	/** Reads frames, one at a time, until a code is found or the camera stops. */
	async function scanFrames(video: HTMLVideoElement, mine: number): Promise<void> {
		const canvas = document.createElement('canvas');
		const context = canvas.getContext('2d', { willReadFrequently: true });
		if (!context) {
			transition({ kind: 'error', message: 'scanner' });
			return;
		}
		let previous: ScannedCode[] = [];
		while (mine === session) {
			if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth > 0) {
				const { width, height } = fitWithin(video.videoWidth, video.videoHeight, MAX_FRAME_DIMENSION);
				if (canvas.width !== width || canvas.height !== height) {
					canvas.width = width;
					canvas.height = height;
				}
				context.drawImage(video, 0, 0, width, height);
				const outcome = await scan(context.getImageData(0, 0, width, height));
				if (mine !== session) {
					return;
				}
				if (!outcome.ok) {
					dropScanner();
					transition({ kind: 'error', message: 'scanner' });
					return;
				}
				const codes = confirmedCodes(previous, outcome.codes);
				if (codes.length > 0) {
					session += 1;
					transition({ kind: 'ok', codes, preview: undefined });
					return;
				}
				previous = outcome.codes;
			}
			await wait(FRAME_PAUSE_MS);
		}
	}

	function showStream(stream: MediaStream): Attachment<HTMLVideoElement> {
		return (video) => {
			video.srcObject = stream;
			// Rejects when the camera is stopped before playback starts.
			video.play().catch(() => {});
			void scanFrames(video, session);
		};
	}

	/** Do not keep the camera on in a tab nobody is looking at. */
	function onVisibility(): void {
		if (document.visibilityState === 'hidden' && readState.kind === 'live') {
			stopCamera();
		}
	}

	function onPick(event: Event & { currentTarget: HTMLInputElement }): void {
		const file = event.currentTarget.files?.[0];
		if (file) {
			void readFile(file);
		}
		event.currentTarget.value = '';
	}

	function onDrop(event: DragEvent): void {
		event.preventDefault();
		dragging = false;
		const file = event.dataTransfer?.files[0];
		if (file) {
			void readFile(file);
		}
	}

	function onPaste(event: ClipboardEvent): void {
		const file = event.clipboardData?.files[0];
		if (file) {
			event.preventDefault();
			void readFile(file);
		}
	}
</script>

<svelte:window onpaste={onPaste} />
<svelte:document onvisibilitychange={onVisibility} />

<div class="panel">
	<div class="panel-head">
		<span>{t('qr.readTitle')}</span>
		<div class="row tight">
			{#if cameraOn}
				<button type="button" class="btn small" onclick={stopCamera}>{t('qr.camStop')}</button>
			{:else}
				<button type="button" class="btn small primary" onclick={() => startCamera()}>
					{t('qr.camStart')}
				</button>
			{/if}
			<label class="btn small file-pick">
				{t('qr.pick')}
				<input type="file" accept="image/*" onchange={onPick} />
			</label>
		</div>
	</div>
	{#if readState.kind === 'live'}
		{#if readState.cameras.length > 1}
			<div class="field">
				<label for="qr-camera">{t('qr.camera')}</label>
				<select
					id="qr-camera"
					class="input"
					value={readState.cameraId}
					onchange={(event) => startCamera(event.currentTarget.value)}
				>
					{#each readState.cameras as camera, index (camera.deviceId)}
						<option value={camera.deviceId}>
							{camera.label === '' ? `${t('qr.camera')} ${index + 1}` : camera.label}
						</option>
					{/each}
				</select>
			</div>
		{/if}
		{#key readState.stream}
			<video
				class="camera"
				aria-label={t('qr.camLabel')}
				muted
				playsinline
				{@attach showStream(readState.stream)}
			></video>
		{/key}
		<Notice tone="info">{t('qr.camHint')}</Notice>
	{:else}
		<div
			class="dropzone"
			class:dragging
			role="group"
			aria-label={t('qr.dropLabel')}
			ondragover={(event) => {
				event.preventDefault();
				dragging = true;
			}}
			ondragleave={() => (dragging = false)}
			ondrop={onDrop}
		>
			<span class="muted">{t('qr.dropHint')}</span>
		</div>
		<span class="small-text muted">{t('qr.formats')}</span>
	{/if}
</div>

{#if readState.kind === 'starting'}
	<Notice tone="info">{t('qr.camStarting')}</Notice>
{:else if readState.kind === 'busy'}
	<Notice tone="info">{t('qr.reading')}</Notice>
{:else if readState.kind === 'cameraError'}
	<Notice tone="error">{t(CAMERA_ERRORS[readState.problem])}</Notice>
{:else if readState.kind === 'error'}
	<Notice tone="error">{t(READ_ERRORS[readState.message])}</Notice>
{:else if readState.kind === 'ok'}
	{#each readState.codes as code, index (codeKey(code))}
		{@const fieldId = index === 0 ? 'qr-decoded' : `qr-decoded-${index + 1}`}
		<div class="panel">
			<div class="panel-head">
				<label for={fieldId}>{t('qr.decoded')} · {formatLabel(code.format)}</label>
				<CopyButton value={code.text} />
			</div>
			<textarea
				id={fieldId}
				class="area result"
				readonly
				rows={code.linear ? 2 : 4}
				value={code.text}
				spellcheck="false"></textarea>
			{#if looksLikeUrl(code.text)}
				<Notice tone="info">{t('qr.urlNotice')}</Notice>
				{#if linkOpenedFor === code.text}
					<a href={code.text.trim()} target="_blank" rel="noopener noreferrer" class="mono link">
						{t('qr.openedLink')}: {code.text.trim()}
					</a>
				{:else}
					<div>
						<button type="button" class="btn small" onclick={() => (linkOpenedFor = code.text)}>
							{t('qr.openLink')}
						</button>
					</div>
				{/if}
			{/if}
		</div>
	{/each}
	{#if readState.preview !== undefined}
		<img class="read-img" src={readState.preview} alt={t('qr.readPreviewAlt')} />
	{/if}
{/if}

<style>
	.camera {
		display: block;
		width: 100%;
		max-height: 60vh;
		object-fit: contain;
		background: #000000;
		border-radius: var(--radius);
	}

	.area.result {
		min-height: 0;
	}

	.link {
		overflow-wrap: anywhere;
	}

	.read-img {
		max-width: 100%;
		max-height: 280px;
		object-fit: contain;
		align-self: center;
	}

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
</style>
