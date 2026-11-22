<script lang="ts">
	import { onDestroy, tick } from 'svelte';
	import { formatBytes } from '#lib/download.js';
	import { t } from '#lib/i18n/index.svelte.js';
	import Notice from '#lib/ui/Notice.svelte';
	import Segmented from '#lib/ui/Segmented.svelte';
	import {
		DEFAULT_BRUSH,
		DEFAULT_FEATHER,
		DEFAULT_TOLERANCE,
		MAX_BRUSH,
		MAX_DIMENSION,
		MAX_FEATHER,
		MAX_FILE_BYTES,
		MAX_PIXELS,
		MAX_TOLERANCE,
		MIN_BRUSH,
		MIN_TOLERANCE,
		checkCutoutFile,
		checkImageSize,
		cutoutFileName,
		featherMask,
		opaqueMask,
		paintMask,
		removeEdgeBackground,
		removeSimilarRegion,
		removedPercent,
		writeComposite,
		type BrushMode,
		type FileRejectReason,
		type SizeRejectReason
	} from './cutout.js';

	type CutMode = 'background' | 'object' | 'erase' | 'restore';
	type RejectReason = FileRejectReason | SizeRejectReason;
	type Loaded = { file: File; url: string; width: number; height: number };
	type Phase =
		| { type: 'empty' }
		| { type: 'rejected'; reason: RejectReason }
		| { type: 'opening'; file: File; url: string }
		| ({ type: 'ready' } & Loaded)
		| ({ type: 'working' } & Loaded);

	let phase = $state<Phase>({ type: 'empty' });
	let notice = $state<'only-first' | 'export' | undefined>(undefined);
	let dragging = $state(false);
	let mode = $state<CutMode>('background');
	let tolerance = $state(DEFAULT_TOLERANCE);
	let feather = $state(DEFAULT_FEATHER);
	let brush = $state(DEFAULT_BRUSH);
	let removed = $state(0);
	let canUndo = $state(false);
	let stage = $state<HTMLCanvasElement | undefined>(undefined);

	let sourcePixels: Uint8ClampedArray | undefined;
	let hardMask: Uint8Array | undefined;
	let undoMask: Uint8Array | undefined;
	let previewData: ImageData | undefined;
	let imageWidth = 0;
	let imageHeight = 0;
	let job = 0;
	let painting = false;
	let strokeStarted = false;
	let lastPoint: { x: number; y: number } | undefined;
	let previewQueued = false;

	const loaded = $derived(phase.type === 'ready' || phase.type === 'working' ? phase : undefined);
	const busy = $derived(phase.type === 'working' || phase.type === 'opening');

	function modeOptions(): { value: CutMode; label: string }[] {
		return [
			{ value: 'background', label: t('cutout.modeBackground') },
			{ value: 'object', label: t('cutout.modeObject') },
			{ value: 'erase', label: t('cutout.modeErase') },
			{ value: 'restore', label: t('cutout.modeRestore') }
		];
	}

	function releaseUrl(url: string): void {
		URL.revokeObjectURL(url);
	}

	function releaseLoaded(): void {
		if (phase.type === 'opening' || phase.type === 'ready' || phase.type === 'working') {
			releaseUrl(phase.url);
		}
		sourcePixels = undefined;
		hardMask = undefined;
		undoMask = undefined;
		previewData = undefined;
		imageWidth = 0;
		imageHeight = 0;
		canUndo = false;
		removed = 0;
		painting = false;
	}

	onDestroy(() => {
		job += 1;
		releaseLoaded();
	});

	function rejectionMessage(reason: RejectReason): string {
		if (reason === 'not-image') {
			return t('cutout.errNotImage');
		}
		if (reason === 'empty') {
			return t('cutout.errEmpty');
		}
		if (reason === 'too-big') {
			return t('cutout.errTooBig', { size: formatBytes(MAX_FILE_BYTES) });
		}
		if (reason === 'too-large') {
			return t('cutout.errTooLarge');
		}
		return t('cutout.errUnreadable');
	}

	function remember(): void {
		if (hardMask === undefined) {
			return;
		}
		undoMask = hardMask.slice();
		canUndo = true;
	}

	function paintPreview(soft: boolean): void {
		const canvas = stage;
		const pixels = sourcePixels;
		const mask = hardMask;
		if (canvas === undefined || pixels === undefined || mask === undefined || imageWidth < 1 || imageHeight < 1) {
			return;
		}
		const context = canvas.getContext('2d', { willReadFrequently: true });
		if (context === null) {
			return;
		}
		if (canvas.width !== imageWidth || canvas.height !== imageHeight) {
			canvas.width = imageWidth;
			canvas.height = imageHeight;
			previewData = undefined;
		}
		if (previewData === undefined || previewData.width !== imageWidth || previewData.height !== imageHeight) {
			previewData = context.createImageData(imageWidth, imageHeight);
		}
		const used = soft ? featherMask(mask, imageWidth, imageHeight, feather) : mask;
		writeComposite(pixels, used, previewData.data);
		context.putImageData(previewData, 0, 0);
		removed = removedPercent(mask);
	}

	function schedulePreview(soft: boolean): void {
		if (previewQueued) {
			return;
		}
		previewQueued = true;
		requestAnimationFrame(() => {
			previewQueued = false;
			paintPreview(soft);
		});
	}

	async function openImage(file: File): Promise<void> {
		const token = ++job;
		notice = undefined;
		releaseLoaded();
		const admission = checkCutoutFile({ name: file.name, type: file.type, size: file.size });
		if (!admission.ok) {
			phase = { type: 'rejected', reason: admission.reason };
			return;
		}
		const url = URL.createObjectURL(file);
		phase = { type: 'opening', file, url };
		try {
			const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
			if (token !== job) {
				bitmap.close();
				releaseUrl(url);
				return;
			}
			const nextWidth = bitmap.width;
			const nextHeight = bitmap.height;
			const size = checkImageSize(nextWidth, nextHeight);
			if (!size.ok) {
				bitmap.close();
				phase = { type: 'rejected', reason: size.reason };
				releaseUrl(url);
				return;
			}
			const canvas = document.createElement('canvas');
			canvas.width = nextWidth;
			canvas.height = nextHeight;
			const context = canvas.getContext('2d', { willReadFrequently: true });
			if (context === null) {
				bitmap.close();
				phase = { type: 'rejected', reason: 'unreadable' };
				releaseUrl(url);
				return;
			}
			context.drawImage(bitmap, 0, 0);
			const data = context.getImageData(0, 0, nextWidth, nextHeight);
			bitmap.close();
			if (token !== job) {
				releaseUrl(url);
				return;
			}
			sourcePixels = data.data;
			imageWidth = nextWidth;
			imageHeight = nextHeight;
			hardMask = opaqueMask(nextWidth, nextHeight);
			undoMask = undefined;
			canUndo = false;
			phase = { type: 'ready', file, url, width: nextWidth, height: nextHeight };
			await tick();
			paintPreview(true);
		} catch {
			// The file passed the name check but the browser could not decode it.
			if (token !== job) {
				releaseUrl(url);
				return;
			}
			phase = { type: 'rejected', reason: 'unreadable' };
			releaseUrl(url);
		}
	}

	function take(list: FileList): void {
		const file = list.item(0);
		if (file === null) {
			return;
		}
		notice = list.length > 1 ? 'only-first' : undefined;
		void openImage(file);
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

	function onPaste(event: ClipboardEvent): void {
		const files = event.clipboardData?.files;
		if (files === undefined || files.length === 0) {
			return;
		}
		const first = files.item(0);
		if (first === null || !first.type.startsWith('image/')) {
			return;
		}
		event.preventDefault();
		take(files);
	}

	function clear(): void {
		job += 1;
		notice = undefined;
		releaseLoaded();
		phase = { type: 'empty' };
	}

	async function applyBackground(): Promise<void> {
		const pixels = sourcePixels;
		const current = phase;
		if (pixels === undefined || hardMask === undefined || current.type !== 'ready') {
			return;
		}
		const token = ++job;
		remember();
		phase = { type: 'working', file: current.file, url: current.url, width: current.width, height: current.height };
		await tick();
		await new Promise((resolve) => {
			setTimeout(resolve, 0);
		});
		if (token !== job) {
			return;
		}
		const next = removeEdgeBackground(pixels, imageWidth, imageHeight, Number(tolerance));
		if (token !== job) {
			return;
		}
		hardMask = next;
		phase = { type: 'ready', file: current.file, url: current.url, width: current.width, height: current.height };
		paintPreview(true);
	}

	function undo(): void {
		if (undoMask === undefined || busy) {
			return;
		}
		hardMask = undoMask;
		undoMask = undefined;
		canUndo = false;
		paintPreview(true);
	}

	function resetMask(): void {
		if (hardMask === undefined || busy) {
			return;
		}
		remember();
		hardMask = opaqueMask(imageWidth, imageHeight);
		paintPreview(true);
	}

	function pointFrom(event: PointerEvent): { x: number; y: number } | undefined {
		const canvas = stage;
		if (canvas === undefined || canvas.width < 1 || canvas.height < 1) {
			return undefined;
		}
		const rect = canvas.getBoundingClientRect();
		if (rect.width <= 0 || rect.height <= 0) {
			return undefined;
		}
		const x = Math.round(((event.clientX - rect.left) / rect.width) * canvas.width - 0.5);
		const y = Math.round(((event.clientY - rect.top) / rect.height) * canvas.height - 0.5);
		if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) {
			return undefined;
		}
		return { x, y };
	}

	function paintLine(from: { x: number; y: number }, to: { x: number; y: number }, brushMode: BrushMode): void {
		const mask = hardMask;
		if (mask === undefined) {
			return;
		}
		const dx = to.x - from.x;
		const dy = to.y - from.y;
		const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy)));
		for (let step = 0; step <= steps; step += 1) {
			const x = Math.round(from.x + (dx * step) / steps);
			const y = Math.round(from.y + (dy * step) / steps);
			paintMask(mask, imageWidth, imageHeight, x, y, Number(brush), brushMode);
		}
	}

	function onPointerDown(event: PointerEvent): void {
		if (busy || hardMask === undefined || mode === 'background') {
			return;
		}
		const point = pointFrom(event);
		if (point === undefined) {
			return;
		}
		const canvas = stage;
		if (canvas !== undefined) {
			canvas.setPointerCapture(event.pointerId);
		}
		painting = true;
		strokeStarted = false;
		lastPoint = point;
		if (mode === 'erase' || mode === 'restore') {
			remember();
			strokeStarted = true;
			paintLine(point, point, mode);
			schedulePreview(false);
		}
	}

	function onPointerMove(event: PointerEvent): void {
		if (!painting || lastPoint === undefined || (mode !== 'erase' && mode !== 'restore')) {
			return;
		}
		const point = pointFrom(event);
		if (point === undefined) {
			return;
		}
		paintLine(lastPoint, point, mode);
		lastPoint = point;
		schedulePreview(false);
	}

	function onPointerUp(event: PointerEvent): void {
		if (!painting) {
			return;
		}
		const point = pointFrom(event) ?? lastPoint;
		painting = false;
		if (mode === 'object' && point !== undefined && !strokeStarted) {
			const pixels = sourcePixels;
			const mask = hardMask;
			if (pixels === undefined || mask === undefined) {
				return;
			}
			remember();
			hardMask = removeSimilarRegion(pixels, imageWidth, imageHeight, mask, point.x, point.y, Number(tolerance));
			paintPreview(true);
			return;
		}
		if (strokeStarted) {
			paintPreview(true);
		}
		strokeStarted = false;
		lastPoint = undefined;
	}

	function downloadPng(): void {
		const canvas = stage;
		const current = phase;
		if (canvas === undefined || (current.type !== 'ready' && current.type !== 'working')) {
			return;
		}
		paintPreview(true);
		canvas.toBlob((blob) => {
			if (blob === null) {
				notice = 'export';
				return;
			}
			const url = URL.createObjectURL(blob);
			const anchor = document.createElement('a');
			anchor.href = url;
			anchor.download = cutoutFileName(current.file.name);
			anchor.click();
			setTimeout(() => {
				URL.revokeObjectURL(url);
			}, 1000);
		}, 'image/png');
	}
</script>

<svelte:window onpaste={onPaste} />

<div class="stack">
	<div class="panel">
		<div class="panel-head">
			<span>{t('cutout.pick')}</span>
			<div class="row tight">
				{#if phase.type !== 'empty'}
					<button type="button" class="btn small" onclick={clear}>{t('cutout.clear')}</button>
				{/if}
				<label class="btn small file-pick">
					{t('cutout.pick')}
					<input id="cutout-file" type="file" accept="image/*,.png,.jpg,.jpeg,.webp,.gif,.bmp,.avif,.svg" onchange={onPick} />
				</label>
			</div>
		</div>
		<div
			class={['dropzone', { dragging }]}
			role="group"
			aria-label={t('cutout.dropLabel')}
			ondragover={(event) => {
				event.preventDefault();
				dragging = true;
			}}
			ondragleave={() => {
				dragging = false;
			}}
			ondrop={onDrop}
		>
			<span class="muted">{t('cutout.dropHint')}</span>
		</div>
		<p class="small-text muted">
			{t('cutout.limits', {
				size: formatBytes(MAX_FILE_BYTES),
				dimension: MAX_DIMENSION,
				pixels: MAX_PIXELS.toLocaleString()
			})}
		</p>
	</div>

	{#if notice === 'only-first'}
		<Notice tone="info">{t('cutout.onlyFirst')}</Notice>
	{/if}
	{#if notice === 'export'}
		<Notice tone="error">{t('cutout.errExport')}</Notice>
	{/if}
	{#if phase.type === 'rejected'}
		<Notice tone="error">{rejectionMessage(phase.reason)}</Notice>
	{/if}
	{#if phase.type === 'opening'}
		<Notice tone="info">{t('cutout.opening')}</Notice>
	{/if}
	{#if phase.type === 'working'}
		<Notice tone="info">{t('cutout.working')}</Notice>
	{/if}

	{#if loaded}
		<div class="compare">
			<section class="panel">
				<div class="panel-head"><span>{t('cutout.original')}</span></div>
				<div class="preview">
					<img src={loaded.url} alt={t('cutout.original')} />
				</div>
				<p class="small-text muted">{loaded.file.name}</p>
				<p class="small-text">{loaded.width} × {loaded.height}</p>
			</section>
			<section class="panel">
				<div class="panel-head">
					<span>{t('cutout.result')}</span>
					<button id="cutout-download" type="button" class="btn small primary" onclick={downloadPng} disabled={busy}>
						{t('cutout.download')}
					</button>
				</div>
				<div class="preview checker">
					<canvas
						id="cutout-stage"
						bind:this={stage}
						class={mode === 'background' ? '' : 'aim'}
						aria-label={t('cutout.canvasLabel')}
						onpointerdown={onPointerDown}
						onpointermove={onPointerMove}
						onpointerup={onPointerUp}
						onpointercancel={onPointerUp}
					>
						{t('cutout.canvasFallback')}
					</canvas>
				</div>
				<p id="cutout-removed" class="small-text" aria-live="polite">{t('cutout.removed', { percent: removed })}</p>
			</section>
		</div>

		<div class="panel">
			<Segmented name="cutout-mode" legend={t('cutout.mode')} bind:value={mode} options={modeOptions()} />
			{#if mode === 'background' || mode === 'object'}
				<div class="field">
					<label for="cutout-tolerance">{t('cutout.tolerance', { value: tolerance })}</label>
					<input
						id="cutout-tolerance"
						type="range"
						min={MIN_TOLERANCE}
						max={MAX_TOLERANCE}
						step="1"
						bind:value={tolerance}
						disabled={busy}
					/>
				</div>
			{/if}
			<div class="field">
				<label for="cutout-feather">{t('cutout.feather', { value: feather })}</label>
				<input
					id="cutout-feather"
					type="range"
					min="0"
					max={MAX_FEATHER}
					step="1"
					bind:value={feather}
					disabled={busy}
					oninput={() => paintPreview(true)}
				/>
			</div>
			{#if mode === 'erase' || mode === 'restore'}
				<div class="field">
					<label for="cutout-brush">{t('cutout.brush', { value: brush })}</label>
					<input id="cutout-brush" type="range" min={MIN_BRUSH} max={MAX_BRUSH} step="1" bind:value={brush} disabled={busy} />
				</div>
			{/if}
			{#if mode === 'background'}
				<p class="small-text muted">{t('cutout.backgroundHint')}</p>
			{:else if mode === 'object'}
				<p class="small-text muted">{t('cutout.objectHint')}</p>
			{:else}
				<p class="small-text muted">{t('cutout.brushHint')}</p>
			{/if}
			<div class="row tight">
				{#if mode === 'background'}
					<button id="cutout-apply" type="button" class="btn primary" onclick={applyBackground} disabled={busy}>
						{t('cutout.apply')}
					</button>
				{/if}
				<button id="cutout-undo" type="button" class="btn" onclick={undo} disabled={!canUndo || busy}>
					{t('cutout.undo')}
				</button>
				<button id="cutout-reset" type="button" class="btn" onclick={resetMask} disabled={busy}>
					{t('cutout.reset')}
				</button>
			</div>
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

	.preview {
		display: grid;
		place-items: center;
		min-height: 160px;
		padding: 12px;
		border-radius: var(--radius);
		background: var(--surface-2);
	}

	.preview img,
	.preview canvas {
		max-width: 100%;
		max-height: 320px;
		width: auto;
		height: auto;
	}

	.checker {
		background-color: #c5ccd4;
		background-image:
			linear-gradient(45deg, #eef2f6 25%, transparent 25%),
			linear-gradient(-45deg, #eef2f6 25%, transparent 25%),
			linear-gradient(45deg, transparent 75%, #eef2f6 75%),
			linear-gradient(-45deg, transparent 75%, #eef2f6 75%);
		background-size: 20px 20px;
		background-position:
			0 0,
			0 10px,
			10px -10px,
			-10px 0;
	}

	canvas.aim {
		cursor: crosshair;
		touch-action: none;
	}

	input[type='range'] {
		width: 100%;
	}

	@media (max-width: 720px) {
		.compare {
			grid-template-columns: minmax(0, 1fr);
		}
	}
</style>
