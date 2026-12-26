import React from 'react';
import { devices, expect, test } from '@playwright/experimental-ct-react';
import { ComponentRecoveryShell } from '@/features/data-recovery/ComponentRecoveryShell';
import { RecoveryShell } from '@/features/data-recovery/RecoveryShell';

test.use({
  viewport: { width: 844, height: 390 },
  hasTouch: true,
  colorScheme: 'dark',
  userAgent: devices['iPhone 13'].userAgent,
});

test.beforeEach(async ({ page }) => {
  // Include the shell's viewport rules, which are absent from the component test entry.
  await page.addStyleTag({ path: 'src/shared/styles/app.css' });
  await page.evaluate(() => {
    document.documentElement.classList.add('dark');
    document.documentElement.style.setProperty('--font-size-scale', '1.3');
  });
});

test('a landscape scroll reaches the password and backup picker below the previous backup', async ({ mount, page }) => {
  await mount(<RecoveryShell status={{
    recovery_required: true,
    incident: {
      id: 'restore', kind: 'mobile_pending_restore', status: 'awaiting_selection',
      previous_backup_id: 'previous', reason: 'Backup import interrupted', created_at: '',
      quarantined_entry_count: 0, candidates: [], selected_candidate: null, resolved_at: null,
      recovery_error: null, failed_operation: 'mobile_pending_restore', retry_requires_restart: false,
    },
  }} />);

  const main = page.getByRole('main');
  const password = main.locator('input[type="password"]');
  const picker = main.getByRole('button').last();
  await expect(main).toBeVisible();
  await page.mouse.move(420, 280);
  await page.mouse.wheel(0, 1200);
  await expect(picker).toBeInViewport({ ratio: 1 });
  await expect(password).toBeInViewport({ ratio: 1 });
  await password.tap();
  await expect(password).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(picker).toBeFocused();
});

test('component recovery actions can be scrolled into view in landscape', async ({ mount, page }) => {
  await mount(<ComponentRecoveryShell components={[
    { component: 'vfs', status: 'blocked', reason: 'migration failed', dependency: null },
  ]} />);
  const main = page.getByRole('main');
  await main.getByRole('tab').last().tap();
  await expect(main).toBeVisible();
  await page.mouse.move(420, 280);
  await page.mouse.wheel(0, 1200);
  const actions = main.getByRole('tabpanel').getByRole('button');
  await expect(actions.first()).toBeInViewport({ ratio: 1 });
  await expect(actions.last()).toBeInViewport({ ratio: 1 });
});
