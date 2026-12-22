import AxeBuilder from '@axe-core/playwright';
import { open } from './support';
import { expect, test } from '@playwright/test';
import { TOOLS } from '../src/lib/tools/registry';

const PAGES = ['/', ...TOOLS.map((tool) => `/${tool.id}`)];

test.skip(({ browserName }) => browserName !== 'chromium', 'axe runs on Chromium (desktop and phone)');

for (const path of PAGES) {
	test(`no serious accessibility violations: ${path}`, async ({ page }) => {
		await open(page, path, { waitUntil: 'networkidle' });
		await expect(page.locator('h1')).toBeVisible();

		for (const scheme of ['light', 'dark'] as const) {
			await page.emulateMedia({ colorScheme: scheme });
			const results = await new AxeBuilder({ page })
				.withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
				.analyze();
			const serious = results.violations.filter(
				(violation) => violation.impact === 'serious' || violation.impact === 'critical'
			);
			const summary = serious.map(
				(violation) =>
					`${violation.id} (${violation.impact}): ${violation.nodes
						.slice(0, 3)
						.map((node) => node.target.join(' '))
						.join(' | ')}`
			);
			expect(summary, `${path} [${scheme}]`).toEqual([]);
		}
	});
}

test('no serious accessibility violations or overflow while reading a code', async ({ page }) => {
	await open(page, '/qr');
	await page.getByRole('radio', { name: 'Read', exact: true }).check({ force: true });
	await expect(page.getByRole('button', { name: 'Use camera' })).toBeVisible();
	const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
	expect(results.violations.map((violation) => violation.id)).toEqual([]);
	const overflow = await page.evaluate(
		() => document.documentElement.scrollWidth - document.documentElement.clientWidth
	);
	expect(overflow).toBeLessThanOrEqual(0);
});
