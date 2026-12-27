import React from 'react';
import { expect, test } from '@playwright/experimental-ct-react';
import { PNG } from 'pngjs';
import {
  RestoreImpactNotice,
  RestoreSaveWorkWarning,
  RestoreSyncGuardNotice,
} from '@/features/settings/components/data-governance/BackupImportDialog';

test.use({ hasTouch: true, viewport: { width: 430, height: 932 } });

test('the full consent row accepts touch and keyboard input independently of recheck', async ({ mount, page }) => {
  const actions: Array<number | null | string> = [];
  const notice = await mount(
    <RestoreSyncGuardNotice
      guard={{ kind: 'pending_changes', pendingCount: 30 }}
      acknowledgedCount={null}
      onPendingAckChange={count => actions.push(count)}
      onRecheck={() => actions.push('recheck')}
    />
  );
  const checkbox = notice.getByRole('checkbox', { name: /30/ });
  await page.keyboard.press('Tab');
  await expect(checkbox).toBeFocused();
  await expect(checkbox).not.toHaveCSS('outline-style', 'none');
  await page.keyboard.press('Space');
  const label = notice.locator('label');
  const box = await label.boundingBox();
  if (!box) throw new Error('Expected a visible consent label');
  expect(box.height).toBeGreaterThanOrEqual(44);
  for (const y of [2, box.height - 2]) {
    await label.tap({ position: { x: box.width / 2, y } });
  }
  await notice.getByRole('button').tap();
  await expect.poll(() => actions).toEqual([30, 30, 30, 'recheck']);
});

function luminance(data: Uint8Array, offset: number) {
  const channel = (index: number) => {
    const value = data[offset + index] / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2);
}

test('each restore warning contrasts with its own background in both themes', async ({ mount, page }) => {
  const notice = await mount(
    <div className="bg-background p-4 text-xs text-muted-foreground">
      <RestoreSyncGuardNotice
        guard={{ kind: 'pending_changes', pendingCount: 30 }}
        acknowledgedCount={null}
        onPendingAckChange={() => undefined}
      />
      <RestoreSyncGuardNotice
        guard={{ kind: 'status_unknown' }}
        acknowledgedCount={null}
        onPendingAckChange={() => undefined}
      />
      <RestoreSyncGuardNotice
        guard={{ kind: 'managed_pending' }}
        acknowledgedCount={null}
        onPendingAckChange={() => undefined}
      />
      <RestoreSyncGuardNotice
        guard={{ kind: 'syncing' }}
        acknowledgedCount={null}
        onPendingAckChange={() => undefined}
      />
      <RestoreSyncGuardNotice
        guard={{ kind: 'checking' }}
        acknowledgedCount={null}
        onPendingAckChange={() => undefined}
      />
      <RestoreImpactNotice />
      <RestoreSaveWorkWarning />
    </div>
  );
  await expect(notice.getByTestId('restore-dialog-pending-changes-alert')).toContainText('30');
  await expect(notice.getByTestId('restore-unconfirmed-and-managed-notice')).toBeVisible();
  const paragraphs = notice.locator('p');
  await expect(paragraphs).toHaveCount(10);
  for (const dark of [false, true]) {
    await page.evaluate(value => document.documentElement.classList.toggle('dark', value), dark);
    for (const paragraph of await paragraphs.all()) {
      // Isolate each paragraph so a nearby high-contrast line cannot mask a faint warning.
      const { data } = PNG.sync.read(await paragraph.screenshot({ animations: 'disabled' }));
      let darkest = 1;
      let lightest = 0;
      for (let offset = 0; offset < data.length; offset += 4) {
        const value = luminance(data, offset);
        darkest = Math.min(darkest, value);
        lightest = Math.max(lightest, value);
      }
      const context = `${dark ? 'dark' : 'light'}: ${await paragraph.innerText()}`;
      expect.soft((lightest + 0.05) / (darkest + 0.05), context).toBeGreaterThanOrEqual(4.5);
    }
  }
});
