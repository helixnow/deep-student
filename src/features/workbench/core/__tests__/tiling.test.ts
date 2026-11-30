/**
 * P2 — getActiveTilingPair 语义与单槽缓存单测。
 * 缓存不变量：store 从不原地改 windows，引用相等 ⇒ 内容相等，
 * 同一引用重复调用必须直接命中（每窗 selector × 每次 set 的 O(N²) 消除点）。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  clampTilingRatioForPair,
  computeTiledFrame,
  DEFAULT_TILE_MARGIN,
  getActiveTilingPair,
  getTiledPeerWindow,
  getTilingRatioForWindow,
  hasDockObstructedFloatingWindow,
  hasDockObstructedWindow,
  resetActiveTilingPairCacheForTests,
  tilingPairKey,
} from '../tiling';
import { makeWin } from './testUtils';
import type { WorkbenchWindow } from '../types';

function toMap(wins: WorkbenchWindow[]): Record<string, WorkbenchWindow> {
  return Object.fromEntries(wins.map((w) => [w.id, w]));
}

describe('tiling — getActiveTilingPair 语义', () => {
  beforeEach(() => resetActiveTilingPairCacheForTests());

  it('左右各取 zIndex 最高且未最小化的窗口组成 active pair', () => {
    const leftBack = makeWin({ displayMode: 'tiled-left', zIndex: 10 });
    const leftTop = makeWin({ displayMode: 'tiled-left', zIndex: 30 });
    const right = makeWin({ displayMode: 'tiled-right', zIndex: 20 });
    const floating = makeWin({ displayMode: 'floating', zIndex: 99 });
    const pair = getActiveTilingPair(toMap([leftBack, leftTop, right, floating]));
    expect(pair?.left.id).toBe(leftTop.id);
    expect(pair?.right.id).toBe(right.id);
    expect(pair?.key).toBe(tilingPairKey(leftTop.id, right.id));
  });

  it('最小化窗口不参与配对；缺一侧时返回 null', () => {
    const left = makeWin({ displayMode: 'tiled-left' });
    const right = makeWin({ displayMode: 'tiled-right', minimized: true });
    expect(getActiveTilingPair(toMap([left, right]))).toBeNull();
    expect(getActiveTilingPair(toMap([left]))).toBeNull();
  });

  it('数组入参与 map 入参语义一致', () => {
    const left = makeWin({ displayMode: 'tiled-left' });
    const right = makeWin({ displayMode: 'tiled-right' });
    const fromArray = getActiveTilingPair([left, right]);
    const fromMap = getActiveTilingPair(toMap([left, right]));
    expect(fromArray?.key).toBe(fromMap?.key);
  });
});

describe('tiling — active pair 单槽缓存', () => {
  beforeEach(() => resetActiveTilingPairCacheForTests());

  it('同一 windows 引用重复调用返回同一结果对象（缓存命中，不重复遍历）', () => {
    const windows = toMap([
      makeWin({ displayMode: 'tiled-left' }),
      makeWin({ displayMode: 'tiled-right' }),
    ]);
    const first = getActiveTilingPair(windows);
    expect(first).not.toBeNull();
    expect(getActiveTilingPair(windows)).toBe(first);

    // 原地篡改内容也仍命中缓存 —— 证明确实没有重新遍历
    //（store 从不原地改 windows，此场景现实中不存在）
    for (const win of Object.values(windows)) {
      (win as { minimized: boolean }).minimized = true;
    }
    expect(getActiveTilingPair(windows)).toBe(first);
  });

  it('新引用触发重算（换 pair 后不返回旧缓存）', () => {
    const left = makeWin({ displayMode: 'tiled-left', zIndex: 10 });
    const right = makeWin({ displayMode: 'tiled-right', zIndex: 20 });
    const before = getActiveTilingPair(toMap([left, right]));
    expect(before?.left.id).toBe(left.id);

    const newLeft = makeWin({ displayMode: 'tiled-left', zIndex: 30 });
    const after = getActiveTilingPair(toMap([left, right, newLeft]));
    expect(after?.left.id).toBe(newLeft.id);
    expect(after?.key).toBe(tilingPairKey(newLeft.id, right.id));
  });

  it('缓存 null 结果同样按引用命中', () => {
    const windows = toMap([makeWin({ displayMode: 'floating' })]);
    expect(getActiveTilingPair(windows)).toBeNull();
    expect(getActiveTilingPair(windows)).toBeNull();

    const withPair = toMap([
      makeWin({ displayMode: 'tiled-left' }),
      makeWin({ displayMode: 'tiled-right' }),
    ]);
    expect(getActiveTilingPair(withPair)).not.toBeNull();
  });

  it('getTilingRatioForWindow 经缓存后语义不变', () => {
    const left = makeWin({ displayMode: 'tiled-left' });
    const right = makeWin({ displayMode: 'tiled-right' });
    const other = makeWin({ displayMode: 'floating' });
    const windows = toMap([left, right, other]);
    const ratios = { [tilingPairKey(left.id, right.id)]: 0.7 };

    expect(getTilingRatioForWindow(windows, ratios, left.id)).toBe(0.7);
    expect(getTilingRatioForWindow(windows, ratios, right.id)).toBe(0.7);
    expect(getTilingRatioForWindow(windows, ratios, other.id)).toBeUndefined();
  });
});

describe('tiling — hasDockObstructedWindow（Dock 强制自动隐藏判定）', () => {
  it('触底受管模式（maximized / 左右平铺 / 下半四分屏 / 下半屏）触发', () => {
    const modes = ['maximized', 'tiled-left', 'tiled-right', 'tiled-bl', 'tiled-br', 'tiled-bottom'] as const;
    for (const mode of modes) {
      expect(hasDockObstructedWindow([makeWin({ displayMode: mode })])).toBe(true);
    }
  });

  it('不触底模式（floating / 上半四分屏 / 上半屏）不触发', () => {
    for (const mode of ['floating', 'tiled-tl', 'tiled-tr', 'tiled-top'] as const) {
      expect(hasDockObstructedWindow([makeWin({ displayMode: mode })])).toBe(false);
    }
  });

  it('最小化窗口不触发；map 入参语义一致', () => {
    const win = makeWin({ displayMode: 'tiled-left', minimized: true });
    expect(hasDockObstructedWindow([win])).toBe(false);
    expect(hasDockObstructedWindow({ [win.id]: win })).toBe(false);
    const visible = makeWin({ displayMode: 'maximized' });
    expect(hasDockObstructedWindow({ [visible.id]: visible })).toBe(true);
  });
});

describe('tiling — hasDockObstructedFloatingWindow', () => {
  const desktop = { w: 1200, h: 710 };

  it('浮动窗底边伸进 Dock 带且横向覆盖居中 Dock → 需要 Dock 让位', () => {
    const win = makeWin({ displayMode: 'floating', frame: { x: 48, y: 0, w: 1065, h: 710 } });
    expect(hasDockObstructedFloatingWindow([win], desktop)).toBe(true);
  });

  it('底边在 Dock 带之上 / 横向避开 Dock / 最小化 / 非浮动 → 不收 Dock', () => {
    const above = makeWin({ displayMode: 'floating', frame: { x: 48, y: 48, w: 1065, h: 580 } });
    const leftCorner = makeWin({ displayMode: 'floating', frame: { x: 0, y: 400, w: 300, h: 310 } });
    const minimized = makeWin({ displayMode: 'floating', minimized: true, frame: { x: 48, y: 0, w: 1065, h: 710 } });
    const maximized = makeWin({ displayMode: 'maximized', frame: { x: 48, y: 0, w: 1065, h: 710 } });
    expect(hasDockObstructedFloatingWindow([above, leftCorner, minimized, maximized], desktop)).toBe(false);
  });
});

describe('tiling — peerMinSize 1000x800 zero-overlap split & ratio bounds', () => {
  beforeEach(() => resetActiveTilingPairCacheForTests());

  it('guarantees zero overlap at 1000x800 for 480 + 640 minSizes across ratios (including 0.52)', () => {
    for (const ratio of [0.25, 0.45, 0.5, 0.52, 0.65, 0.8]) {
      const left = computeTiledFrame('tiled-left', {
        desktopSize: { w: 1000, h: 800 },
        margin: DEFAULT_TILE_MARGIN,
        ratio,
        minSize: { w: 480, h: 420 },
        peerMinSize: { w: 640, h: 460 },
      })!;
      const right = computeTiledFrame('tiled-right', {
        desktopSize: { w: 1000, h: 800 },
        margin: DEFAULT_TILE_MARGIN,
        ratio,
        minSize: { w: 640, h: 460 },
        peerMinSize: { w: 480, h: 420 },
      })!;

      expect(left.x + left.w + DEFAULT_TILE_MARGIN).toBe(right.x);
      expect(right.x + right.w + DEFAULT_TILE_MARGIN).toBe(1000);
    }

    // Specifically at 0.52 on 1000x800 (availW=976), rightFloor caps at 488 so leftW=488, rightW=488
    const left52 = computeTiledFrame('tiled-left', {
      desktopSize: { w: 1000, h: 800 },
      margin: DEFAULT_TILE_MARGIN,
      ratio: 0.52,
      minSize: { w: 480, h: 420 },
      peerMinSize: { w: 640, h: 460 },
    })!;
    const right52 = computeTiledFrame('tiled-right', {
      desktopSize: { w: 1000, h: 800 },
      margin: DEFAULT_TILE_MARGIN,
      ratio: 0.52,
      minSize: { w: 640, h: 460 },
      peerMinSize: { w: 480, h: 420 },
    })!;
    expect(left52.w).toBe(488);
    expect(right52.x).toBe(504);
    expect(right52.w).toBe(488);
  });

  it('applies unified split math even when peer minSize.w === 0', () => {
    const left = computeTiledFrame('tiled-left', {
      desktopSize: { w: 1000, h: 800 },
      margin: DEFAULT_TILE_MARGIN,
      ratio: 0.2,
      minSize: { w: 480, h: 420 },
      peerMinSize: { w: 0, h: 0 },
    })!;
    const right = computeTiledFrame('tiled-right', {
      desktopSize: { w: 1000, h: 800 },
      margin: DEFAULT_TILE_MARGIN,
      ratio: 0.2,
      minSize: { w: 0, h: 0 },
      peerMinSize: { w: 480, h: 420 },
    })!;

    expect(left.x + left.w + DEFAULT_TILE_MARGIN).toBe(right.x);
    expect(right.x + right.w + DEFAULT_TILE_MARGIN).toBe(1000);
  });

  it('getTiledPeerWindow returns active peer and clampTilingRatioForPair clamps to feasible bounds', () => {
    const left = makeWin({ id: 'w-left', displayMode: 'tiled-left', zIndex: 10 });
    const right = makeWin({ id: 'w-right', displayMode: 'tiled-right', zIndex: 12 });
    const floating = makeWin({ id: 'w-float', displayMode: 'floating', zIndex: 5 });
    const windows = toMap([left, right, floating]);

    expect(getTiledPeerWindow(windows, left.id)?.id).toBe(right.id);
    expect(getTiledPeerWindow(windows, right.id)?.id).toBe(left.id);
    expect(getTiledPeerWindow(windows, floating.id)).toBeUndefined();

    const clampedHigh = clampTilingRatioForPair(
      0.7,
      1000,
      DEFAULT_TILE_MARGIN,
      { w: 480, h: 420 },
      { w: 640, h: 460 },
    );
    expect(clampedHigh).toBeCloseTo(488 / 976, 5);
  });
});
