import { AUDIO_INPUT_CODECS, AUDIO_OUTPUT } from '../src/lib/tools/audio/audio';
import { VIDEO_INPUT_CODECS, VIDEO_OUTPUT_CODECS } from '../src/lib/tools/video/video';
import { open } from './support';
import { expect, test, type Page } from '@playwright/test';

async function expectCodecProbe(
	page: Page,
	groupId: string,
	codecs: readonly { id: string; mimes: readonly string[] }[],
	kind: 'audio' | 'video' | 'recorder'
): Promise<void> {
	const support = await page.evaluate(
		({ rows, probe }) => {
			const audio = probe === 'audio' ? document.createElement('audio') : undefined;
			const video = probe === 'video' ? document.createElement('video') : undefined;
			const result: Record<string, boolean> = {};
			for (const row of rows) {
				let accepted = false;
				for (const mime of row.mimes) {
					if (probe === 'recorder') {
						if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(mime)) {
							accepted = true;
						}
					} else if (audio !== undefined) {
						const value = audio.canPlayType(mime);
						if (value === 'probably' || value === 'maybe') {
							accepted = true;
						}
					} else if (video !== undefined) {
						const value = video.canPlayType(mime);
						if (value === 'probably' || value === 'maybe') {
							accepted = true;
						}
					}
				}
				result[row.id] = accepted;
			}
			return result;
		},
		{
			rows: codecs.map((codec) => ({ id: codec.id, mimes: [...codec.mimes] })),
			probe: kind
		}
	);
	for (const codec of codecs) {
		const accepted = support[codec.id] === true ? 'yes' : 'no';
		await expect(page.locator(`#${groupId} [data-codec="${codec.id}"]`)).toHaveAttribute(
			'data-accepted',
			accepted
		);
	}
}

// The headless browser reports en-US, so the interface is in English.

async function chooseMode(page: Page, name: string): Promise<void> {
	await page.getByRole('radio', { name, exact: true }).check({ force: true });
}

test.describe('slow hashes', () => {
	test('bcrypt: generate, then verify a match and a mismatch', async ({ page }) => {
		await open(page, '/bcrypt');
		await page.locator('#bcrypt-password').fill('correct horse');
		await page.locator('#bcrypt-cost').fill('4');
		await page.getByRole('button', { name: 'Generate hash' }).click();
		const hash = await expect
			.poll(async () => page.locator('#bcrypt-output').inputValue())
			.toMatch(/^\$2b\$04\$/)
			.then(async () => page.locator('#bcrypt-output').inputValue());

		await chooseMode(page, 'Verify');
		await page.locator('#bcrypt-password').fill('correct horse');
		await page.locator('#bcrypt-hash').fill(hash);
		await page.getByRole('button', { name: 'Verify', exact: true }).click();
		await expect(page.getByText('The password matches the hash.')).toBeVisible();

		await page.locator('#bcrypt-password').fill('wrong horse');
		await page.getByRole('button', { name: 'Verify', exact: true }).click();
		await expect(page.getByText('The password does NOT match the hash.')).toBeVisible();
	});

	test('bcrypt: a slow computation can be cancelled and the page stays usable', async ({ page }) => {
		await open(page, '/bcrypt');
		await page.locator('#bcrypt-password').fill('x');
		await page.locator('#bcrypt-cost').fill('15');
		await page.getByRole('button', { name: 'Generate hash' }).click();
		await expect(page.getByText(/Computing/)).toBeVisible();
		await page.getByRole('button', { name: 'Cancel' }).click();
		await expect(page.getByText('Computation cancelled.')).toBeVisible();
		await expect(page.locator('#bcrypt-password')).toBeEnabled();
	});

	test('argon2: generate, verify a match and a mismatch', async ({ page }) => {
		await open(page, '/argon2');
		await page.locator('#argon2-password').fill('correct horse');
		await page.locator('#argon2-memory').fill('64');
		await page.getByRole('button', { name: 'Generate hash' }).click();
		await expect(page.locator('#argon2-encoded')).toHaveValue(/^\$argon2id\$/);
		const encoded = await page.locator('#argon2-encoded').inputValue();

		await chooseMode(page, 'Verify');
		await page.locator('#argon2-password').fill('correct horse');
		await page.locator('#argon2-hash').fill(encoded);
		await page.getByRole('button', { name: 'Verify', exact: true }).click();
		await expect(page.getByText('The password matches the hash.')).toBeVisible();

		await page.locator('#argon2-password').fill('nope');
		await page.getByRole('button', { name: 'Verify', exact: true }).click();
		await expect(page.getByText('The password does NOT match the hash.')).toBeVisible();
	});

	test('argon2: a slow computation can be cancelled', async ({ page }) => {
		await open(page, '/argon2');
		await page.locator('#argon2-password').fill('x');
		await page.locator('#argon2-memory').fill('262144');
		await page.locator('#argon2-iterations').fill('60');
		await page.getByRole('button', { name: 'Generate hash' }).click();
		await expect(page.getByText(/Computing/)).toBeVisible();
		await page.getByRole('button', { name: 'Cancel' }).click();
		await expect(page.getByText('Computation cancelled.')).toBeVisible();
		await expect(page.locator('#argon2-password')).toBeEnabled();
	});
});

test('jwt: sign with HS256, then verify the token, then reject a tampered one', async ({ page }) => {
	await open(page, '/jwt');
	await chooseMode(page, 'Sign');
	await page.locator('#jwts-key').fill('s3cret');
	await expect(page.locator('#jwts-output')).toHaveValue(/^eyJ/);
	const token = await page.locator('#jwts-output').inputValue();

	await chooseMode(page, 'Verify');
	await page.locator('#jwt-input').fill(token);
	await page.locator('#jwtv-key').fill('s3cret');
	await expect(page.getByText('Valid signature', { exact: true })).toBeVisible();

	await page.locator('#jwtv-key').fill('another secret');
	await expect(page.getByText('Invalid signature', { exact: true })).toBeVisible();
});

test.describe('json to code', () => {
	const EXPECTED: Record<string, RegExp> = {
		typescript: /interface Root|type Root/,
		go: /type Root struct/,
		rust: /struct Root/,
		dart: /class Root/,
		kotlin: /data class Root/,
		swift: /struct Root: Codable/,
		csharp: /class Root/,
		java: /record Root/,
		python: /class Root/,
		zod: /z\.object/,
		jsonschema: /"\$schema"/
	};

	for (const [language, pattern] of Object.entries(EXPECTED)) {
		test(`emits ${language}`, async ({ page }) => {
			await open(page, '/jsontypes');
			await page.locator('#jsontypes-language').selectOption(language);
			await expect(page.locator('#jsontypes-output')).toHaveValue(pattern);
		});
	}
});

test('qr: a generated PNG is read back to the same text', async ({ page }) => {
	await open(page, '/qr');
	const text = 'https://example.dev/ola?x=1';
	await page.locator('#qr-url').fill(text);
	const downloadPromise = page.waitForEvent('download');
	await page.getByRole('button', { name: /PNG/ }).click();
	const download = await downloadPromise;
	const path = await download.path();

	await chooseMode(page, 'Read');
	await page.locator('input[type="file"]').setInputFiles(path);
	await expect(page.locator('#qr-decoded')).toHaveValue(text);
});

function storedZip(name: string, data: Buffer): Buffer {
	const fileName = Buffer.from(name);
	const local = Buffer.alloc(30 + fileName.length);
	local.writeUInt32LE(0x04034b50, 0);
	local.writeUInt16LE(0x800, 6);
	local.writeUInt32LE(data.length, 18);
	local.writeUInt32LE(data.length, 22);
	local.writeUInt16LE(fileName.length, 26);
	fileName.copy(local, 30);
	const central = Buffer.alloc(46 + fileName.length);
	central.writeUInt32LE(0x02014b50, 0);
	central.writeUInt16LE(0x800, 8);
	central.writeUInt32LE(data.length, 20);
	central.writeUInt32LE(data.length, 24);
	central.writeUInt16LE(fileName.length, 28);
	fileName.copy(central, 46);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(1, 8);
	eocd.writeUInt16LE(1, 10);
	eocd.writeUInt32LE(central.length, 12);
	eocd.writeUInt32LE(local.length + data.length, 16);
	return Buffer.concat([local, data, central, eocd]);
}

test('image: walks several files and a zip one at a time', async ({ page }) => {
	const png = Buffer.from(
		'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
		'base64'
	);
	await open(page, '/image');
	await expect(page.getByText('Drop several images, a folder or a ZIP file.')).toBeVisible();
	await expect(page.getByText(/one image at a time/)).toBeVisible();
	await expect(page.getByText(/vary from browser to browser/)).toBeVisible();
	await expect(page.locator('input[type="file"]')).toHaveAttribute('multiple', '');

	await page.locator('input[type="file"]').setInputFiles({
		name: 'broken.zip',
		mimeType: 'application/zip',
		buffer: Buffer.from('PK\x03\x04')
	});
	await expect(page.getByRole('alert')).toContainText('Could not read the ZIP file.');

	await page.locator('input[type="file"]').setInputFiles([
		{ name: 'a.png', mimeType: 'image/png', buffer: png },
		{ name: 'b.png', mimeType: 'image/png', buffer: png }
	]);
	await expect(page.locator('#image-queue')).toContainText('1 of 2');
	await expect(page.locator('#image-queue')).toContainText('a.png');
	await expect(page.locator('#image-apply-all')).toBeVisible();
	await expect(page.locator('#image-download-all')).toHaveCount(0);
	await chooseMode(page, 'Outputs');
	await expect(page.locator('textarea').first()).toHaveValue(/^data:image\/png;base64,/);
	await page.locator('#image-next').click();
	await expect(page.locator('#image-queue')).toContainText('2 of 2');
	await expect(page.locator('#image-queue')).toContainText('b.png');
	await expect(page.locator('#image-next')).toBeDisabled();

	await page.locator('input[type="file"]').setInputFiles({
		name: 'pack.zip',
		mimeType: 'application/zip',
		buffer: storedZip('inside.png', png)
	});
	await expect(page.getByText('inside.png').first()).toBeVisible();
	await expect(page.locator('#image-queue')).toHaveCount(0);
	await expect(page.locator('textarea').first()).toHaveValue(/^data:image\/png;base64,/);
});

test('image: applies one configuration to every file and reports the savings', async ({ page }) => {
	const png = Buffer.from(
		'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
		'base64'
	);
	await open(page, '/image');
	await page.locator('input[type="file"]').setInputFiles([
		{ name: 'a.png', mimeType: 'image/png', buffer: png },
		{ name: 'b.png', mimeType: 'image/png', buffer: png }
	]);
	await chooseMode(page, 'Convert');
	await page.locator('#image-apply-all').check();
	await expect(page.locator('#image-download-all')).toBeVisible();
	await expect(page.locator('#image-format option[value="image/jpeg"]')).toHaveCount(1);
	await page.locator('#image-format').selectOption('image/jpeg');
	const downloadPromise = page.waitForEvent('download');
	await page.locator('#image-download-all').click();
	const download = await downloadPromise;
	expect(download.suggestedFilename()).toBe('images.zip');
	const report = page.locator('#image-batch-report');
	await expect(report).toBeVisible();
	await expect(report.locator('.savings-percent')).toContainText('%');
	await expect(report.locator('.savings-name')).toHaveText([/^a\./, /^b\./]);
	await expect(report).toContainText('→');
	await expect(report).toContainText(/You saved|The set grew|The total size did not change/);
});

test('image: reads a PNG, shows the data URI and converts it', async ({ page }) => {
	// 1x1 transparent PNG
	const png = Buffer.from(
		'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
		'base64'
	);
	await open(page, '/image');
	await page.locator('input[type="file"]').setInputFiles({ name: 'dot.png', mimeType: 'image/png', buffer: png });
	await expect(page.getByText('dot.png').first()).toBeVisible();
	await expect(page.locator('#image-apply-all')).toHaveCount(0);
	await chooseMode(page, 'Outputs');
	await expect(page.locator('textarea').first()).toHaveValue(/^data:image\/png;base64,/);
	await expect(page.getByText(/vary from browser to browser/)).toBeVisible();
	await chooseMode(page, 'Convert');
	await page.locator('#image-format').selectOption('image/jpeg');
	await expect(page.getByText(/JPEG|jpeg/).first()).toBeVisible();
});

test('video: explains the size cap and rejects a file that is not a video', async ({ page, browserName }) => {
	await open(page, '/video');
	await expect(
		page.getByText('Up to 50.0 MB and 120 seconds. Source resolution stays within 4K.')
	).toBeVisible();
	await expect(page.getByText(/two-minute video takes about two minutes/)).toBeVisible();
	await expectCodecProbe(page, 'video-input-codecs', VIDEO_INPUT_CODECS, 'video');
	await expectCodecProbe(page, 'video-output-codecs', VIDEO_OUTPUT_CODECS, 'recorder');
	if (browserName === 'webkit') {
		await expect(
			page.getByText('This browser does not generate WebM or MP4, so the video cannot be compressed here.')
		).toBeVisible();
		await expect(page.locator('#video-output-codecs [data-chosen="yes"]')).toHaveCount(0);
	} else if (browserName === 'firefox') {
		await expect(page.locator('#video-output-codecs [data-chosen="yes"]')).toHaveAttribute('data-codec', 'vp8');
	} else {
		await expect(page.locator('#video-output-codecs [data-chosen="yes"]')).toHaveAttribute('data-codec', 'vp9');
	}
	await page.locator('#video-file').setInputFiles({
		name: 'notes.txt',
		mimeType: 'text/plain',
		buffer: Buffer.from('hello')
	});
	await expect(page.getByText('This file does not look like a video. Use MP4, WebM, MOV, M4V, MKV or OGV.')).toBeVisible();
});

test('video: compresses a short clip', async ({ page, browserName }) => {
	test.skip(browserName !== 'chromium', 'the sample clip is recorded with this browser’s encoder');
	await open(page, '/video');
	const bytes = await page.evaluate(async () => {
		const canvas = document.createElement('canvas');
		canvas.width = 64;
		canvas.height = 64;
		const context = canvas.getContext('2d');
		if (context === null || typeof canvas.captureStream !== 'function' || typeof MediaRecorder === 'undefined') {
			return [];
		}
		context.fillStyle = '#336699';
		context.fillRect(0, 0, 64, 64);
		const stream = canvas.captureStream(10);
		const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp8')
			? 'video/webm;codecs=vp8'
			: 'video/webm';
		const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 200_000 });
		const chunks: Blob[] = [];
		recorder.addEventListener('dataavailable', (event) => {
			if (event.data.size > 0) {
				chunks.push(event.data);
			}
		});
		const stopped = new Promise<void>((resolve) => {
			recorder.addEventListener('stop', () => {
				resolve();
			});
		});
		recorder.start();
		await new Promise((resolve) => {
			setTimeout(resolve, 500);
		});
		recorder.stop();
		await stopped;
		for (const track of stream.getTracks()) {
			track.stop();
		}
		const blob = new Blob(chunks, { type: mime });
		const probe = document.createElement('video');
		const url = URL.createObjectURL(blob);
		const duration = await new Promise<number>((resolve) => {
			probe.addEventListener('loadedmetadata', () => {
				resolve(probe.duration);
			});
			probe.addEventListener('error', () => {
				resolve(Number.NaN);
			});
			probe.src = url;
		});
		URL.revokeObjectURL(url);
		if (!Number.isFinite(duration) || duration <= 0 || duration > 3) {
			return [];
		}
		return Array.from(new Uint8Array(await blob.arrayBuffer()));
	});
	expect(bytes.length).toBeGreaterThan(0);
	await page.locator('#video-file').setInputFiles({
		name: 'clip.webm',
		mimeType: 'video/webm',
		buffer: Buffer.from(bytes)
	});
	await expect(page.locator('#video-start')).toBeVisible();
	await page.locator('#video-start').click();
	await expect(page.locator('#video-download')).toBeVisible({ timeout: 20_000 });
	await expect(page.locator('#video-download')).toHaveText('Download WebM');
	await expect(page.locator('#video-result-format')).toHaveText(/^WebM/);
	await expect(page.getByText('clip.webm')).toBeVisible();
});

function toneWav(): Buffer {
	const rate = 8000;
	const frames = 800;
	const dataSize = frames * 2;
	const buffer = Buffer.alloc(44 + dataSize);
	buffer.write('RIFF', 0);
	buffer.writeUInt32LE(36 + dataSize, 4);
	buffer.write('WAVE', 8);
	buffer.write('fmt ', 12);
	buffer.writeUInt32LE(16, 16);
	buffer.writeUInt16LE(1, 20);
	buffer.writeUInt16LE(1, 22);
	buffer.writeUInt32LE(rate, 24);
	buffer.writeUInt32LE(rate * 2, 28);
	buffer.writeUInt16LE(2, 32);
	buffer.writeUInt16LE(16, 34);
	buffer.write('data', 36);
	buffer.writeUInt32LE(dataSize, 40);
	for (let index = 0; index < frames; index += 1) {
		const sample = Math.round(Math.sin((2 * Math.PI * 440 * index) / rate) * 12000);
		buffer.writeInt16LE(sample, 44 + index * 2);
	}
	return buffer;
}

test('audio: explains the WAV output and rejects a file that is not audio', async ({ page }) => {
	await open(page, '/audio');
	await expectCodecProbe(page, 'audio-input-codecs', AUDIO_INPUT_CODECS, 'audio');
	await expect(page.locator(`#audio-output-codecs [data-codec="${AUDIO_OUTPUT.id}"]`)).toHaveAttribute(
		'data-accepted',
		'yes'
	);
	await expect(page.locator(`#audio-output-codecs [data-codec="${AUDIO_OUTPUT.id}"]`)).toHaveAttribute(
		'data-chosen',
		'yes'
	);
	await expect(page.getByText('The highlighted chip is the format this browser writes.')).toBeVisible();
	await expect(
		page.getByText('Up to 25.0 MB and 600 seconds. Decoded audio stays within 96.0 MB.')
	).toBeVisible();
	await page.locator('#audio-file').setInputFiles({
		name: 'notes.txt',
		mimeType: 'text/plain',
		buffer: Buffer.from('hello')
	});
	await expect(
		page.getByText('This file does not look like audio. Use MP3, WAV, OGG, M4A, AAC, FLAC, Opus or WEBA.')
	).toBeVisible();
});

test('audio: trims and exports a wav', async ({ page }) => {
	await open(page, '/audio');
	await page.locator('#audio-file').setInputFiles({
		name: 'clip.wav',
		mimeType: 'audio/wav',
		buffer: toneWav()
	});
	await expect(page.locator('#audio-apply')).toBeEnabled();
	await expect(page.locator('#audio-duration')).toHaveText('0.10 s');
	await page.locator('#audio-end').fill('0.05');
	await page.locator('#audio-apply').click();
	await expect(page.locator('#audio-result-duration')).toHaveText('0.05 s');
	await expect(page.locator('#audio-download')).toHaveText('Download WAV');
	await expect(page.locator('#audio-result-format')).toHaveText('WAV');
});

test('cutout: removes a flat background and the object that was clicked', async ({ page }) => {
	await open(page, '/cutout');
	await expect(page.getByText('Drop an image or choose a file. You can also paste. The cutout happens in this browser.')).toBeVisible();
	const bytes = await page.evaluate(async () => {
		const canvas = document.createElement('canvas');
		canvas.width = 32;
		canvas.height = 32;
		const context = canvas.getContext('2d');
		if (context === null) {
			return [];
		}
		context.fillStyle = '#ffffff';
		context.fillRect(0, 0, 32, 32);
		context.fillStyle = '#cc2222';
		context.fillRect(10, 10, 12, 12);
		const blob = await new Promise<Blob | null>((resolve) => {
			canvas.toBlob(resolve, 'image/png');
		});
		if (blob === null) {
			return [];
		}
		return Array.from(new Uint8Array(await blob.arrayBuffer()));
	});
	expect(bytes.length).toBeGreaterThan(0);
	await page.locator('#cutout-file').setInputFiles({
		name: 'card.png',
		mimeType: 'image/png',
		buffer: Buffer.from(bytes)
	});
	await expect(page.locator('#cutout-apply')).toBeEnabled();
	await page.locator('#cutout-apply').click();
	await expect(page.locator('#cutout-removed')).toContainText('% transparent');
	await expect(page.locator('#cutout-removed')).not.toHaveText('0% transparent');
	const corner = await page.locator('#cutout-stage').evaluate((canvas) => {
		if (!(canvas instanceof HTMLCanvasElement)) {
			return -1;
		}
		const context = canvas.getContext('2d');
		if (context === null) {
			return -1;
		}
		return context.getImageData(0, 0, 1, 1).data[3] ?? -1;
	});
	expect(corner).toBe(0);
	await page.getByRole('radio', { name: 'Object' }).check();
	const box = await page.locator('#cutout-stage').boundingBox();
	expect(box).not.toBeNull();
	if (box === null) {
		return;
	}
	await page.locator('#cutout-stage').click({ position: { x: box.width / 2, y: box.height / 2 } });
	const center = await page.locator('#cutout-stage').evaluate((canvas) => {
		if (!(canvas instanceof HTMLCanvasElement)) {
			return -1;
		}
		const context = canvas.getContext('2d');
		if (context === null) {
			return -1;
		}
		return context.getImageData(16, 16, 1, 1).data[3] ?? -1;
	});
	expect(center).toBe(0);
	await expect(page.locator('#cutout-download')).toBeEnabled();
	await page.getByRole('radio', { name: 'Erase' }).check();
	const result = page.locator('#cutout-result');
	await expect(result).toHaveClass(/focused/);
	await expect(result.locator('#cutout-feather')).toBeVisible();
	await expect(result.locator('#cutout-brush')).toBeVisible();
	const beforeZoom = await page.locator('#cutout-stage').evaluate((canvas) => canvas.getBoundingClientRect().width);
	await page.locator('#cutout-zoom-in').click();
	await expect
		.poll(async () => page.locator('#cutout-stage').evaluate((canvas) => canvas.getBoundingClientRect().width))
		.toBeGreaterThan(beforeZoom + 4);
	await page.locator('#cutout-focus').click();
	await expect(result).not.toHaveClass(/focused/);
	await expect(result.locator('#cutout-brush')).toHaveCount(0);
});

test('cutout: rejects a file that is not an image', async ({ page }) => {
	await open(page, '/cutout');
	await page.locator('#cutout-file').setInputFiles({
		name: 'notes.txt',
		mimeType: 'text/plain',
		buffer: Buffer.from('hello')
	});
	await expect(
		page.getByText('This file does not look like an image. Use PNG, JPEG, WebP, GIF, BMP, AVIF or SVG.')
	).toBeVisible();
});

test('denoise: rejects a file that is neither audio nor video', async ({ page }) => {
	await open(page, '/denoise');
	await expect(page.locator('#denoise-audio-output [data-codec="wav-pcm"]')).toHaveAttribute('data-chosen', 'yes');
	await expect(
		page.getByText('Drop an audio or video file. Noise reduction happens in this browser.')
	).toBeVisible();
	await page.locator('#denoise-file').setInputFiles({
		name: 'notes.txt',
		mimeType: 'text/plain',
		buffer: Buffer.from('hello')
	});
	await expect(
		page.getByText('This file does not look like audio or video. Use MP3, WAV, OGG, M4A, FLAC, MP4, WebM or MOV.')
	).toBeVisible();
});

test('denoise: reduces noise in a wav and exports wav', async ({ page }) => {
	await open(page, '/denoise');
	await page.locator('#denoise-file').setInputFiles({
		name: 'clip.wav',
		mimeType: 'audio/wav',
		buffer: toneWav()
	});
	await expect(page.locator('#denoise-start')).toBeEnabled();
	await expect(page.locator('#denoise-duration')).toHaveText('0.10 s');
	await page.locator('#denoise-start').click();
	await expect(page.locator('#denoise-download')).toBeVisible();
	await expect(page.locator('#denoise-download')).toHaveText('Download WAV');
	await expect(page.locator('#denoise-result-format')).toHaveText('WAV');
});

test('denoise: cleans the picture of a short silent clip', async ({ page, browserName }) => {
	test.skip(browserName !== 'chromium', 'the sample clip is recorded with this browser’s encoder');
	await open(page, '/denoise');
	const bytes = await page.evaluate(async () => {
		const canvas = document.createElement('canvas');
		canvas.width = 64;
		canvas.height = 64;
		const context = canvas.getContext('2d');
		if (context === null || typeof canvas.captureStream !== 'function' || typeof MediaRecorder === 'undefined') {
			return [];
		}
		context.fillStyle = '#336699';
		context.fillRect(0, 0, 64, 64);
		const stream = canvas.captureStream(10);
		const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp8')
			? 'video/webm;codecs=vp8'
			: 'video/webm';
		const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 200_000 });
		const chunks: Blob[] = [];
		recorder.addEventListener('dataavailable', (event) => {
			if (event.data.size > 0) {
				chunks.push(event.data);
			}
		});
		const stopped = new Promise<void>((resolve) => {
			recorder.addEventListener('stop', () => {
				resolve();
			});
		});
		recorder.start();
		await new Promise((resolve) => {
			setTimeout(resolve, 400);
		});
		recorder.stop();
		await stopped;
		for (const track of stream.getTracks()) {
			track.stop();
		}
		const blob = new Blob(chunks, { type: mime });
		return Array.from(new Uint8Array(await blob.arrayBuffer()));
	});
	expect(bytes.length).toBeGreaterThan(0);
	await page.locator('#denoise-file').setInputFiles({
		name: 'clip.webm',
		mimeType: 'video/webm',
		buffer: Buffer.from(bytes)
	});
	await expect(page.locator('#denoise-start')).toBeEnabled();
	await page.locator('#denoise-start').click();
	await expect(page.locator('#denoise-download')).toBeVisible({ timeout: 20_000 });
	await expect(page.locator('#denoise-download')).toHaveText(/Download (WebM|MP4)/);
});

test('video: rejects a video file the browser cannot open', async ({ page }) => {
	await open(page, '/video');
	await page.locator('#video-file').setInputFiles({
		name: 'clip.mp4',
		mimeType: 'video/mp4',
		buffer: Buffer.from('not a real video')
	});
	await expect(page.getByText('This file could not be opened as a video.')).toBeVisible();
});

test.describe('converters and generators', () => {
	test('url encode', async ({ page }) => {
		await open(page, '/url');
		await page.locator('#url-input').fill('a b&c=é');
		await expect(page.locator('#url-output')).toHaveValue('a%20b%26c%3D%C3%A9');
	});

	test('number bases stay in sync', async ({ page }) => {
		await open(page, '/bases');
		await page.locator('#base-10').fill('255');
		await expect(page.locator('#base-16')).toHaveValue('ff');
		await expect(page.locator('#base-2')).toHaveValue('11111111');
		await expect(page.locator('#base-8')).toHaveValue('377');
	});

	test('text case', async ({ page }) => {
		await open(page, '/textcase');
		await page.locator('#case-input').fill('user profile id');
		await expect(page.getByText('userProfileId', { exact: true })).toBeVisible();
		await expect(page.getByText('USER_PROFILE_ID', { exact: true })).toBeVisible();
	});

	test('colors', async ({ page }) => {
		await open(page, '/color');
		await page.locator('#color-input').fill('#ff0000');
		await expect(page.getByText('rgb(255, 0, 0)', { exact: true })).toBeVisible();
		await expect(page.getByText('hsl(0, 100%, 50%)', { exact: true })).toBeVisible();
	});

	test('timestamp', async ({ page }) => {
		await open(page, '/timestamp');
		await page.locator('#ts-input').fill('1700000000');
		await expect(page.getByText('2023-11-14T22:13:20.000Z')).toBeVisible();
	});

	test('text diff', async ({ page }) => {
		await open(page, '/diff');
		await page.locator('#diff-before').fill('a\nb');
		await page.locator('#diff-after').fill('a\nc');
		await expect(page.getByText('+1 −1')).toBeVisible();
	});

	test('ids: UUID v4 and ULID shapes', async ({ page }) => {
		await open(page, '/ids');
		await expect(page.locator('#ids-output')).toHaveValue(
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/
		);
		await chooseMode(page, 'ULID');
		await expect(page.locator('#ids-output')).toHaveValue(/^[0-9A-HJKMNP-TV-Z]{26}/);
	});

	test('password length follows the slider', async ({ page }) => {
		await open(page, '/password');
		await page.locator('#password-length').fill('32');
		await expect(page.locator('output.secret')).toHaveText(/^.{32}$/);
	});

	test('cpf/cnpj: generated values validate', async ({ page }) => {
		await open(page, '/cpfcnpj');
		const generated = (await page.locator('#cpfcnpj-output').inputValue()).split('\n')[0] ?? '';
		expect(generated).toMatch(/\d{3}\.\d{3}\.\d{3}-\d{2}|\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}/);
		await chooseMode(page, 'Validate');
		await page.locator('#cpfcnpj-input').fill('529.982.247-25\n111.111.111-11');
		await expect(page.getByText('Valid', { exact: true }).first()).toBeVisible();
		await expect(page.getByText('Invalid', { exact: true }).first()).toBeVisible();
	});

	test('plates are generated and validated', async ({ page }) => {
		await open(page, '/plate');
		await expect(page.locator('#plate-output')).toHaveValue(/[A-Z]{3}-?\d[A-Z0-9]\d{2}/);
		await chooseMode(page, 'Validate');
		await page.locator('#plate-input').fill('BRA2E19');
		await expect(page.getByText(/Mercosul/).first()).toBeVisible();
	});

	test('cards: generated numbers pass the Luhn check', async ({ page }) => {
		await open(page, '/card');
		const first = (await page.locator('#card-output').inputValue()).split('\n')[0] ?? '';
		// Fields are separated by two spaces: number, expiry, CVV, name.
		const digits = (first.split('  ')[0] ?? '').replace(/\D/g, '');
		expect(digits.length).toBeGreaterThanOrEqual(13);
		let sum = 0;
		let double = false;
		for (let index = digits.length - 1; index >= 0; index -= 1) {
			let value = Number(digits[index]);
			if (double) {
				value *= 2;
				if (value > 9) {
					value -= 9;
				}
			}
			sum += value;
			double = !double;
		}
		expect(sum % 10).toBe(0);
	});

	test('data formats: JSON to YAML', async ({ page }) => {
		await open(page, '/dataformat');
		await page.locator('#dataformat-from').selectOption('json');
		await page.locator('#dataformat-to').selectOption('yaml');
		await page.locator('#dataformat-input').fill('{"name":"ana","tags":["a","b"]}');
		await expect(page.locator('#dataformat-output')).toHaveValue(/name: ana\ntags:\n {2}- a\n {2}- b/);
	});

	test('escape: HTML entities', async ({ page }) => {
		await open(page, '/escape');
		await page.locator('#escape-input').fill('<a href="x">&</a>');
		await expect(page.locator('#escape-output')).toHaveValue('&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;');
	});

	test('unicode inspector lists code points', async ({ page }) => {
		await open(page, '/unicode');
		await page.locator('#unicode-input').fill('aé👋');
		await expect(page.getByText('U+1F44B')).toBeVisible();
		await expect(page.getByText('U+00E9')).toBeVisible();
	});

	test('lines: sort and dedupe', async ({ page }) => {
		await open(page, '/lines');
		await page.locator('#lines-input').fill('b\na\nb\nc');
		await page.locator('#lines-action').selectOption({ index: 0 });
		await expect(page.locator('#lines-output')).not.toHaveValue('');
	});

	test('cidr: /24 network', async ({ page }) => {
		await open(page, '/cidr');
		await page.locator('#cidr-input').fill('10.1.2.0/24');
		await expect(page.getByText('10.1.2.255')).toBeVisible();
		await expect(page.getByText('255.255.255.0').first()).toBeVisible();
	});

	test('chmod: octal drives symbolic', async ({ page }) => {
		await open(page, '/chmod');
		await page.locator('#chmod-octal').fill('640');
		await expect(page.locator('#chmod-symbolic')).toHaveValue('rw-r-----');
	});

	test('http status: search jumps to 404', async ({ page }) => {
		await open(page, '/httpstatus');
		await page.locator('#httpstatus-search').fill('404');
		await expect(page.getByText('Not Found').first()).toBeVisible();
	});

	test('redact: hides an email and a password in JSON', async ({ page }) => {
		await open(page, '/redact');
		await page.locator('#redact-input').fill('{"email":"ada@example.com","password":"hunter2","ok":true}');
		const output = page.locator('#redact-output');
		await expect(output).toHaveValue(/user-1@example\.com/);
		await expect(output).toHaveValue(/redacted-secret-1/);
		await expect(output).toHaveValue(/"ok": true/);
		await expect(output).not.toHaveValue(/hunter2/);
		await expect(output).not.toHaveValue(/ada@example\.com/);
		await page.locator('#redact-secrets').uncheck();
		await expect(output).toHaveValue(/hunter2/);
		await expect(output).not.toHaveValue(/ada@example\.com/);
	});

	test('redact: a log stays text and invalid JSON is an error', async ({ page }) => {
		await open(page, '/redact');
		await page.locator('#redact-format').selectOption('text');
		await page.locator('#redact-input').fill('login ada@example.com password=hunter2');
		const output = page.locator('#redact-output');
		await expect(output).toHaveValue(/user-1@example\.com/);
		await expect(output).toHaveValue(/password=redacted-secret-1/);
		await expect(output).not.toHaveValue(/hunter2/);
		await page.locator('#redact-format').selectOption('json');
		await page.locator('#redact-input').fill('{"password":');
		await expect(page.getByRole('alert')).toContainText('Could not read the input');
		await expect(output).toHaveValue('');
	});
});
