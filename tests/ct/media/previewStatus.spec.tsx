import React from 'react';
import { expect, test } from '@playwright/experimental-ct-react';
import { PreviewStatus } from '@/features/learning-hub/apps/views/PreviewStatus';

test.use({ viewport: { width: 1440, height: 900 }, hasTouch: true });

test('holding Space keeps the preview retry target at its full touch size', async ({ mount, page }) => {
  let retries = 0;
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await mount(
    <PreviewStatus
      tone="error"
      title="Preview unavailable"
      actions={[{ id: 'retry', label: 'Retry', onClick: () => { retries++; } }]}
    />,
  );
  const retry = page.getByRole('button', { name: 'Retry' });
  await page.keyboard.press('Tab');
  await expect(retry).toBeFocused();
  const restHeight = await retry.evaluate((el: HTMLButtonElement) => el.offsetHeight);
  expect(restHeight).toBeGreaterThanOrEqual(44);
  await page.keyboard.down('Space');
  const pressed = await retry.evaluate(async el => {
    await Promise.all(el.getAnimations().map(animation => animation.finished));
    return el.getBoundingClientRect().height;
  });
  await page.keyboard.up('Space');
  await expect.poll(() => retries).toBe(1);
  expect(pressed).toBeCloseTo(restHeight, 2);
});
