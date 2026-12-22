import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect, test, type Page } from '@playwright/test';
import { prepareZXingModule, writeBarcode, type WriterOptions } from 'zxing-wasm/writer';
import { open } from './support';

const ARTIFACTS = 'verification-artifacts';
const BOLETO = '00190000090123456789012345678901234567890123';
const { resolve } = createRequire(import.meta.url);

prepareZXingModule({
	overrides: {
		wasmBinary: new Uint8Array(readFileSync(resolve('zxing-wasm/writer/zxing_writer.wasm'))).buffer
	}
});

async function symbol(text: string, format: WriterOptions['format'], scale: number) {
	const result = await writeBarcode(text, { format, scale });
	expect(result.error).toBe('');
	if (result.image === null) {
		throw new Error('no image');
	}
	return { png: Buffer.from(await result.image.arrayBuffer()), symbol: result.symbol };
}

/** A two-frame Y4M clip with the code centred on a white 1280x720 picture. */
async function cameraClip(text: string, format: WriterOptions['format'], scale: number): Promise<Buffer> {
	const width = 1280;
	const height = 720;
	const { symbol: code } = await symbol(text, format, 1);
	const luma = Buffer.alloc(width * height, 235);
	// Linear symbols come one row high; stretch them to a readable height.
	const rowHeight = code.height === 1 ? 240 : scale;
	const left = Math.floor((width - code.width * scale) / 2);
	const top = Math.floor((height - code.height * rowHeight) / 2);
	for (let y = 0; y < code.height * rowHeight; y += 1) {
		for (let x = 0; x < code.width * scale; x += 1) {
			const value = code.data[Math.floor(y / rowHeight) * code.width + Math.floor(x / scale)] ?? 255;
			luma[(top + y) * width + left + x] = value < 128 ? 16 : 235;
		}
	}
	const chroma = Buffer.alloc((width * height) / 2, 128);
	const frame = Buffer.concat([Buffer.from('FRAME\n'), luma, chroma]);
	return Buffer.concat([Buffer.from(`YUV4MPEG2 W${width} H${height} F10:1 Ip A1:1 C420jpeg\n`), frame, frame]);
}

async function readMode(page: Page): Promise<void> {
	await open(page, '/qr');
	await page.getByRole('radio', { name: 'Read', exact: true }).check({ force: true });
}

for (const [format, text, label] of [
	['EAN13', '7891000315507', 'EAN-13'],
	['ITF', BOLETO, 'ITF'],
	['Code128', 'PEDIDO-2026', 'Code 128']
] as const) {
	test(`scan: reads a ${label} barcode from an image`, async ({ page }) => {
		const { png } = await symbol(text, format, 3);
		await readMode(page);
		await page
			.locator('input[type="file"]')
			.setInputFiles({ name: 'code.png', mimeType: 'image/png', buffer: png });
		await expect(page.locator('#qr-decoded')).toHaveValue(text);
		await expect(page.getByText(`· ${label}`)).toBeVisible();
	});
}

test('scan: an image without a code explains what to do', async ({ page }) => {
	await readMode(page);
	const png = await page.screenshot({ clip: { x: 0, y: 0, width: 40, height: 40 } });
	await page
		.locator('input[type="file"]')
		.setInputFiles({ name: 'empty.png', mimeType: 'image/png', buffer: png });
	await expect(page.getByRole('alert')).toContainText('No QR code or barcode found');
});

test('scan: a denied camera explains how to recover', async ({ page }) => {
	await page.addInitScript(() => {
		Object.defineProperty(navigator, 'mediaDevices', {
			value: {
				getUserMedia: () => Promise.reject(new DOMException('denied', 'NotAllowedError'))
			}
		});
	});
	await readMode(page);
	await page.getByRole('button', { name: 'Use camera' }).click();
	await expect(page.getByRole('alert')).toContainText('Camera access was denied');
	await expect(page.getByRole('button', { name: 'Use camera' })).toBeEnabled();
});

test('scan: a browser that cannot start the reader gets an error, not a frozen page', async ({ page }) => {
	await page.addInitScript(() => {
		Object.defineProperty(window, 'Worker', {
			value: class {
				constructor() {
					throw new Error('blocked');
				}
			}
		});
	});
	const { png } = await symbol('7891000315507', 'EAN13', 3);
	await readMode(page);
	await page
		.locator('input[type="file"]')
		.setInputFiles({ name: 'code.png', mimeType: 'image/png', buffer: png });
	await expect(page.getByRole('alert')).toContainText('Could not load the reader');
});

test.describe('scan with a camera', () => {
	test.skip(({ browserName }) => browserName !== 'chromium', 'only Chromium can play a file as the camera');

	/** Runs `use` in a browser whose camera shows `clip`, recording the streams it opens. */
	async function withCamera(clip: Buffer, baseURL: string | undefined, use: (page: Page) => Promise<void>) {
		const dir = mkdtempSync(join(tmpdir(), 'dev-tools-camera-'));
		const file = join(dir, 'camera.y4m');
		writeFileSync(file, clip);
		const browser = await chromium.launch({
			args: [
				'--use-fake-ui-for-media-stream',
				'--use-fake-device-for-media-stream',
				`--use-file-for-fake-video-capture=${file}`
			]
		});
		try {
			const page = await browser.newPage({ baseURL, serviceWorkers: 'block' });
			await page.addInitScript(() => {
				const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
				const tracks: MediaStreamTrack[] = [];
				Object.defineProperty(window, 'cameraTracks', { value: tracks });
				navigator.mediaDevices.getUserMedia = async (constraints) => {
					const stream = await original(constraints);
					tracks.push(...stream.getTracks());
					return stream;
				};
			});
			await use(page);
		} finally {
			await browser.close();
			rmSync(dir, { recursive: true, force: true });
		}
	}

	function trackStates(page: Page): Promise<string> {
		return page.evaluate('window.cameraTracks.map((track) => track.readyState).join()');
	}

	for (const [format, text, scale] of [
		['QRCode', 'https://example.dev/camera', 12],
		['EAN13', '7891000315507', 6],
		['ITF', BOLETO, 2]
	] as const) {
		test(`reads ${format} and turns the camera off`, async ({ baseURL }) => {
			await withCamera(await cameraClip(text, format, scale), baseURL, async (page) => {
				await readMode(page);
				await page.getByRole('button', { name: 'Use camera' }).click();
				await expect(page.locator('#qr-decoded')).toHaveValue(text);
				await expect(page.locator('video')).toHaveCount(0);
				expect(await trackStates(page)).toBe('ended');
				await page.screenshot({ path: `${ARTIFACTS}/scan-camera-${format}.png`, fullPage: true });
			});
		});
	}

	const BLANK = Buffer.concat([
		Buffer.from('YUV4MPEG2 W640 H480 F10:1 Ip A1:1 C420jpeg\nFRAME\n'),
		Buffer.alloc(640 * 480, 200),
		Buffer.alloc((640 * 480) / 2, 128)
	]);

	test('explains when the camera is taken away while reading', async ({ baseURL }) => {
		await withCamera(BLANK, baseURL, async (page) => {
			await readMode(page);
			await page.getByRole('button', { name: 'Use camera' }).click();
			await expect(page.locator('video')).toBeVisible();
			// stop() does not fire `ended`; the browser does when a device goes away.
			await page.evaluate("window.cameraTracks[0].dispatchEvent(new Event('ended'))");
			await expect(page.getByRole('alert')).toContainText('The camera did not respond');
			await expect(page.locator('video')).toHaveCount(0);
			expect(await trackStates(page)).toBe('ended');
		});
	});

	test('turns the camera off when the tab is left while reading', async ({ baseURL }) => {
		await withCamera(BLANK, baseURL, async (page) => {
			await readMode(page);
			await page.getByRole('button', { name: 'Use camera' }).click();
			await expect(page.locator('video')).toBeVisible();
			await page.evaluate(() => {
				Object.defineProperty(document, 'visibilityState', { value: 'hidden' });
				document.dispatchEvent(new Event('visibilitychange'));
			});
			await expect(page.locator('video')).toHaveCount(0);
			expect(await trackStates(page)).toBe('ended');
		});
	});

	test('does not turn the camera on in a tab left during the permission prompt', async ({ baseURL }) => {
		await withCamera(BLANK, baseURL, async (page) => {
			await readMode(page);
			await page.evaluate(() => {
				Object.defineProperty(document, 'visibilityState', { value: 'hidden' });
			});
			await page.getByRole('button', { name: 'Use camera' }).click();
			await expect.poll(() => trackStates(page)).toBe('ended');
			await expect(page.locator('video')).toHaveCount(0);
			await expect(page.getByRole('button', { name: 'Use camera' })).toBeVisible();
		});
	});

	test('keeps looking without a code and releases the camera on stop and on leaving', async ({ baseURL }) => {
		await withCamera(BLANK, baseURL, async (page) => {
			await readMode(page);
			await page.getByRole('button', { name: 'Use camera' }).click();
			await expect(page.locator('video')).toBeVisible();
			await page.waitForTimeout(600);
			expect(await trackStates(page)).toBe('live');
			await page.screenshot({ path: `${ARTIFACTS}/scan-camera-live.png`, fullPage: true });
			await page.getByRole('button', { name: 'Stop camera' }).click();
			await expect(page.locator('video')).toHaveCount(0);
			expect(await trackStates(page)).toBe('ended');

			await page.getByRole('button', { name: 'Use camera' }).click();
			await expect(page.locator('video')).toBeVisible();
			await page.getByRole('radio', { name: 'Generate', exact: true }).check({ force: true });
			expect(await trackStates(page)).toBe('ended,ended');
		});
	});
});

test.describe('scan offline', () => {
	test.use({ serviceWorkers: 'allow' });

	test('scan: reads a barcode offline that was never used online', async ({ page, context, browserName }) => {
		test.skip(browserName !== 'chromium', 'same coverage as the offline journey');
		const { png } = await symbol('7891000315507', 'EAN13', 3);
		await open(page, '/');
		await page.evaluate(async () => {
			await navigator.serviceWorker.ready;
		});
		await page.reload();
		await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
		await context.setOffline(true);
		await readMode(page);
		await page
			.locator('input[type="file"]')
			.setInputFiles({ name: 'code.png', mimeType: 'image/png', buffer: png });
		await expect(page.locator('#qr-decoded')).toHaveValue('7891000315507');
	});
});
