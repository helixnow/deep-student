import React from 'react';
import { test, expect } from '@playwright/experimental-ct-react';
import { SessionSummary } from '../../../src/features/flashcards/review/SessionSummary';

test.use({ hasTouch: true, viewport: { width: 1280, height: 900 } });

function luminance(rgb: number[]) {
  const [red, green, blue] = rgb.map(value => {
    const c = value / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

for (const theme of ['light', 'dark']) {
  test(`review actions retain their touch targets and press feedback in ${theme} mode`, async ({ mount, page }) => {
    await page.evaluate(dark => document.documentElement.classList.toggle('dark', dark), theme === 'dark');
    await page.addStyleTag({ path: 'src/features/flashcards/flashcards.css' });
    let clicks = 0;
    const activate = () => { clicks += 1; };
    const summary = await mount(
      <div className="wb-fc-root" data-flashcards-app>
        <SessionSummary
          empty={false}
          headline="Review complete"
          ratedCount={2}
          ratingCounts={{ 1: 1, 2: 0, 3: 1, 4: 0 }}
          bestStreak={1}
          elapsedMs={15000}
          remainingDue={1}
          busy={false}
          canUndo
          canResume
          againCount={1}
          canRetryAgain
          onRetryAgain={activate}
          onAskAiAgain={activate}
          onUndo={activate}
          onResume={activate}
          onBack={activate}
          onContinue={activate}
          onOpenLibrary={activate}
        />
      </div>,
    );

    const actions = summary.getByRole('button');
    await expect(actions).toHaveCount(7);
    await actions.first().evaluate(async button => {
      const entry = button.closest('.animate-chat-rise-in');
      await Promise.all(entry?.getAnimations().map(animation => animation.finished) ?? []);
    });
    for (const action of await actions.all()) {
      await action.focus();
      const before = await action.boundingBox();
      if (!before) throw new Error('Missing review action');
      await page.keyboard.down('Space');
      const pressed = await action.evaluate(async (button, { x, y, width, height }) => {
        await Promise.all(button.getAnimations().map(animation => animation.finished));
        const rect = button.getBoundingClientRect();
        const edges = [
          [x + 0.5, y + height / 2], [x + width - 0.5, y + height / 2],
          [x + width / 2, y + 0.5], [x + width / 2, y + height - 0.5],
        ];
        // Resolve theme colors, including color-mix(), to sRGB.
        const context = document.createElement('canvas').getContext('2d')!;
        const paint = (color: string) => {
          context.fillStyle = color;
          context.fillRect(0, 0, 1, 1);
        };
        const rgb = () => Array.from(context.getImageData(0, 0, 1, 1).data).slice(0, 3);
        const layers: string[] = [];
        for (let node: Element | null = button; node; node = node.parentElement) {
          layers.push(getComputedStyle(node).backgroundColor);
        }
        paint('white');
        layers.reverse().forEach(paint);
        const background = rgb();
        paint(getComputedStyle(button).color);
        return {
          foreground: rgb(),
          background,
          active: button.matches(':active'),
          size: Math.min(rect.width, rect.height),
          hit: edges.every(([left, top]) => button.contains(document.elementFromPoint(left, top))),
        };
      }, before);
      await page.keyboard.up('Space');
      expect(pressed.active).toBe(true);
      expect(pressed.size).toBeGreaterThanOrEqual(44);
      expect(pressed.hit).toBe(true);
      const fg = luminance(pressed.foreground);
      const bg = luminance(pressed.background);
      expect((Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05)).toBeGreaterThanOrEqual(4.5);
    }
    await expect.poll(() => clicks).toBe(7);

    // After a tap, touch browsers can keep the hovered state until the next tap.
    const retry = page.getByTestId('fc-summary-retry-again');
    const fill = () => retry.evaluate(async button => {
      await Promise.all(button.getAnimations().map(animation => animation.finished));
      return getComputedStyle(button).backgroundColor;
    });
    await retry.hover();
    const hovered = await fill();
    await page.mouse.down();
    expect(await fill()).not.toBe(hovered);
    await page.mouse.up();
    await expect.poll(() => clicks).toBe(8);
  });
}
