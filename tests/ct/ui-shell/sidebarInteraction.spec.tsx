import React from 'react';
import { expect, test } from '@playwright/experimental-ct-react';
import { SessionRow, type SessionRowActions } from '@/components/sidebar/SessionRow';
import {
  WorkbenchSidebarRow,
  WorkbenchSidebarRowLabel,
  WorkbenchSidebarSectionHeader,
  WorkbenchSidebarSurface,
} from '@/features/workbench/components/sidebar';

test.use({ reducedMotion: 'reduce' });

test.beforeEach(async ({ page }) => {
  // Complete the component runner's base sheet with the same shell and drawer rules as App.
  for (const path of ['src/shared/styles/app.css', 'src/styles/responsive-utilities.css', 'src/styles/shadcn-overrides.css']) {
    await page.addStyleTag({ path });
  }
});

function sidebar(width = 272, drawer = false, hits: string[] = []) {
  const noop = () => undefined;
  const actions: SessionRowActions = {
    open: id => hits.push('open-' + id),
    togglePin: id => hits.push('pin-' + id),
    setArchiveConfirmation: id => { if (id) hits.push('archive-' + id); },
    setMenuOpen: noop, startRename: noop, changeRenameTitle: noop, saveRename: noop,
    cancelRename: noop, archive: noop, exportSession: async () => undefined,
    clearArchiveConfirmation: noop, beginDeleteConfirmation: noop, resetDeleteConfirmation: noop,
    delete: noop, dragStart: noop, dragEnd: noop,
  };
  return (
    <div data-mobile-unified-drawer={drawer ? '' : undefined} style={{ width }}>
      <WorkbenchSidebarSurface ariaLabel="Workspace">
        <WorkbenchSidebarSectionHeader label="Recent sessions" collapsed={false} onToggle={noop} />
        <WorkbenchSidebarRow><WorkbenchSidebarRowLabel>Library</WorkbenchSidebarRowLabel></WorkbenchSidebarRow>
        {['one', 'two'].map(id => (
          <SessionRow key={id} sessionId={id} title={'An extended conversation title ' + id}
            updatedAt="2025-01-01T00:00:00Z" nowMinute={0} actions={actions}
            isActive={id === 'one'} pinned={false} collapsed={false} isSessionStreaming={false}
            hasBlockingInteraction={false} hasUnreadAssistantReply={false}
            isConfirmingArchive={false} isConfirmingDelete={false} isMenuOpen={false}
            isDragged={false} isEditing={false} isRenaming={false} editingTitle=""
            renameError={null} canOpenInNewWindow={false} />
        ))}
      </WorkbenchSidebarSurface>
    </div>
  );
}

test('shows keyboard focus on an already selected session in every palette', async ({ mount, page }) => {
  const panel = await mount(sidebar());
  const row = panel.locator('[aria-current="page"]');
  await page.keyboard.press('Tab');
  await expect(panel.locator('button[aria-expanded="true"]')).toBeFocused();
  for (const target of [panel.locator('[data-workbench-sidebar-row="nav"]'), row]) {
    await page.keyboard.press('Tab');
    await expect(target).toBeFocused();
    await expect(target).toHaveCSS('outline-offset', '-2px');
  }
  const contrast = await row.evaluate(button => {
    const root = document.documentElement;
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
    function luminance(...layers: string[]) {
      ctx.clearRect(0, 0, 1, 1);
      for (const layer of layers) {
        ctx.fillStyle = layer;
        ctx.fillRect(0, 0, 1, 1);
      }
      const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, byte => {
        const c = byte / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05;
    }
    const ratio = (color: string, ...background: string[]) => {
      const q = luminance(...background, color) / luminance(...background);
      return Math.max(q, 1 / q);
    };
    const label = document.querySelector('.desktop-shell-nav-section-label')!;
    const palettes = ['default', 'purple', 'green', 'orange', 'pink', 'bright-pink', 'teal', 'muted', 'paper'];
    return [false, true].flatMap(dark => palettes.map(palette => {
      root.classList.toggle('dark', dark);
      root.dataset.themePalette = palette;
      const surface = button.closest('aside')!;
      for (const animation of surface.getAnimations({ subtree: true })) {
        if (animation instanceof CSSTransition) animation.finish();
      }
      const base = getComputedStyle(surface).backgroundColor;
      const row = getComputedStyle(button);
      return {
        palette, dark,
        focus: ratio(row.outlineColor, base, row.backgroundColor),
        text: ratio(getComputedStyle(label).color, base, getComputedStyle(label.closest('button')!).backgroundColor),
      };
    }));
  });
  test.info().annotations.push({ type: 'contrast', description: JSON.stringify(contrast) });
  for (const sample of contrast) {
    expect.soft(sample.text, JSON.stringify(sample)).toBeGreaterThanOrEqual(4.5);
    expect.soft(sample.focus, JSON.stringify(sample)).toBeGreaterThanOrEqual(3);
  }
  await expect(row).toHaveCSS('outline-width', '2px');
  await page.emulateMedia({ forcedColors: 'active' });
  await expect(row).toHaveCSS('outline-style', 'solid');
  const highlight = await row.evaluate(button => {
    const probe = document.createElement('span');
    probe.style.color = 'Highlight';
    button.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  await expect(row).toHaveCSS('outline-color', highlight);
});

for (const touch of [false, true]) {
  test.describe(touch ? 'touch' : 'mouse', () => {
    test.use({ hasTouch: touch });
    for (const [width, height] of [[1280, 800], [844, 390], [768, 1024], [430, 932], [360, 800]]) {
      test('sidebar hit targets at ' + width, async ({ page, mount }) => {
        await page.setViewportSize({ width, height });
        const hits: string[] = [];
        const panel = await mount(sidebar(272, width < 768, hits));
        // SessionRow enters from 4px below its final position.
        await expect(panel.locator('[data-sidebar-session-id]').last()).toHaveCSS('opacity', '1');
        const boxes = await panel.locator('button:visible').evaluateAll(buttons =>
          buttons.map(el => {
            const { x, y, height, width } = el.getBoundingClientRect();
            return { x, y, width, height };
          }));
        const [heading, nav, first, pin, archive, second, nextPin, nextArchive] = boxes;
        const controls = [pin, archive, nextPin, nextArchive];
        test.info().annotations.push({ type: 'sidebar', description: JSON.stringify({
          width, touch, heights: boxes.map(box => box.height), overlap: pin.y + pin.height - nextPin.y,
        }) });
        if (touch) {
          for (const box of boxes) {
            expect(box.height).toBeGreaterThanOrEqual(44);
            expect(box.width).toBeGreaterThanOrEqual(44);
          }
        } else {
          expect(heading.height).toBeLessThan(25);
          for (const row of [nav, first, second]) expect(row.height).toBe(width < 768 ? 44 : 32);
          for (const control of controls) {
            expect(control.width).toBe(width < 1024 ? 44 : 28);
            expect(control.height).toBe(Math.min(control.width, first.height));
          }
        }
        expect(pin.y + pin.height).toBeLessThanOrEqual(nextPin.y);
        expect(archive.y + archive.height).toBeLessThanOrEqual(nextArchive.y);
        for (const { x, y, width: w, height: h } of controls) {
          if (!touch) await page.mouse.move(x + w / 2, y + h / 2);
          for (const edge of [y + 1, y + h - 2]) {
            if (touch) await page.touchscreen.tap(x + w / 2, edge);
            else await page.mouse.click(x + w / 2, edge);
          }
        }
        await expect.poll(() => hits).toEqual([
          'pin-one', 'pin-one', 'archive-one', 'archive-one',
          'pin-two', 'pin-two', 'archive-two', 'archive-two',
        ]);
      });
    }
  });
}

test.describe('compact touch drawers', () => {
  test.use({ hasTouch: true, viewport: { width: 360, height: 800 } });

  for (const width of [220, 272]) {
    test('fits larger text and Android controls in a ' + width + 'px drawer', async ({ mount, page }) => {
      await page.evaluate(() => {
        document.documentElement.classList.add('is-android');
        document.documentElement.style.setProperty('--font-size-scale', '1.3');
      });
      const panel = await mount(sidebar(width, true));
      const row = panel.locator('[data-sidebar-session-id="one"]');
      await expect(row).toHaveCSS('opacity', '1');
      const toggle = row.getByTestId('recent-session-pin-icon');
      const more = row.getByRole('button', { name: '更多' });
      const action = width < 240 ? more : toggle;
      await expect(action).toBeVisible();
      await expect(width < 240 ? toggle : more).toBeHidden();
      const hit = (await action.boundingBox())!;
      test.info().annotations.push({ type: 'android', description: JSON.stringify({ width, hit }) });
      const box = (await row.boundingBox())!;
      const label = (await row.locator('.desktop-shell-sidebar-row-title').boundingBox())!;
      expect(hit.width).toBeGreaterThanOrEqual(48);
      expect(hit.height).toBeGreaterThanOrEqual(48);
      expect(hit.y).toBeGreaterThanOrEqual(box.y);
      expect(hit.y + hit.height).toBeLessThanOrEqual(box.y + box.height);
      expect(label.width).toBeGreaterThan(20);
      expect(label.x + label.width).toBeLessThanOrEqual(hit.x);
      expect(await row.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    });
  }
});
