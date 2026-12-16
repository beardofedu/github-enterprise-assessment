import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = new URL('../docs/', import.meta.url);
const axeScript = readFileSync(new URL('../node_modules/axe-core/axe.min.js', import.meta.url), 'utf8');
const browser = await chromium.launch();
try {
  for (const name of ['index.html', 'remediation-scripts.html', 'changelog.html']) {
    for (const [width, colorScheme] of [[1440, 'light'], [1440, 'dark'], [320, 'light'], [320, 'dark']]) {
      const scenario = `${name} at ${width}px (${colorScheme})`;
      const page = await browser.newPage({ viewport: { width, height: 1050 }, colorScheme });
      await page.goto(new URL(name, root).href);
      await page.addScriptTag({ content: axeScript });
      const violations = await page.evaluate(async () => (await window.axe.run({
        runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] },
      })).violations);
      assert.deepEqual(violations.map(({ id, nodes }) => ({ id, targets: nodes.map((node) => node.target) })), [], `${scenario}: accessibility`);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${scenario}: horizontal overflow`);
      const current = page.getByRole('navigation', { name: 'Documentation', exact: true }).locator('[aria-current="page"]');
      assert.equal(await current.count(), 1, `${scenario}: one current page`);
      assert.equal(await current.evaluate((link) => link.href), page.url(), `${scenario}: current page matches URL`);
      await page.keyboard.press('Tab');
      assert.equal(await page.locator('.skip-link').evaluate((link) => link === document.activeElement), true, `${scenario}: skip link is first`);
      await page.keyboard.press('Enter');
      assert.equal(await page.getByRole('main').evaluate((main) => main === document.activeElement), true, `${scenario}: skip link focuses main`);
      await page.keyboard.press('Tab');
      const firstSection = page.getByRole('navigation', { name: 'On this page' }).getByRole('link').first();
      assert.equal(await firstSection.evaluate((link) => link === document.activeElement), true, `${scenario}: Tab resumes inside main`);
      const fragment = await firstSection.getAttribute('href');
      await page.keyboard.press('Enter');
      assert.equal(new URL(page.url()).hash, fragment, `${scenario}: keyboard outline navigation`);

      const references = await page.locator('a[href], img[src], link[rel="stylesheet"]').evaluateAll((nodes) =>
        nodes.map((node) => node.href || node.src));
      for (const reference of references) {
        const url = new URL(reference);
        if (url.protocol !== 'file:') continue;
        assert.ok(url.href.startsWith(root.href), `Link leaves documentation directory: ${reference}`);
        assert.ok(statSync(fileURLToPath(url)).isFile(), `Missing file: ${reference}`);
        if (url.hash && url.pathname.endsWith('.html')) {
          const target = readFileSync(url, 'utf8');
          assert.ok(target.includes(`id="${decodeURIComponent(url.hash.slice(1))}"`), `Missing anchor: ${reference}`);
        }
      }
      for (const image of await page.locator('img').all()) {
        await image.scrollIntoViewIfNeeded();
        await image.evaluate((img) => img.decode());
        assert.equal(await image.evaluate((img) => img.naturalWidth), 1440);
      }
      await page.close();
      console.log(`${scenario}: links, images, accessibility, keyboard, and reflow passed`);
    }
  }
} finally {
  await browser.close();
}
