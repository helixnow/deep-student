import React from 'react';
import { expect, test } from '@playwright/experimental-ct-react';
import { WeakConceptsStrip } from '@/components/dashboard/WeakConceptsStrip';

test.use({ hasTouch: true, viewport: { width: 360, height: 800 } });

test('wrapped concept buttons keep their own touch targets up to the edges', async ({ mount, page }) => {
  const concepts = ['位置向量', '正弦定理', '等比数列', '三角恒等变换', '反函数'].map(conceptKey => ({
    conceptKey, score: 0.3, total: 10, wrongCount: 7,
  }));
  const strip = await mount(<WeakConceptsStrip concepts={concepts} />);
  const buttons = strip.getByRole('button');
  await expect(buttons).toHaveCount(concepts.length);
  const bounds = await buttons.evaluateAll(items => items.map(item => {
    let taps = 0;
    item.addEventListener('click', () => item.setAttribute('data-taps', String(++taps)));
    const { x, y, width, height } = item.getBoundingClientRect();
    return { x, y, width, height };
  }));
  expect(bounds[bounds.length - 1].y).toBeGreaterThan(bounds[0].y);

  for (const [index, { x, y, width, height }] of bounds.entries()) {
    for (const [left, top] of [[x + width - 1, y + height / 2], [x + width / 2, y + height - 1]]) {
      await page.touchscreen.tap(Math.round(left), Math.round(top));
    }
    await expect(buttons.nth(index)).toHaveAttribute('data-taps', '2');
    expect(height).toBeGreaterThanOrEqual(44);
    expect(width).toBeGreaterThanOrEqual(44);
  }
});

for (const theme of ['light', 'dark']) {
  test(`low and medium mastery scores are readable in the ${theme} theme`, async ({ mount, page }) => {
    await page.evaluate(dark => document.documentElement.classList.toggle('dark', dark), theme === 'dark');
    const strip = await mount(<WeakConceptsStrip concepts={[
      { conceptKey: '函数', score: 0.3, total: 10, wrongCount: 7 },
      { conceptKey: '数列', score: 0.5, total: 10, wrongCount: 5 },
    ]} />);
    const ratios = await strip.getByText(/^\d+%$/).evaluateAll(scores => {
      // Resolve both rgb() and color-mix() results to sRGB before measuring contrast.
      const context = document.createElement('canvas').getContext('2d')!;
      function luminance(color: string) {
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
        const [r, g, b] = Array.from(context.getImageData(0, 0, 1, 1).data, byte => {
          const channel = byte / 255;
          return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      }
      return scores.map(score => {
        const text = luminance(getComputedStyle(score).color);
        const card = luminance(getComputedStyle(score.closest('button')!).backgroundColor);
        return (Math.max(text, card) + 0.05) / (Math.min(text, card) + 0.05);
      });
    });
    expect(ratios).toHaveLength(2);
    for (const ratio of ratios) expect(ratio).toBeGreaterThanOrEqual(4.5);
  });
}
