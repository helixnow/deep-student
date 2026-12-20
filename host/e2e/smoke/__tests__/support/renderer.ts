import { expect, type Page } from '@playwright/test';

export async function revealDock(page: Page): Promise<void> {
  const hotzone = page.getByTestId('wb-dock-hotzone');
  const dock = page.getByTestId('wb-dock');
  if (await dock.getAttribute('data-hidden') === 'true') await hotzone.click();
  await expect(dock).toBeVisible();
}

/** The default desktop may have already opened chat. Clicking its icon would minimise it. */
export async function focusChat(page: Page): Promise<void> {
  const input = page.locator('[data-wb-window][data-focused="true"]').getByTestId('input-bar-v2-textarea');
  if (!(await input.isVisible())) await clickDock(page, 'wb-dock-item-chat');
  await expect(input).toBeVisible();
}

/** Click a dock control; a maximised window auto-hides the dock until its hot zone is hovered. */
export async function clickDock(page: Page, testId: string): Promise<void> {
  // Repeating a timed-out click can close a launcher that has just opened.
  await revealDock(page);
  await page.getByTestId(testId).click();
}

/** Open an app from the dock's "全部应用" panel. */
export async function openDockApp(page: Page, id: string): Promise<void> {
  await clickDock(page, 'wb-dock-apps-button');
  await page.getByTestId(`wb-apps-item-${id}`).click();
}

/** Dispatch a CustomEvent on the renderer's window (the app's public navigation events). */
export async function dispatchWindowEvent(page: Page, type: string, detail: unknown): Promise<void> {
  await page.evaluate(({ type, detail }) => {
    // The host tsconfig has no DOM lib; these are the renderer's own globals.
    const g = globalThis as unknown as { dispatchEvent(event: unknown): boolean; CustomEvent: new (type: string, init: { detail: unknown }) => unknown };
    g.dispatchEvent(new g.CustomEvent(type, { detail }));
  }, { type, detail });
}

export async function navigateSettingsTab(page: Page, detail: { tab: string; [key: string]: unknown }): Promise<void> {
  await dispatchWindowEvent(page, 'SETTINGS_NAVIGATE_TAB', detail);
}
