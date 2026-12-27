import { devices, expect, test } from '@playwright/test';

test.use({ viewport: { width: 360, height: 800 } });

const fixture = '/tests/visual/fixtures/compactGoalHeader.html';

test.describe('touchscreen', () => {
  test.use({ hasTouch: true });

  test('the edges of the goal button open the goal menu and leave materials accessible', async ({ page }) => {
    await page.goto(fixture);
    const goal = page.getByRole('button', { name: /Session goal:/ });
    const materials = page.getByRole('button', { name: 'Conversation materials' });
    await expect(goal).toBeVisible();

    // Check DOM targeting too, since a browser can redirect a near miss to a nearby button.
    const target = await goal.evaluate(button => {
      const rect = button.getBoundingClientRect();
      const x = rect.x + rect.width / 2;
      const y = rect.y + rect.height / 2;
      const points = [[x, y - 21], [x, y + 21], [x - 21, y], [x + 21, y]];
      return {
        size: Math.min(rect.width, rect.height),
        hits: points.map(([px, py]) => button.contains(document.elementFromPoint(px, py))),
        x, y,
      };
    });
    expect(target.size).toBeGreaterThanOrEqual(44);
    expect(target.hits).toEqual([true, true, true, true]);

    // The spinner's bounding box is widest at 45°, which can redirect a touch to materials.
    await goal.locator('svg').evaluate(icon => {
      const [spin] = icon.getAnimations();
      if (spin?.effect) {
        spin.pause();
        spin.currentTime = Number(spin.effect.getComputedTiming().duration) / 8;
      }
    });
    await page.touchscreen.tap(target.x + 21, target.y);
    await expect(materials).toHaveAttribute('aria-expanded', 'false');
    await page.getByRole('menuitem', { name: 'Pause' }).tap();
    await expect(goal).toHaveAccessibleName(/Goal paused/);
    await materials.tap({ position: { x: 2, y: 22 } });
    await expect(page.getByText('No materials in this conversation yet')).toBeVisible();
  });
});

test.describe('narrow Android header', () => {
  test.use({ hasTouch: true, userAgent: devices['Pixel 5'].userAgent });

  test('a conflict badge leaves room for the title and every session action', async ({ page }) => {
    await page.goto(fixture + '?conflicts=5');
    const more = page.getByRole('button', { name: 'More', exact: true });
    const title = page.getByRole('heading', { name: /Chapter two/ });
    await expect(title).toBeVisible();
    expect((await title.boundingBox())?.width).toBeGreaterThan(40);
    await expect(page.getByRole('button', { name: /Session goal:/ })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Conversation materials' })).toBeVisible();

    await more.press('Enter');
    await expect(page.getByRole('menuitem', { name: 'Search chat' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(more).toBeFocused();
    await more.tap();
    await page.getByRole('menuitem', { name: 'Search chat' }).tap();
    await expect(page.locator('body')).toHaveAttribute('data-action', 'search');
    await more.press('Enter');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(page.locator('body')).toHaveAttribute('data-action', 'new');

    await page.setViewportSize({ width: 667, height: 375 });
    await expect(more).toBeHidden();
    await expect(page.getByRole('button', { name: 'Search chat' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'New Session' })).toBeVisible();
  });
});

test('a fine pointer keeps the compact button and keyboard navigation', async ({ page }) => {
  await page.goto(fixture);
  const goal = page.getByRole('button', { name: /Session goal:/ });
  await expect(goal).toBeVisible();
  const box = await goal.boundingBox();
  expect(box?.width).toBeLessThan(44);
  expect(box?.height).toBeLessThan(44);
  await goal.press('Enter');
  await expect(page.getByRole('menuitem', { name: 'Pause' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(goal).toBeFocused();
});
