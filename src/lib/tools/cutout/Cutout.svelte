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
	let focused = $state(false);
	let zoom = $state(1);
	let viewWidth = $state(0);
	let spacePan = $state(false);
	let panning = $state(false);
	let ring = $state<{ x: number; y: number; diameter: number } | undefined>(undefined);
	let stage = $state<HTMLCanvasElement | undefined>(undefined);
	let viewportNode: HTMLDivElement | undefined;
	let toleranceTimer: ReturnType<typeof setTimeout> | undefined;
	let toleranceHeld = false;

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
	let zoomNow = 1;
	let scheduledLeft = 0;
	let scheduledTop = 0;
	let zoomFrame = 0;
	let panOrigin = { x: 0, y: 0, left: 0, top: 0 };

	const zoomStops = [1, 1.5, 2, 3, 4, 6, 8];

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
		ring = undefined;
		zoom = 1;
		zoomNow = 1;
		scheduledLeft = 0;
		scheduledTop = 0;
		panning = false;
	}

	function clearToleranceTimer(): void {
		if (toleranceTimer !== undefined) {
			clearTimeout(toleranceTimer);
			toleranceTimer = undefined;
		}
	}

	function clampZoom(value: number): number {
		if (!Number.isFinite(value)) {
			return 1;
		}
		const rounded = Math.round(value * 10) / 10;
		if (rounded < 1) {
			return 1;
		}
		if (rounded > 8) {
			return 8;
		}
		return rounded;
	}

	function maxViewHeight(): number {
		if (typeof window === 'undefined') {
			return focused ? 640 : 320;
		}
		if (focused) {
			return Math.min(window.innerHeight * 0.58, 760);
		}
		return 320;
	}

	function frameSize(): { width: number; height: number } {
		if (imageWidth < 1 || imageHeight < 1 || viewWidth <= 0) {
			return { width: 0, height: 0 };
		}
		const fit = Math.min(viewWidth / imageWidth, maxViewHeight() / imageHeight, 1);
		const scale = fit * clampZoom(zoom);
		return {
			width: Math.max(1, Math.round(imageWidth * scale)),
			height: Math.max(1, Math.round(imageHeight * scale))
		};
	}

	function zoomText(): string {
		const level = clampZoom(zoom);
		if (Number.isInteger(level)) {
			return String(level);
		}
		return level.toFixed(1);
	}

	function applyZoom(next: number, origin: { x: number; y: number } | undefined): void {
		const previous = zoomNow;
		const level = clampZoom(next);
		if (level === previous) {
			return;
		}
		const node = viewportNode;
		let originX = 0;
		let originY = 0;
		if (node !== undefined) {
			if (zoomFrame === 0) {
				scheduledLeft = node.scrollLeft;
				scheduledTop = node.scrollTop;
			}
			if (origin === undefined) {
				originX = node.clientWidth / 2;
				originY = node.clientHeight / 2;
			} else {
				originX = origin.x;
				originY = origin.y;
			}
			const imageX = (scheduledLeft + originX) / previous;
			const imageY = (scheduledTop + originY) / previous;
			scheduledLeft = imageX * level - originX;
			scheduledTop = imageY * level - originY;
		}
		zoom = level;
		zoomNow = level;
		if (node === undefined || zoomFrame !== 0) {
			return;
		}
		zoomFrame = requestAnimationFrame(() => {
			zoomFrame = 0;
			const current = viewportNode;
			if (current === undefined) {
				return;
			}
			current.scrollLeft = scheduledLeft;
			current.scrollTop = scheduledTop;
		});
	}

	function stepZoom(direction: number): void {
		const current = zoomNow;
		if (direction > 0) {
			for (let index = 0; index < zoomStops.length; index += 1) {
				const stop = zoomStops[index];
				if (stop !== undefined && stop > current + 0.05) {
					applyZoom(stop, undefined);
					return;
				}
			}
			return;
		}
		for (let index = zoomStops.length - 1; index >= 0; index -= 1) {
			const stop = zoomStops[index];
			if (stop !== undefined && stop < current - 0.05) {
				applyZoom(stop, undefined);
				return;
			}
		}
	}

	function onZoomInput(event: Event): void {
		const input = event.currentTarget;
		if (!(input instanceof HTMLInputElement)) {
			return;
		}
		applyZoom(Number(input.value), undefined);
	}

	function onViewportWheel(event: WheelEvent): void {
		if (!event.ctrlKey && !event.metaKey) {
			return;
		}
		const node = viewportNode;
		if (node === undefined) {
			return;
		}
		event.preventDefault();
		const rect = node.getBoundingClientRect();
		const factor = event.deltaY < 0 ? 1.1 : 1 / 1.1;
		applyZoom(zoomNow * factor, {
			x: event.clientX - rect.left,
			y: event.clientY - rect.top
		});
	}

	function onSpaceDown(event: KeyboardEvent): void {
		if (event.key !== ' ' || event.repeat || loaded === undefined) {
			return;
		}
		const target = event.target;
		if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLButtonElement) {
			return;
		}
		spacePan = true;
		event.preventDefault();
	}

	function onSpaceUp(event: KeyboardEvent): void {
		if (event.key !== ' ') {
			return;
		}
		spacePan = false;
	}

	function watchViewport(node: HTMLDivElement): () => void {
		viewportNode = node;
		let last = -1;
		const measure = (): void => {
			const next = node.clientWidth;
			if (next === last) {
				return;
			}
			last = next;
			viewWidth = next;
		};
		const observer = new ResizeObserver(() => {
			measure();
		});
		observer.observe(node);
		measure();
		const wheel = (event: WheelEvent): void => {
			onViewportWheel(event);
		};
		node.addEventListener('wheel', wheel, { passive: false });
		return () => {
			observer.disconnect();
			node.removeEventListener('wheel', wheel);
			if (viewportNode === node) {
				viewportNode = undefined;
			}
		};
	}

	onDestroy(() => {
		job += 1;
		clearToleranceTimer();
		if (zoomFrame !== 0) {
			cancelAnimationFrame(zoomFrame);
			zoomFrame = 0;
		}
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
		clearToleranceTimer();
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
			phase = { type: 'working', file, url, width: nextWidth, height: nextHeight };
			await tick();
			await new Promise((resolve) => {
				setTimeout(resolve, 0);
			});
			if (token !== job || sourcePixels === undefined) {
				return;
			}
			remember();
			hardMask = removeEdgeBackground(sourcePixels, imageWidth, imageHeight, Number(tolerance));
			if (token !== job) {
				return;
			}
			focused = mode !== 'background';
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
		clearToleranceTimer();
		toleranceHeld = false;
		focused = false;
		releaseLoaded();
		phase = { type: 'empty' };
	}

	function stageClass(): string {
		if (spacePan || panning) {
			return 'pan';
		}
		if (mode === 'object') {
			return 'aim';
		}
		if (mode === 'erase' || mode === 'restore') {
			return 'brush';
		}
		return '';
	}

	function placeRing(event: PointerEvent): void {
		if (mode !== 'erase' && mode !== 'restore') {
			ring = undefined;
			return;
		}
		const canvas = stage;
		if (canvas === undefined || canvas.width < 1) {
			ring = undefined;
			return;
		}
		const rect = canvas.getBoundingClientRect();
		if (rect.width <= 0) {
			ring = undefined;
			return;
		}
		const scale = rect.width / canvas.width;
		ring = {
			x: event.clientX - rect.left,
			y: event.clientY - rect.top,
			diameter: Math.max(2, Number(brush) * 2 * scale)
		};
	}

	function onToleranceDown(): void {
		if (mode !== 'background' || busy || toleranceHeld) {
			return;
		}
		clearToleranceTimer();
		remember();
		toleranceHeld = true;
	}

	function onToleranceUp(): void {
		toleranceHeld = false;
	}

	function scheduleBackground(): void {
		if (mode !== 'background') {
			return;
		}
		clearToleranceTimer();
		toleranceTimer = setTimeout(() => {
			toleranceTimer = undefined;
			const pixels = sourcePixels;
			if (mode !== 'background' || pixels === undefined) {
				return;
			}
			const token = job;
			const next = removeEdgeBackground(pixels, imageWidth, imageHeight, Number(tolerance));
			if (token !== job || sourcePixels !== pixels) {
				return;
			}
			hardMask = next;
			paintPreview(true);
		}, 40);
	}

	async function applyBackground(): Promise<void> {
		const pixels = sourcePixels;
		const current = phase;
		if (pixels === undefined || hardMask === undefined || current.type !== 'ready') {
			return;
		}
		clearToleranceTimer();
		const token = job;
		remember();
		phase = { type: 'working', file: current.file, url: current.url, width: current.width, height: current.height };
		await tick();
		await new Promise((resolve) => {
			setTimeout(resolve, 0);
		});
		if (token !== job) {
			return;
		}
		hardMask = removeEdgeBackground(pixels, imageWidth, imageHeight, Number(tolerance));
		if (token !== job) {
			return;
		}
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

	function startPan(event: PointerEvent): void {
		const node = viewportNode;
		if (node === undefined) {
			return;
		}
		panning = true;
		painting = false;
		ring = undefined;
		panOrigin = { x: event.clientX, y: event.clientY, left: node.scrollLeft, top: node.scrollTop };
		event.preventDefault();
		const canvas = stage;
		if (canvas !== undefined) {
			canvas.setPointerCapture(event.pointerId);
		}
	}

	function onPointerDown(event: PointerEvent): void {
		if (event.button === 1 || spacePan) {
			startPan(event);
			return;
		}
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
		placeRing(event);
		if (mode === 'erase' || mode === 'restore') {
			remember();
			strokeStarted = true;
			paintLine(point, point, mode);
			schedulePreview(false);
		}
	}

	function onPointerMove(event: PointerEvent): void {
		if (panning) {
			const node = viewportNode;
			if (node === undefined) {
				return;
			}
			node.scrollLeft = panOrigin.left - (event.clientX - panOrigin.x);
			node.scrollTop = panOrigin.top - (event.clientY - panOrigin.y);
			scheduledLeft = node.scrollLeft;
			scheduledTop = node.scrollTop;
			return;
		}
		placeRing(event);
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
		if (panning) {
			panning = false;
			return;
		}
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

<svelte:window onpaste={onPaste} onkeydown={onSpaceDown} onkeyup={onSpaceUp} />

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
		{#snippet tools()}
			<Segmented
				name="cutout-mode"
				legend={t('cutout.mode')}
				bind:value={mode}
				options={modeOptions()}
				onchange={(value) => {
					focused = value !== 'background';
					if (value !== 'erase' && value !== 'restore') {
						ring = undefined;
					}
				}}
			/>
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
						onpointerdown={onToleranceDown}
						onpointerup={onToleranceUp}
						onpointercancel={onToleranceUp}
						oninput={scheduleBackground}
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
		{/snippet}

		<div class={['compare', { focused }]}>
			<section class="panel original">
				<div class="panel-head"><span>{t('cutout.original')}</span></div>
				<div class="preview">
					<img src={loaded.url} alt={t('cutout.original')} />
				</div>
				<p class="small-text muted">{loaded.file.name}</p>
				<p class="small-text">{loaded.width} × {loaded.height}</p>
			</section>
			<section id="cutout-result" class={['panel', 'result', { focused }]}>
				<div class="panel-head">
					<span>{t('cutout.result')}</span>
					<div class="row tight">
						<button
							id="cutout-focus"
							type="button"
							class="btn small"
							aria-pressed={focused}
							onclick={() => {
								focused = !focused;
							}}
						>
							{focused ? t('cutout.compare') : t('cutout.focus')}
						</button>
						<button id="cutout-download" type="button" class="btn small primary" onclick={downloadPng} disabled={busy}>
							{t('cutout.download')}
						</button>
					</div>
				</div>
				<div class="preview">
					<div class="viewport" {@attach watchViewport}>
						<div
							class="stage-wrap checker"
							style:width={frameSize().width > 0 ? `${frameSize().width}px` : undefined}
							style:height={frameSize().height > 0 ? `${frameSize().height}px` : undefined}
						>
							<canvas
								id="cutout-stage"
								bind:this={stage}
								class={stageClass()}
								aria-label={t('cutout.canvasLabel')}
								onpointerdown={onPointerDown}
								onpointermove={onPointerMove}
								onpointerup={onPointerUp}
								onpointercancel={onPointerUp}
								onpointerleave={() => {
									ring = undefined;
								}}
								onauxclick={(event) => {
									event.preventDefault();
								}}
							>
								{t('cutout.canvasFallback')}
							</canvas>
							{#if ring !== undefined}
								<span
									class="ring"
									style:left="{ring.x}px"
									style:top="{ring.y}px"
									style:width="{ring.diameter}px"
									style:height="{ring.diameter}px"
									aria-hidden="true"
								></span>
							{/if}
						</div>
					</div>
				</div>
				<div class="zoom-controls">
					<label for="cutout-zoom">{t('cutout.zoom', { value: zoomText() })}</label>
					<div class="zoom-row">
						<button
							id="cutout-zoom-out"
							type="button"
							class="btn small"
							aria-label={t('cutout.zoomOut')}
							disabled={zoom <= 1 || busy}
							onclick={() => stepZoom(-1)}
						>
							−
						</button>
						<input
							id="cutout-zoom"
							type="range"
							min="1"
							max="8"
							step="0.1"
							value={zoom}
							disabled={busy}
							oninput={onZoomInput}
						/>
						<button
							id="cutout-zoom-in"
							type="button"
							class="btn small"
							aria-label={t('cutout.zoomIn')}
							disabled={zoom >= 8 || busy}
							onclick={() => stepZoom(1)}
						>
							+
						</button>
					</div>
					<p class="small-text muted">{t('cutout.zoomHint')}</p>
				</div>
				<p id="cutout-removed" class="small-text" aria-live="polite">{t('cutout.removed', { percent: removed })}</p>
				{#if focused}
					{@render tools()}
				{/if}
			</section>
		</div>

		{#if !focused}
			<div class="panel">
				{@render tools()}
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

	.panel-head {
		flex-wrap: wrap;
	}

	.compare {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 12px;
		align-items: start;
	}

	.compare.focused {
		grid-template-columns: 128px minmax(0, 1fr);
	}

	.preview {
		display: grid;
		place-items: center;
		min-height: 160px;
		padding: 12px;
		border-radius: var(--radius);
		background: var(--surface-2);
	}

	.preview img {
		max-width: 100%;
		max-height: 320px;
		width: auto;
		height: auto;
	}

	.compare.focused .original .preview {
		min-height: 0;
		padding: 6px;
	}

	.compare.focused .original img {
		max-height: 140px;
	}

	.result .preview {
		display: block;
		padding: 0;
		min-height: 0;
		min-width: 0;
	}

	.viewport {
		width: 100%;
		min-width: 0;
		overflow: auto;
		max-height: 320px;
		scrollbar-gutter: stable;
		overscroll-behavior: contain;
	}

	.compare.focused .result .viewport {
		max-height: min(58vh, 760px);
		min-height: 220px;
	}

	.stage-wrap {
		position: relative;
		line-height: 0;
	}

	.viewport canvas {
		display: block;
		width: 100%;
		height: 100%;
		max-width: none;
		max-height: none;
	}

	.zoom-controls {
		display: grid;
		gap: 6px;
	}

	.zoom-row {
		display: flex;
		align-items: center;
		gap: 8px;
	}

	.zoom-row input[type='range'] {
		flex: 1;
		min-width: 0;
	}

	.ring {
		position: absolute;
		border-radius: 50%;
		border: 1.5px solid #1b1b1b;
		box-shadow: 0 0 0 1px #ffffff;
		pointer-events: none;
		transform: translate(-50%, -50%);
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

	canvas.aim,
	canvas.brush,
	canvas.pan {
		cursor: crosshair;
		touch-action: none;
	}

	canvas.pan {
		cursor: grab;
	}

	canvas.pan:active {
		cursor: grabbing;
	}

	.seg-track {
		display: flex;
		flex-wrap: wrap;
		width: 100%;
	}

	input[type='range'] {
		width: 100%;
	}

	@media (max-width: 720px) {
		.compare,
		.compare.focused {
			grid-template-columns: minmax(0, 1fr);
		}

		.compare.focused .result {
			order: -1;
		}
	}
</style>
