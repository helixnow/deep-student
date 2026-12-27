/**
 * P2 / O4 — useTilingDivider 中缝拖拽测试
 * 覆盖：软区阻尼、释放 settle、双击复位 50/50、拖动态 class、
 * rAF 合帧、Esc / pointercancel 回退
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import {
  useTilingDivider,
  TILING_DIVIDER_ACTIVE_CLASS,
  type UseTilingDividerResult,
} from '@/features/workbench/components/window-shell/useTilingDivider';
import {
  softClampTilingRatio,
  tilingPairKey,
} from '@/features/workbench/core/tiling';
import { useWindowStore } from '@/features/workbench/core/windowStore';
import { makeWindow, seedWindows } from './p6-testUtils';
import { registerTestApp } from './testUtils';
import { resetPrefersReducedMotionCacheForTests } from '@/features/workbench/core/pointerEngine';

// These panes can reach the full 20–80% soft-clamp range at 1600px.
registerTestApp('divider-pane', { minSize: { w: 200, h: 150 } });

const LEFT_ID = 'winL';
const RIGHT_ID = 'winR';
const KEY = tilingPairKey(LEFT_ID, RIGHT_ID);

// ---- rAF 手动队列 ----
let rafCallbacks: Map<number, FrameRequestCallback>;
let rafSeq: number;
let nowMs: number;

function flushRaf(advanceMs = 16): void {
  const pending = Array.from(rafCallbacks.entries());
  rafCallbacks.clear();
  nowMs += advanceMs;
  for (const [, cb] of pending) cb(nowMs);
}

/** 推进 settle tween 至完成（多次 flush） */
function flushSettle(): void {
  for (let i = 0; i < 20 && rafCallbacks.size > 0; i++) {
    flushRaf(40);
  }
}

function pointerEvent(
  type: string,
  init: { clientX?: number; pointerId?: number; button?: number },
): PointerEvent {
  const e = new MouseEvent(type, {
    clientX: init.clientX ?? 0,
    button: init.button ?? 0,
    bubbles: true,
  }) as any;
  if (e.pointerId === undefined) {
    Object.defineProperty(e, 'pointerId', { value: init.pointerId ?? 1 });
  }
  return e as PointerEvent;
}

const apiRef: { current: UseTilingDividerResult | null } = { current: null };

function queryWindowWidth(id: string): string {
  return document.querySelector<HTMLElement>(`[data-wb-window-id="${id}"]`)?.style.width ?? '';
}

const Harness: React.FC = () => {
  const divider = useTilingDivider(LEFT_ID, RIGHT_ID);
  apiRef.current = divider;
  return <div data-testid="wb-divider" onPointerDown={divider.onPointerDown} />;
};

function startDrag(el: Element, clientX: number, pointerId = 1): void {
  act(() => {
    apiRef.current!.onPointerDown({
      nativeEvent: pointerEvent('pointerdown', { clientX, pointerId }),
      currentTarget: el,
      pointerId,
      clientX,
      button: 0,
      preventDefault: () => {},
    } as unknown as React.PointerEvent);
  });
}

/** 无位移的点按（用于双击） */
function clickDivider(el: Element, clientX: number, pointerId: number): void {
  startDrag(el, clientX, pointerId);
  act(() => {
    window.dispatchEvent(pointerEvent('pointerup', { clientX, pointerId }));
  });
}

beforeEach(() => {
  rafCallbacks = new Map();
  rafSeq = 0;
  nowMs = 1000;
  resetPrefersReducedMotionCacheForTests();
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    rafCallbacks.set(++rafSeq, cb);
    return rafSeq;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    rafCallbacks.delete(id);
  });
  vi.stubGlobal('performance', { now: () => nowMs });
  vi.stubGlobal(
    'matchMedia',
    vi.fn().mockImplementation(() => ({
      matches: false,
      media: '',
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })),
  );
  seedWindows([
    makeWindow({ id: LEFT_ID, typeId: 'divider-pane', displayMode: 'tiled-left' }),
    makeWindow({ id: RIGHT_ID, typeId: 'divider-pane', displayMode: 'tiled-right' }),
  ]);
  useWindowStore.getState().setDesktopSize({ w: 1600, h: 1000 });
  useWindowStore.getState().setTilingRatio(KEY, 0.5);
  document.body.innerHTML = '';
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetPrefersReducedMotionCacheForTests();
  document.body.innerHTML = '';
});

describe('useTilingDivider', () => {
  it('拖动中 pair props 重配会取消旧拖拽并按 store 比例绑定新 pair', () => {
    const newLeftId = 'winL2';
    const newRightId = 'winR2';
    const newKey = tilingPairKey(newLeftId, newRightId);
    useWindowStore.getState().setTilingRatio(newKey, 0.6);

    for (const id of [LEFT_ID, RIGHT_ID, newLeftId, newRightId]) {
      const el = document.createElement('div');
      el.setAttribute('data-wb-window-id', id);
      if (id === LEFT_ID) el.style.pointerEvents = 'auto';
      if (id === RIGHT_ID) el.style.pointerEvents = 'all';
      if (id === newLeftId || id === newRightId) el.style.width = '123px';
      document.body.appendChild(el);
    }

    const PairHarness: React.FC<{ leftId: string; rightId: string }> = ({ leftId, rightId }) => {
      const divider = useTilingDivider(leftId, rightId);
      apiRef.current = divider;
      return <div data-testid="wb-divider-pair" onPointerDown={divider.onPointerDown} />;
    };
    const utils = render(<PairHarness leftId={LEFT_ID} rightId={RIGHT_ID} />);
    const divider = screen.getByTestId('wb-divider-pair');
    startDrag(divider, 800);
    act(() => {
      window.dispatchEvent(pointerEvent('pointermove', { clientX: 1120 }));
      flushRaf();
    });

    utils.rerender(<PairHarness leftId={newLeftId} rightId={newRightId} />);
    act(() => window.dispatchEvent(pointerEvent('pointerup', { clientX: 1120 })));

    expect(apiRef.current!.isDragging()).toBe(false);
    expect(divider).not.toHaveClass(TILING_DIVIDER_ACTIVE_CLASS);
    expect(useWindowStore.getState().tilingRatios[KEY]).toBe(0.5);
    expect(useWindowStore.getState().tilingRatios[newKey]).toBe(0.6);
    expect(queryWindowWidth(LEFT_ID)).toBe(`${Math.round((1600 - 24) * 0.5)}px`);
    expect(queryWindowWidth(newLeftId)).toBe(`${Math.round((1600 - 24) * 0.6)}px`);
    expect(document.querySelector<HTMLElement>(`[data-wb-window-id="${LEFT_ID}"]`)?.style.pointerEvents)
      .toBe('auto');
    expect(document.querySelector<HTMLElement>(`[data-wb-window-id="${RIGHT_ID}"]`)?.style.pointerEvents)
      .toBe('all');
  });

  it('settle 中 pair props 重配会失效旧 RAF，且不提交旧 pair', () => {
    const newLeftId = 'winL2';
    const newRightId = 'winR2';
    const newKey = tilingPairKey(newLeftId, newRightId);
    useWindowStore.getState().setTilingRatio(newKey, 0.6);

    for (const id of [LEFT_ID, RIGHT_ID, newLeftId, newRightId]) {
      const el = document.createElement('div');
      el.setAttribute('data-wb-window-id', id);
      document.body.appendChild(el);
    }

    const PairHarness: React.FC<{ leftId: string; rightId: string }> = ({ leftId, rightId }) => {
      const divider = useTilingDivider(leftId, rightId);
      apiRef.current = divider;
      return <div data-testid="wb-divider-settle-pair" onPointerDown={divider.onPointerDown} />;
    };
    const utils = render(<PairHarness leftId={LEFT_ID} rightId={RIGHT_ID} />);
    const divider = screen.getByTestId('wb-divider-settle-pair');
    startDrag(divider, 800);
    act(() => {
      window.dispatchEvent(pointerEvent('pointermove', { clientX: 1590 }));
      flushRaf();
      window.dispatchEvent(pointerEvent('pointerup', { clientX: 1590 }));
    });

    const staleSettleFrame = Array.from(rafCallbacks.values())[0];
    expect(staleSettleFrame).toBeTypeOf('function');
    utils.rerender(<PairHarness leftId={newLeftId} rightId={newRightId} />);
    act(() => staleSettleFrame(nowMs + 500));

    expect(useWindowStore.getState().tilingRatios[KEY]).toBe(0.5);
    expect(useWindowStore.getState().tilingRatios[newKey]).toBe(0.6);
    expect(queryWindowWidth(LEFT_ID)).toBe(`${Math.round((1600 - 24) * 0.5)}px`);
    expect(queryWindowWidth(newLeftId)).toBe(`${Math.round((1600 - 24) * 0.6)}px`);
    expect(rafCallbacks.size).toBe(0);
  });

  it('新点按中断 settle 时恢复持久化比例，不留下中间 DOM 帧', () => {
    const left = document.createElement('div');
    left.setAttribute('data-wb-window-id', LEFT_ID);
    const right = document.createElement('div');
    right.setAttribute('data-wb-window-id', RIGHT_ID);
    document.body.append(left, right);

    render(<Harness />);
    const divider = screen.getByTestId('wb-divider');
    startDrag(divider, 800);
    act(() => {
      window.dispatchEvent(pointerEvent('pointermove', { clientX: 1590 }));
      flushRaf();
      window.dispatchEvent(pointerEvent('pointerup', { clientX: 1590 }));
      flushRaf(40);
    });
    expect(queryWindowWidth(LEFT_ID)).not.toBe(`${Math.round((1600 - 24) * 0.5)}px`);

    clickDivider(divider, 800, 2);

    expect(useWindowStore.getState().tilingRatios[KEY]).toBe(0.5);
    expect(queryWindowWidth(LEFT_ID)).toBe(`${Math.round((1600 - 24) * 0.5)}px`);
    expect(rafCallbacks.size).toBe(0);
  });

  it('拖拽与 settle 结束/取消后精确恢复原 inline pointer-events', () => {
    const left = document.createElement('div');
    left.setAttribute('data-wb-window-id', LEFT_ID);
    left.style.pointerEvents = 'auto';
    const right = document.createElement('div');
    right.setAttribute('data-wb-window-id', RIGHT_ID);
    right.style.pointerEvents = 'all';
    document.body.append(left, right);

    const utils = render(<Harness />);
    const el = screen.getByTestId('wb-divider');
    startDrag(el, 800);
    expect(left.style.pointerEvents).toBe('none');
    expect(right.style.pointerEvents).toBe('none');
    act(() => window.dispatchEvent(pointerEvent('pointerup', { clientX: 800 })));
    expect(left.style.pointerEvents).toBe('auto');
    expect(right.style.pointerEvents).toBe('all');

    useWindowStore.getState().setTilingRatio(KEY, 0.7);
    nowMs += 50;
    clickDivider(el, 800, 2);
    expect(left.style.pointerEvents).toBe('none');
    utils.unmount();
    expect(left.style.pointerEvents).toBe('auto');
    expect(right.style.pointerEvents).toBe('all');
  });

  it('拖动中缝 rAF 合帧直写 DOM，松手才 commit store', () => {
    // 挂载左右窗 DOM，供 divider 直写
    const left = document.createElement('div');
    left.setAttribute('data-wb-window-id', LEFT_ID);
    const right = document.createElement('div');
    right.setAttribute('data-wb-window-id', RIGHT_ID);
    document.body.append(left, right);

    render(<Harness />);
    const el = screen.getByTestId('wb-divider');
    startDrag(el, 800);
    expect(apiRef.current!.isDragging()).toBe(true);

    act(() => {
      window.dispatchEvent(pointerEvent('pointermove', { clientX: 1000 }));
      window.dispatchEvent(pointerEvent('pointermove', { clientX: 1120 }));
    });
    // 未 flush：store 与 DOM 均未变
    expect(useWindowStore.getState().tilingRatios[KEY]).toBe(0.5);
    act(() => flushRaf());
    // 过程帧：store 仍为旧值；DOM 已按 soft ratio 直写
    expect(useWindowStore.getState().tilingRatios[KEY]).toBe(0.5);
    expect(left.style.width).not.toBe('');
    // 1120/1600 = 0.7 → leftW = round((1600-24)*0.7)
    expect(parseFloat(left.style.width)).toBe(Math.round((1600 - 24) * 0.7));

    act(() => {
      window.dispatchEvent(pointerEvent('pointerup', { clientX: 1120 }));
    });
    expect(apiRef.current!.isDragging()).toBe(false);
    expect(useWindowStore.getState().tilingRatios[KEY]).toBe(0.7);
    expect(apiRef.current!.ratio).toBe(0.7);
  });

  it('commits the last valid split once when a pane hits its actual minimum width', () => {
    registerTestApp('wide-divider-pane', { minSize: { w: 600, h: 240 } });
    seedWindows([
      makeWindow({ id: LEFT_ID, typeId: 'wide-divider-pane', displayMode: 'tiled-left' }),
      makeWindow({ id: RIGHT_ID, typeId: 'divider-pane', displayMode: 'tiled-right' }),
    ]);
    const left = document.createElement('div');
    left.setAttribute('data-wb-window-id', LEFT_ID);
    document.body.append(left);
    render(<Harness />);
    const changed = vi.fn();
    const unsubscribe = useWindowStore.subscribe((s, prev) => {
      if (s.tilingRatios !== prev.tilingRatios) changed();
    });
    try {
      startDrag(screen.getByTestId('wb-divider'), 800);
      act(() => {
        window.dispatchEvent(pointerEvent('pointermove', { clientX: 250 }));
        flushRaf();
      });
      expect(left.style.width).toBe('600px');
      expect(changed).not.toHaveBeenCalled();
      act(() => {
        window.dispatchEvent(pointerEvent('pointerup', { clientX: 250 }));
        flushSettle();
      });
      expect(changed).toHaveBeenCalledTimes(1);
      expect(useWindowStore.getState().tilingRatios[KEY]).toBeCloseTo(600 / (1600 - 24));
      act(() => { expect(useWindowStore.getState().undoLayout()).toBe(true); });
      expect(useWindowStore.getState().tilingRatios).toEqual({});
    } finally {
      unsubscribe();
    }
  });

  it('软区阻尼：越硬界 DOM 映射衰减，释放 settle 回硬约束', () => {
    const left = document.createElement('div');
    left.setAttribute('data-wb-window-id', LEFT_ID);
    const right = document.createElement('div');
    right.setAttribute('data-wb-window-id', RIGHT_ID);
    document.body.append(left, right);

    render(<Harness />);
    const el = screen.getByTestId('wb-divider');
    startDrag(el, 800);

    // raw = 50/1600 ≈ 0.03125 → softClamp 逼近 0.2 但不硬切
    act(() => {
      window.dispatchEvent(pointerEvent('pointermove', { clientX: 50 }));
      flushRaf();
    });
    const softLow = softClampTilingRatio(50 / 1600);
    expect(useWindowStore.getState().tilingRatios[KEY]).toBe(0.5); // 过程不写 store
    expect(softLow).toBeGreaterThan(0.2);
    expect(softLow).toBeLessThan(0.25);
    expect(parseFloat(left.style.width)).toBe(Math.round((1600 - 24) * softLow));

    act(() => {
      window.dispatchEvent(pointerEvent('pointermove', { clientX: 1590 }));
      flushRaf();
    });
    const softHigh = softClampTilingRatio(1590 / 1600);
    expect(softHigh).toBeLessThan(0.8);
    expect(softHigh).toBeGreaterThan(0.75);

    act(() => {
      window.dispatchEvent(pointerEvent('pointerup', { clientX: 1590 }));
      flushSettle();
    });
    // 释放 settle 到硬上限
    expect(useWindowStore.getState().tilingRatios[KEY]).toBe(0.8);
  });

  it('松手时未 flush 的最后一个点同步落盘', () => {
    render(<Harness />);
    const el = screen.getByTestId('wb-divider');
    startDrag(el, 800);
    act(() => {
      window.dispatchEvent(pointerEvent('pointermove', { clientX: 960 }));
      window.dispatchEvent(pointerEvent('pointerup', { clientX: 960 }));
    });
    expect(useWindowStore.getState().tilingRatios[KEY]).toBe(0.6);
    expect(apiRef.current!.isDragging()).toBe(false);
  });

  it('cancelling a drag restores the latest split without overwriting another edit', () => {
    const left = document.createElement('div');
    left.setAttribute('data-wb-window-id', LEFT_ID);
    document.body.append(left);
    render(<Harness />);
    startDrag(screen.getByTestId('wb-divider'), 800);
    act(() => {
      window.dispatchEvent(pointerEvent('pointermove', { clientX: 1120 }));
      flushRaf();
      useWindowStore.getState().setTilingRatio(KEY, 0.6);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(left.style.width).toBe(`${Math.round((1600 - 24) * 0.6)}px`);
    expect(useWindowStore.getState().tilingRatios[KEY]).toBe(0.6);
    act(() => { expect(useWindowStore.getState().undoLayout()).toBe(true); });
    expect(useWindowStore.getState().tilingRatios[KEY]).toBe(0.5);
  });

  it.each(['space', 'split'])('does not publish a stale settle frame after a new %s', change => {
    render(<Harness />);
    startDrag(screen.getByTestId('wb-divider'), 800);
    act(() => {
      window.dispatchEvent(pointerEvent('pointerup', { clientX: 1599 }));
    });
    expect(rafCallbacks.size).toBeGreaterThan(0);
    act(() => {
      const store = useWindowStore.getState();
      if (change === 'space') store.setLayoutSpace('other');
      else store.setTilingRatio(KEY, 0.4);
      // Complete the old frame before React has had a chance to rebind.
      flushSettle();
    });
    expect(useWindowStore.getState().tilingRatios[KEY]).toBe(change === 'space' ? 0.5 : 0.4);
  });

  it('does not recreate a split after its panes are closed during a gesture', () => {
    render(<Harness />);
    startDrag(screen.getByTestId('wb-divider'), 800);
    act(() => {
      useWindowStore.getState().closeWindow(LEFT_ID);
      useWindowStore.getState().closeWindow(RIGHT_ID);
      window.dispatchEvent(pointerEvent('pointerup', { clientX: 1000 }));
      flushSettle();
    });
    expect(useWindowStore.getState().tilingRatios).toEqual({});
    expect(useWindowStore.getState().undoLayout()).toBe(false);
  });

  it('Esc 取消回退到起始比例', () => {
    const left = document.createElement('div');
    left.setAttribute('data-wb-window-id', LEFT_ID);
    document.body.append(left);
    render(<Harness />);
    const el = screen.getByTestId('wb-divider');
    startDrag(el, 800);
    act(() => {
      window.dispatchEvent(pointerEvent('pointermove', { clientX: 1120 }));
      flushRaf();
    });
    // 过程未写 store
    expect(useWindowStore.getState().tilingRatios[KEY]).toBe(0.5);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(useWindowStore.getState().tilingRatios[KEY]).toBe(0.5);
    expect(apiRef.current!.isDragging()).toBe(false);
  });

  it('pointercancel 回退到起始比例', () => {
    render(<Harness />);
    const el = screen.getByTestId('wb-divider');
    startDrag(el, 800);
    act(() => {
      window.dispatchEvent(pointerEvent('pointermove', { clientX: 400 }));
      flushRaf();
    });
    expect(useWindowStore.getState().tilingRatios[KEY]).toBe(0.5);
    act(() => {
      window.dispatchEvent(pointerEvent('pointercancel', {}));
    });
    expect(useWindowStore.getState().tilingRatios[KEY]).toBe(0.5);
  });

  it('非主键不启动拖拽', () => {
    render(<Harness />);
    const el = screen.getByTestId('wb-divider');
    act(() => {
      apiRef.current!.onPointerDown({
        nativeEvent: pointerEvent('pointerdown', { clientX: 800, button: 2 }),
        currentTarget: el,
        pointerId: 1,
        clientX: 800,
        button: 2,
        preventDefault: () => {},
      } as unknown as React.PointerEvent);
    });
    expect(apiRef.current!.isDragging()).toBe(false);
  });

  it('getDesktopOffset 参与 clientX → 桌面坐标换算', () => {
    const OffsetHarness: React.FC = () => {
      const divider = useTilingDivider(LEFT_ID, RIGHT_ID, {
        getDesktopOffset: () => ({ x: 200, y: 0 }),
      });
      apiRef.current = divider;
      return <div data-testid="wb-divider-offset" onPointerDown={divider.onPointerDown} />;
    };
    render(<OffsetHarness />);
    const el = screen.getByTestId('wb-divider-offset');
    startDrag(el, 1000);
    act(() => {
      window.dispatchEvent(pointerEvent('pointermove', { clientX: 1160 }));
      flushRaf();
      window.dispatchEvent(pointerEvent('pointerup', { clientX: 1160 }));
    });
    // (1160 - 200) / 1600 = 0.6
    expect(useWindowStore.getState().tilingRatios[KEY]).toBe(0.6);
  });

  it('卸载时清理监听，后续 move 不再写 store', () => {
    const utils = render(<Harness />);
    const el = screen.getByTestId('wb-divider');
    startDrag(el, 800);
    utils.unmount();
    act(() => {
      window.dispatchEvent(pointerEvent('pointermove', { clientX: 1120 }));
      flushRaf();
    });
    expect(useWindowStore.getState().tilingRatios[KEY]).toBe(0.5);
  });

  it('双击中缝复位 50/50', () => {
    useWindowStore.getState().setTilingRatio(KEY, 0.7);
    render(<Harness />);
    const el = screen.getByTestId('wb-divider');

    clickDivider(el, 800, 1);
    expect(useWindowStore.getState().tilingRatios[KEY]).toBe(0.7);

    nowMs += 50;
    clickDivider(el, 800, 2);
    act(() => flushSettle());
    expect(useWindowStore.getState().tilingRatios[KEY]).toBe(0.5);
  });

  it('拖动态挂/摘 wb-tile-divider-active', () => {
    render(<Harness />);
    const el = screen.getByTestId('wb-divider');
    expect(el.classList.contains(TILING_DIVIDER_ACTIVE_CLASS)).toBe(false);

    startDrag(el, 800);
    expect(el.classList.contains(TILING_DIVIDER_ACTIVE_CLASS)).toBe(true);

    act(() => {
      window.dispatchEvent(pointerEvent('pointermove', { clientX: 900 }));
      flushRaf();
      window.dispatchEvent(pointerEvent('pointerup', { clientX: 900 }));
    });
    expect(el.classList.contains(TILING_DIVIDER_ACTIVE_CLASS)).toBe(false);
  });

  it('reduced-motion 下 settle 直接跳变', () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((q: string) => ({
        matches: String(q).includes('prefers-reduced-motion'),
        media: q,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      })),
    );
    resetPrefersReducedMotionCacheForTests();
    useWindowStore.getState().setTilingRatio(KEY, 0.7);
    render(<Harness />);
    const el = screen.getByTestId('wb-divider');
    clickDivider(el, 800, 1);
    nowMs += 50;
    clickDivider(el, 800, 2);
    // 无 settle rAF，立即 0.5
    expect(rafCallbacks.size).toBe(0);
    expect(useWindowStore.getState().tilingRatios[KEY]).toBe(0.5);
  });
});
