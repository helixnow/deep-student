import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { computeTiledFrame, DEFAULT_TILE_MARGIN } from '../tiling';

describe('Hardener-1 workbench tiling & WindowShell CSS regressions', () => {
  it('never overlaps left and right tiled panes on 50/50 split even when minSize.w exceeds half width', () => {
    for (const width of [960, 1024, 1280, 1440]) {
      const left = computeTiledFrame('tiled-left', {
        desktopSize: { w: width, h: 800 },
        margin: DEFAULT_TILE_MARGIN,
        ratio: 0.5,
        minSize: { w: 640, h: 460 },
      })!;
      const right = computeTiledFrame('tiled-right', {
        desktopSize: { w: width, h: 800 },
        margin: DEFAULT_TILE_MARGIN,
        ratio: 0.5,
        minSize: { w: 480, h: 420 },
      })!;

      expect(left.x + left.w + DEFAULT_TILE_MARGIN).toBeLessThanOrEqual(right.x);
      expect(right.x + right.w + DEFAULT_TILE_MARGIN).toBe(width);
    }
  });

  it('maintains strict non-overlap invariant across asymmetric ratios when peerMinSize is provided', () => {
    for (const ratio of [0.25, 0.37, 0.52, 0.63, 0.8]) {
      const left = computeTiledFrame('tiled-left', {
        desktopSize: { w: 1280, h: 800 },
        margin: DEFAULT_TILE_MARGIN,
        ratio,
        minSize: { w: 640, h: 460 },
        peerMinSize: { w: 480, h: 420 },
      })!;
      const right = computeTiledFrame('tiled-right', {
        desktopSize: { w: 1280, h: 800 },
        margin: DEFAULT_TILE_MARGIN,
        ratio,
        minSize: { w: 480, h: 420 },
        peerMinSize: { w: 640, h: 460 },
      })!;

      expect(left.x + left.w + DEFAULT_TILE_MARGIN).toBe(right.x);
      expect(right.x + right.w + DEFAULT_TILE_MARGIN).toBe(1280);
    }
  });

  it('respects bottomClearance for maximized and tiled frames so persistent Dock never obscures window bottom', () => {
    const maximized = computeTiledFrame('maximized', {
      desktopSize: { w: 1280, h: 800 },
      margin: 0,
      bottomClearance: 80,
    })!;
    expect(maximized).toEqual({ x: 0, y: 0, w: 1280, h: 720 });

    const tiledLeft = computeTiledFrame('tiled-left', {
      desktopSize: { w: 1280, h: 800 },
      margin: DEFAULT_TILE_MARGIN,
      bottomClearance: 80,
    })!;
    expect(tiledLeft.y + tiledLeft.h).toBe(720 - DEFAULT_TILE_MARGIN);
  });

  it('overrides seamless titlebar border-radius when window is maximized', () => {
    const css = readFileSync(
      resolve(process.cwd(), 'src/features/workbench/components/WindowShell.css'),
      'utf-8',
    );
    expect(css).toContain(
      ".wb-window[data-display-mode='maximized']:has(> [data-wb-title-seamless]) > [data-wb-window-content]",
    );
  });
});
