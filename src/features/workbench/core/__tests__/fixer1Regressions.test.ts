import { beforeEach, describe, expect, it } from 'vitest';
import { computeTiledFrame, DEFAULT_TILE_MARGIN, getTilingRatioForWindow } from '../tiling';
import { resetWindowStoreForTests, useWindowStore } from '../windowStore';
import { applyStudyFlowStagePreset } from '../stagePresets';
import { appRegistry } from '../appRegistry';

describe('Workbench windowing regressions (tiling, cascade, freeform)', () => {
  beforeEach(() => {
    resetWindowStoreForTests({ w: 1280, h: 800 });
  });

  it('protects tiled-left and tiled-right panes against minSize.w compression', () => {
    const frame = computeTiledFrame('tiled-left', {
      desktopSize: { w: 1280, h: 800 },
      margin: DEFAULT_TILE_MARGIN,
      ratio: 0.25,
      minSize: { w: 520, h: 360 },
    });
    expect(frame).not.toBeNull();
    expect(frame!.w).toBeGreaterThanOrEqual(520);

    const rightFrame = computeTiledFrame('tiled-right', {
      desktopSize: { w: 1280, h: 800 },
      margin: DEFAULT_TILE_MARGIN,
      ratio: 0.8,
      minSize: { w: 480, h: 360 },
    });
    expect(rightFrame).not.toBeNull();
    expect(rightFrame!.w).toBeGreaterThanOrEqual(480);
    expect(rightFrame!.x + rightFrame!.w).toBe(1280 - DEFAULT_TILE_MARGIN);
  });

  it('uses clean 0.5 ratio when tiled-left has no paired tiled-right window', () => {
    const store = useWindowStore.getState();
    const id = store.openWindow({ typeId: 'media' });
    store.setDisplayMode(id, 'tiled-left');

    const ratio = getTilingRatioForWindow(
      useWindowStore.getState().windows,
      useWindowStore.getState().tilingRatios,
      id,
    );
    expect(ratio).toBeUndefined();

    const frame = computeTiledFrame('tiled-left', {
      desktopSize: { w: 1280, h: 800 },
      margin: DEFAULT_TILE_MARGIN,
      ratio,
    });
    expect(frame!.w).toBe(Math.round((1280 - DEFAULT_TILE_MARGIN * 3) * 0.5));
  });

  it('avoids cascading a new window onto a tiled window restoreFrame origin', () => {
    const store = useWindowStore.getState();
    const firstId = store.openWindow({ typeId: 'notes' });
    const firstOrigin = { ...useWindowStore.getState().windows[firstId].frame };
    store.setDisplayMode(firstId, 'tiled-left');

    const secondId = store.openWindow({ typeId: 'media' });
    const secondFrame = useWindowStore.getState().windows[secondId].frame;

    expect(
      Math.abs(secondFrame.x - firstOrigin.x) >= 12 ||
      Math.abs(secondFrame.y - firstOrigin.y) >= 12,
    ).toBe(true);
  });

  it('de-overlaps restored floating windows when applying freeform-desktop preset', async () => {
    if (!appRegistry.get('notes')) {
      appRegistry.register({
        typeId: 'notes',
        nameKey: 'notes',
        icon: () => null,
        component: () => null,
        defaultFrame: { w: 720, h: 520 },
      } as never);
    }
    const store = useWindowStore.getState();
    const a = store.openWindow({ typeId: 'notes', initialFrame: { x: 48, y: 82, w: 600, h: 460 } });
    const b = store.openWindow({ typeId: 'media', initialFrame: { x: 48, y: 82, w: 600, h: 460 } });
    store.setDisplayMode(a, 'tiled-left');
    store.setDisplayMode(b, 'tiled-right');

    await applyStudyFlowStagePreset('freeform-desktop');

    const winA = useWindowStore.getState().windows[a];
    const winB = useWindowStore.getState().windows[b];
    expect(winA.displayMode).toBe('floating');
    expect(winB.displayMode).toBe('floating');
    expect(
      Math.abs(winA.frame.x - winB.frame.x) >= 12 ||
      Math.abs(winA.frame.y - winB.frame.y) >= 12,
    ).toBe(true);
  });
});
