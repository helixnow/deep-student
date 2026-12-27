import { expect, test } from '@playwright/test';

test.use({ hasTouch: true, reducedMotion: 'reduce' });

for (const width of [360, 240]) {
  test(`keeps every priority target independently tappable at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 390 });
    await page.goto('/tests/visual/fixtures/todoRow.html');
    const trigger = page.getByTestId('todo-row-more-reading');
    await trigger.press('Enter');
    const menu = page.getByRole('menu');
    const options = menu.getByRole('menuitemradio');
    await expect(options).toHaveCount(5);
    const selected = menu.getByRole('menuitemradio', { checked: true });
    await expect(selected).toBeFocused();
    await expect(menu).toBeInViewport({ ratio: 1 });

    // A button can measure 44px while the next column intercepts its edge.
    await expect.poll(() => options.evaluateAll(buttons => buttons.map(button => {
      const rect = button.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.right - 3, rect.top + rect.height / 2);
      return rect.width >= 44 && rect.height >= 44 && button.contains(hit);
    }))).toEqual([true, true, true, true, true]);

    await page.keyboard.press('ArrowDown');
    await expect(options.nth(3)).toBeFocused();
    const plainBorder = await options.first().evaluate(el => getComputedStyle(el).borderColor);
    await expect(selected).not.toHaveCSS('border-color', plainBorder);
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
  });
}
