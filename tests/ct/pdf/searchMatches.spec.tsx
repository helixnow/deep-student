import React from 'react';
import { expect, test } from '@playwright/experimental-ct-react';
import type { Page } from 'playwright';
import { PDFDocument } from 'pdf-lib';
import { EnhancedPdfViewer } from '@/features/pdf/components/EnhancedPdfViewer';

test.use({ viewport: { width: 360, height: 800 }, hasTouch: true });

test.beforeEach(async ({ page, mount }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.evaluate(() => document.documentElement.classList.add('is-android'));
  await page.route('**/pdf.worker.wrapper.mjs', route => route.fulfill({
    path: 'node_modules/pdfjs-dist/build/pdf.worker.min.mjs',
    contentType: 'text/javascript',
  }));
  await page.addStyleTag({ path: 'node_modules/overlayscrollbars/styles/overlayscrollbars.css' });
  const pdf = await PDFDocument.create();
  for (let i = 1; i <= 12; i++) {
    const sheet = pdf.addPage([612, 792]);
    sheet.drawText(`Lesson ${i}`, { x: 80, y: 746, size: 22 });
    for (const y of i === 1 ? [746, 640, 350, 45] : [746]) {
      sheet.drawText('Topic', { x: 250, y, size: 22 });
    }
  }
  const url = await pdf.saveAsBase64({ dataUri: true });
  await mount(<EnhancedPdfViewer url={url} style={{ height: '100dvh' }} />);
  await expect(page.locator('#pdf-page-1 [data-render-state="ready"]')).toBeInViewport();
  await page.getByRole('button', { name: 'pdf:toolbar.search', exact: true }).tap();
});

async function search(page: Page, query = 'Lesson', count = 12) {
  const input = page.getByRole('searchbox');
  await input.fill(query);
  await input.press('Enter');
  await expect(page.locator('.ds-search-info')).toHaveText(`1/${count}`);
  await expect(page.locator('mark.ds-search-mark--current')).toBeInViewport();
}

test('the first and last PDF results keep their full touch targets', async ({ page }) => {
  await search(page);
  await page.locator('.ds-search-matches-toggle').tap();
  const hits = page.locator('.ds-search-hit');
  const first = (await hits.first().boundingBox())!;
  const second = (await hits.nth(1).boundingBox())!;
  expect(first.height).toBeGreaterThanOrEqual(48);
  expect(first.y + first.height).toBeLessThanOrEqual(second.y);
  await page.touchscreen.tap(first.x + first.width / 2, first.y + first.height - 1);
  await expect(hits).toHaveCount(0);
  await expect(page.locator('.ds-search-info')).toHaveText('1/12');

  await page.locator('.ds-search-matches-toggle').tap();
  const list = page.locator('.ds-search-hits');
  await expect.poll(() => list.evaluate(el => el.scrollHeight)).toBe(12 * first.height);
  await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(hits.last()).toBeInViewport({ ratio: 1 });
  const last = (await hits.last().boundingBox())!;
  expect(last.height).toBe(first.height);
  await page.touchscreen.tap(last.x + last.width / 2, last.y + last.height - 1);
  await expect(page.locator('.ds-search-info')).toHaveText('12/12');
  await expect(page.locator('mark.ds-search-mark--current')).toHaveAttribute('data-match-page', '12');
});

test('holding Space preserves the full touch area of a search result', async ({ page }) => {
  await search(page);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.locator('.ds-search-matches-toggle').tap();
  const first = page.locator('.ds-search-hit').first();
  await first.focus();
  const restHeight = await first.evaluate((el: HTMLButtonElement) => el.offsetHeight);
  await page.keyboard.down('Space');
  const pressed = await first.evaluate(async el => {
    await Promise.all(el.getAnimations().map(animation => animation.finished));
    return el.getBoundingClientRect().height;
  });
  await page.keyboard.up('Space');
  await expect(first).toHaveCount(0);
  expect(pressed).toBeCloseTo(restHeight, 2);
});

test('the floating search bar leaves the first line visible on return', async ({ page }) => {
  await search(page);
  const mark = page.locator('mark.ds-search-mark--current');
  const bar = page.locator('.ds-pdf__search-bar');
  const expectFirstLine = async () => {
    await expect(mark).toHaveAttribute('data-match-page', '1');
    await expect(mark).toBeInViewport({ ratio: 1 });
    await expect.poll(async () => {
      const a = (await mark.boundingBox())!;
      const b = (await bar.boundingBox())!;
      return a.y >= b.y + b.height || a.y + a.height <= b.y;
    }).toBe(true);
  };
  await expectFirstLine();
  const sheet = page.locator('#pdf-page-1 [data-render-state="ready"]');
  await page.setViewportSize({ width: 844, height: 390 });
  await expect.poll(async () => (await sheet.boundingBox())!.width).toBeGreaterThan(600);
  await page.setViewportSize({ width: 360, height: 800 });
  await expect.poll(async () => (await sheet.boundingBox())!.width).toBeLessThanOrEqual(360);
  await expectFirstLine();
  await page.getByRole('button', { name: 'pdf:toolbar.next_match' }).tap();
  await expect(mark).toHaveAttribute('data-match-page', '2');
  await page.getByRole('button', { name: 'pdf:toolbar.prev_match' }).tap();
  await expectFirstLine();
});

test('a second tap on the results toggle closes the list without choosing a row', async ({ page }) => {
  await search(page);
  const toggle = page.locator('.ds-search-matches-toggle');
  const rect = (await toggle.boundingBox())!;
  const tap = () => page.touchscreen.tap(rect.x + rect.width / 2, rect.y + rect.height / 2);
  await tap();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await tap();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('.ds-search-info')).toHaveText('1/12');
});

test('history leaves repeated taps and keyboard navigation on the same search controls', async ({ page }) => {
  await search(page, 'Topic', 15);
  const input = page.getByRole('searchbox');
  const count = page.locator('.ds-search-info');
  const history = page.locator('.ds-search-history-step');
  const next = page.getByRole('button', { name: 'pdf:toolbar.next_match' });
  await expect(history).toHaveCount(0);
  const rect = (await next.boundingBox())!;
  const tap = () => page.touchscreen.tap(rect.x + rect.width / 2, rect.y + rect.height / 2);
  await tap();
  await expect(count).toHaveText('2/15');
  await expect(history.first()).toBeEnabled();
  await tap();
  await expect(count).toHaveText('3/15');
  await input.press('Shift+Enter');
  await expect(count).toHaveText('2/15');
  await expect(input).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Space');
  await expect(page.locator('.ds-search-hits')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(input).toBeFocused();
  await history.first().press('Enter');
  await expect(count).toHaveText('3/15');
  await expect(history.last()).toBeEnabled();
  await history.last().press('Enter');
  await expect(count).toHaveText('2/15');
  await expect(history.last()).toBeDisabled();
  await input.press('Shift+Enter');
  await expect(count).toHaveText('1/15');
  const viewport = page.locator('.ds-pdf__content-viewport');
  await viewport.hover();
  await page.mouse.wheel(0, 45);
  const scrollTop = () => viewport.evaluate((el: HTMLElement) => el.scrollTop);
  await expect.poll(scrollTop).toBe(45);
  const height = (await viewport.boundingBox())!.height;
  await history.first().press('Enter');
  await expect(count).toHaveText('2/15');
  await expect.poll(async () => {
    const hit = (await page.locator('mark.ds-search-mark--current').boundingBox())!;
    const bar = (await page.locator('.ds-pdf__search-bar').boundingBox())!;
    return hit.y - bar.y - bar.height;
  }).toBeGreaterThanOrEqual(0);
  await history.last().press('Enter');
  await expect(count).toHaveText('1/15');
  await expect.poll(async () => (await viewport.boundingBox())?.height).toBe(height);
  await expect.poll(scrollTop).toBe(45);
  expect((await next.boundingBox())!.y).toBe(rect.y);
});

test('resizing with results open reserves space only for the persistent search controls', async ({ page }) => {
  await search(page);
  const toggle = page.locator('.ds-search-matches-toggle');
  const sheet = page.locator('#pdf-page-1 [data-render-state="ready"]');
  const bar = page.locator('.ds-pdf__search-bar');
  const mark = page.locator('mark.ds-search-mark--current');
  const input = page.getByRole('searchbox');
  for (const viewport of [{ width: 430, height: 932 }, { width: 360, height: 800 }]) {
    await toggle.tap();
    await expect(page.locator('.ds-search-hits')).toBeVisible();
    await page.setViewportSize(viewport);
    await expect.poll(async () => Math.abs((await sheet.boundingBox())!.width - viewport.width)).toBeLessThanOrEqual(1);
    if (viewport.width === 430) {
      await toggle.tap();
    } else {
      await page.keyboard.press('Escape');
      await expect(input).toBeFocused();
    }
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(mark).toBeInViewport({ ratio: 1 });
    await expect.poll(async () => {
      const hit = (await mark.boundingBox())!;
      const controls = (await bar.boundingBox())!;
      const gap = hit.y - controls.y - controls.height;
      return Math.abs(gap - 8);
    }).toBeLessThanOrEqual(8);
    if (viewport.width === 430) {
      await input.press('Enter');
      await input.press('Shift+Enter');
      await expect(page.locator('.ds-search-history')).toBeVisible();
      await expect(mark).toHaveAttribute('data-match-page', '1');
    }
  }
});

test('toolbar zoom keeps a visible match below history and respects a later manual scroll', async ({ page }) => {
  await search(page, 'Topic', 15);
  const mark = page.locator('mark.ds-search-mark--current');
  const bar = page.locator('.ds-pdf__search-bar');
  const viewport = page.locator('.ds-pdf__content-viewport');
  const zoom = async (key: string, pageNumber: number, width: number) => {
    const sheet = page.locator(`#pdf-page-${pageNumber} [data-render-state="ready"]`);
    await page.keyboard.press(key);
    await expect.poll(async () => Math.abs(((await sheet.boundingBox())?.width ?? 0) - width)).toBeLessThanOrEqual(1);
  };
  await page.keyboard.press('Enter');
  await expect(page.locator('.ds-search-info')).toHaveText('2/15');
  await expect(page.locator('.ds-search-history')).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(page.locator('.ds-search-matches-toggle')).toBeFocused();
  for (const [key, width] of [['Control+-', 270], ['Control+=', 360]] as const) {
    await zoom(key, 1, width);
    await expect(mark).toBeInViewport({ ratio: 0.999 });
    await expect.poll(async () => {
      const hit = (await mark.boundingBox())!;
      const controls = (await bar.boundingBox())!;
      return hit.y - controls.y - controls.height;
    }).toBeGreaterThanOrEqual(0);
  }

  await viewport.hover();
  for (const [pageNumber, distance] of [[1, 95], [3, 725]]) {
    await page.mouse.wheel(0, distance);
    await expect(mark).not.toBeInViewport();
    const center = () => viewport.evaluate((el: HTMLElement, number: number) => {
      const pane = el.getBoundingClientRect();
      const row = el.querySelector(`.ds-pdf__page-wrapper[data-page-number="${number}"]`)?.getBoundingClientRect();
      return row && (pane.y + pane.height / 2 - row.y) / row.height;
    }, pageNumber);
    await expect.poll(center).toBeGreaterThan(0);
    const readingHeight = (await viewport.boundingBox())!.height;
    const origin = (await center())!;
    expect(origin).toBeLessThan(1);
    for (const [key, width] of [['Control+=', 450], ['Control+0', 360]] as const) {
      await zoom(key, pageNumber, width);
      await expect.poll(center).toBeCloseTo(origin, 2);
      await expect(mark).not.toBeInViewport();
    }
    await expect.poll(async () => (await viewport.boundingBox())?.height).toBe(readingHeight);
  }
});
