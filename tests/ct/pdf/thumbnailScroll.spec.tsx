import React from 'react';
import { expect, test } from '@playwright/experimental-ct-react';
import { PDFDocument } from 'pdf-lib';
import { EnhancedPdfViewer } from '@/features/pdf/components/EnhancedPdfViewer';

test.use({ contextOptions: { reducedMotion: 'reduce' } });

const viewports = [[360, 800], [430, 932], [844, 390], [768, 1024], [1440, 900]] as const;

for (const [width, height] of viewports) {
  test(`PDF thumbnails preserve the full scroll range at ${width}×${height}`, async ({ mount, page }) => {
    await page.setViewportSize({ width, height });
    const document = await PDFDocument.create();
    for (let i = 0; i < 320; i++) document.addPage([612, 792]);
    const url = 'data:application/pdf;base64,' + Buffer.from(await document.save()).toString('base64');
    // The component build omits the app's static worker copy.
    await page.route('**/pdf.worker.wrapper.mjs', route => route.fulfill({
      path: 'node_modules/pdfjs-dist/build/pdf.worker.min.mjs',
      contentType: 'text/javascript',
    }));
    await page.addStyleTag({ path: 'node_modules/overlayscrollbars/styles/overlayscrollbars.css' });
    await mount(<EnhancedPdfViewer url={url} style={{ height: '100dvh' }} />);
    expect(await page.evaluate(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(true);
    await expect(page.locator('#pdf-page-1 [data-render-state="ready"]')).toBeVisible();
    const toggle = page.getByRole('button', { name: 'pdf:toolbar.document_panel' });
    await toggle.click();
    const viewport = page.locator('.ds-thumbnails-content-viewport');
    await expect(viewport.locator('canvas').first()).toBeVisible();
    const last = viewport.locator('.ds-thumbnail-item').filter({ hasText: /^320$/ });
    await expect(last).toHaveCount(0);
    const spacer = viewport.locator('.ds-thumbnails-virtualizer');
    const heightDelta = await spacer.evaluate(el =>
      Math.abs(el.getBoundingClientRect().height - Number.parseFloat((el as HTMLElement).style.height))
    );
    expect(heightDelta).toBeLessThanOrEqual(1);

    // Measuring newly visible rows can change the estimated end of the list.
    await expect(async () => {
      await viewport.evaluate(el => { el.scrollTop = el.scrollHeight; });
      const canvas = last.locator('canvas');
      // In short landscape panels the canvas can be taller than the viewport.
      // Its bottom caption must be reachable without relying on click auto-scrolling.
      await expect(last.locator('.ds-thumbnail-number')).toBeInViewport({ ratio: 0.95, timeout: 300 });
      await expect(canvas).toBeInViewport({ timeout: 300 });
      await canvas.click({ timeout: 500 });
    }).toPass({ timeout: 5000, intervals: [100] });
    await expect(page.locator('#pdf-page-320 [data-render-state="ready"]')).toBeInViewport();

    // The mobile panel closes on selection, while a desktop sidebar stays open.
    if (await toggle.getAttribute('aria-expanded') === 'false') {
      await toggle.click();
      // Reopening schedules an automatic scroll to the selected page on the next frame.
      await expect(last).toHaveClass(/\bactive\b/);
      await expect(last).toBeInViewport();
    }
    const first = viewport.locator('.ds-thumbnail-item').filter({ hasText: /^1$/ });
    await expect(async () => {
      await viewport.evaluate(el => { el.scrollTop = 0; });
      const canvas = first.locator('canvas');
      await expect(canvas).toBeInViewport({ timeout: 300 });
      await canvas.click({ timeout: 500 });
    }).toPass({ timeout: 5000, intervals: [100] });
    await expect(page.locator('#pdf-page-1 [data-render-state="ready"]')).toBeInViewport();
  });
}
