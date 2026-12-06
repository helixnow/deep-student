/**
 * useNodeHeightObserver — 单一共享 ResizeObserver + WeakMap 路由 + 卸载清理
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import type { RefObject } from 'react';
import { useNodeHeightObserver } from '../../components/mindmap/nodes/useNodeHeightObserver';

interface MockROInstance {
  callback: ResizeObserverCallback;
  observed: Set<Element>;
  observe: ReturnType<typeof vi.fn>;
  unobserve: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
}

function makeElementWithHeight(initialHeight: number): {
  el: HTMLDivElement;
  setHeight: (h: number) => void;
} {
  let height = initialHeight;
  const el = document.createElement('div');
  Object.defineProperty(el, 'offsetHeight', {
    configurable: true,
    get: () => height,
  });
  return {
    el,
    setHeight: (h: number) => {
      height = h;
    },
  };
}

describe('useNodeHeightObserver (shared ResizeObserver)', () => {
  let instances: MockROInstance[];

  beforeEach(() => {
    instances = [];
    class MockResizeObserver implements ResizeObserver {
      callback: ResizeObserverCallback;
      observed = new Set<Element>();
      observe = vi.fn((target: Element) => {
        this.observed.add(target);
      });
      unobserve = vi.fn((target: Element) => {
        this.observed.delete(target);
      });
      disconnect = vi.fn(() => {
        this.observed.clear();
      });

      constructor(cb: ResizeObserverCallback) {
        this.callback = cb;
        instances.push(this);
      }
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('shares a single ResizeObserver across multiple nodes and routes updates via WeakMap', () => {
    const a = makeElementWithHeight(40);
    const b = makeElementWithHeight(56);
    const refA: RefObject<HTMLElement> = { current: a.el };
    const refB: RefObject<HTMLElement> = { current: b.el };
    const setHeightA = vi.fn();
    const setHeightB = vi.fn();

    const hookA = renderHook(() => useNodeHeightObserver(refA, 'node_a', setHeightA, true));
    const hookB = renderHook(() => useNodeHeightObserver(refB, 'node_b', setHeightB, true));

    // 多个节点严格复用同一个 ResizeObserver 实例，且挂载期不触发同步 offsetHeight 回流
    expect(instances).toHaveLength(1);
    const ro = instances[0];
    expect(ro.observed.has(a.el)).toBe(true);
    expect(ro.observed.has(b.el)).toBe(true);
    expect(setHeightA).not.toHaveBeenCalled();
    expect(setHeightB).not.toHaveBeenCalled();

    // 首次 ResizeObserver 批量回调（borderBoxSize 优先）上报基准高度
    ro.callback(
      [
        { target: a.el, borderBoxSize: [{ blockSize: 40, inlineSize: 120 }] } as unknown as ResizeObserverEntry,
        { target: b.el, borderBoxSize: [{ blockSize: 56, inlineSize: 140 }] } as unknown as ResizeObserverEntry,
      ],
      ro as unknown as ResizeObserver,
    );
    expect(setHeightA).toHaveBeenCalledTimes(1);
    expect(setHeightA).toHaveBeenLastCalledWith('node_a', 40);
    expect(setHeightB).toHaveBeenCalledTimes(1);
    expect(setHeightB).toHaveBeenLastCalledWith('node_b', 56);

    // 同值回流被去重拦截
    ro.callback(
      [{ target: a.el, borderBoxSize: [{ blockSize: 40, inlineSize: 120 }] } as unknown as ResizeObserverEntry],
      ro as unknown as ResizeObserver,
    );
    expect(setHeightA).toHaveBeenCalledTimes(1);

    // 高度变化时精准路由到各自节点回调（无 borderBoxSize 时回退 offsetHeight）
    a.setHeight(72);
    b.setHeight(96);
    ro.callback(
      [
        { target: a.el } as unknown as ResizeObserverEntry,
        { target: b.el } as unknown as ResizeObserverEntry,
      ],
      ro as unknown as ResizeObserver,
    );
    expect(setHeightA).toHaveBeenCalledTimes(2);
    expect(setHeightA).toHaveBeenLastCalledWith('node_a', 72);
    expect(setHeightB).toHaveBeenCalledTimes(2);
    expect(setHeightB).toHaveBeenLastCalledWith('node_b', 96);

    // 卸载节点 A：仅 unobserve(a.el)，共享观察器仍为 B 保持活跃
    hookA.unmount();
    expect(ro.unobserve).toHaveBeenCalledWith(a.el);
    expect(ro.disconnect).not.toHaveBeenCalled();

    // A 已卸载，即便残留 entry 到达也不再触发回调
    a.setHeight(120);
    ro.callback(
      [{ target: a.el } as unknown as ResizeObserverEntry],
      ro as unknown as ResizeObserver,
    );
    expect(setHeightA).toHaveBeenCalledTimes(2);

    // 卸载最后一个节点 B：unobserve + disconnect 释放共享观察器
    hookB.unmount();
    expect(ro.unobserve).toHaveBeenCalledWith(b.el);
    expect(ro.disconnect).toHaveBeenCalledTimes(1);
  });

  it('falls back to offsetHeight when ResizeObserver is unavailable', () => {
    vi.stubGlobal('ResizeObserver', undefined);
    const a = makeElementWithHeight(48);
    const refA: RefObject<HTMLElement> = { current: a.el };
    const setHeight = vi.fn();

    renderHook(() => useNodeHeightObserver(refA, 'node_fallback', setHeight, true));

    expect(setHeight).toHaveBeenCalledTimes(1);
    expect(setHeight).toHaveBeenLastCalledWith('node_fallback', 48);
  });

  it('skips observation and reporting when disabled', () => {
    const a = makeElementWithHeight(44);
    const refA: RefObject<HTMLElement> = { current: a.el };
    const setHeight = vi.fn();

    renderHook(() => useNodeHeightObserver(refA, 'node_disabled', setHeight, false));

    expect(instances).toHaveLength(0);
    expect(setHeight).not.toHaveBeenCalled();
  });

  it('avoids synchronous offsetWidth reflow and removeProperty on initial non-editing mount, and restores width lock lifecycle on edit toggle', () => {
    const el = document.createElement('div');
    let offsetWidthReads = 0;
    let currentWidth = 148;
    Object.defineProperty(el, 'offsetWidth', {
      configurable: true,
      get: () => {
        offsetWidthReads += 1;
        return currentWidth;
      },
    });
    const removePropSpy = vi.spyOn(el.style, 'removeProperty');
    const ref: RefObject<HTMLElement> = { current: el };
    const setHeight = vi.fn();

    const { rerender } = renderHook(
      ({ editing }) => useNodeHeightObserver(ref, 'node_edit_guard', setHeight, true, editing),
      { initialProps: { editing: false } },
    );

    // 初始非编辑挂载：0 次同步 offsetWidth 读取、0 次 removeProperty
    expect(offsetWidthReads).toBe(0);
    expect(removePropSpy).not.toHaveBeenCalled();

    // ResizeObserver 异步批量回调填充展示宽度（仍 0 次 offsetWidth 读取）
    const ro = instances[0];
    ro.callback(
      [{ target: el, borderBoxSize: [{ blockSize: 36, inlineSize: 148 }] } as unknown as ResizeObserverEntry],
      ro as unknown as ResizeObserver,
    );
    expect(offsetWidthReads).toBe(0);

    // 进入编辑态：直接使用缓存的 lastDisplayWidthRef 锁定 --mm-edit-min-width，无需强制回流
    rerender({ editing: true });
    expect(el.style.getPropertyValue('--mm-edit-min-width')).toBe('148px');
    expect(offsetWidthReads).toBe(0);

    // 退出编辑态：清除 --mm-edit-min-width 并同步回采最新宽度
    currentWidth = 180;
    rerender({ editing: false });
    expect(removePropSpy).toHaveBeenCalledWith('--mm-edit-min-width');
    expect(el.style.getPropertyValue('--mm-edit-min-width')).toBe('');
    expect(offsetWidthReads).toBe(1);
  });

  it('skips redundant initial store writeback when measured height matches .react-flow__node layout height (<= 2px), preventing pan relayout storms', () => {
    const wrapper = document.createElement('div');
    wrapper.className = 'react-flow__node';
    wrapper.style.height = '36px';

    const nodeEl = document.createElement('div');
    wrapper.appendChild(nodeEl);

    const ref: RefObject<HTMLElement> = { current: nodeEl };
    const setHeight = vi.fn();

    renderHook(() => useNodeHeightObserver(ref, 'node_pan_mount', setHeight, true, false));
    const ro = instances[0];

    // 视口平移首次挂载普通节点：实测 36px（及 37px 亚像素取整）与布局赋予的 36px 误差 <= 2px → 跳过回写
    ro.callback(
      [{ target: nodeEl, borderBoxSize: [{ blockSize: 37, inlineSize: 120 }] } as unknown as ResizeObserverEntry],
      ro as unknown as ResizeObserver,
    );
    expect(setHeight).not.toHaveBeenCalled();

    // 后续节点内容真实撑高（如换行/图片加载至 68px）→ 正常上报
    ro.callback(
      [{ target: nodeEl, borderBoxSize: [{ blockSize: 68, inlineSize: 120 }] } as unknown as ResizeObserverEntry],
      ro as unknown as ResizeObserver,
    );
    expect(setHeight).toHaveBeenCalledTimes(1);
    expect(setHeight).toHaveBeenLastCalledWith('node_pan_mount', 68);

    // 随后节点内容删短回缩回 36px → 因 lastHeightRef 已为 68，仍正常上报回缩
    ro.callback(
      [{ target: nodeEl, borderBoxSize: [{ blockSize: 36, inlineSize: 120 }] } as unknown as ResizeObserverEntry],
      ro as unknown as ResizeObserver,
    );
    expect(setHeight).toHaveBeenCalledTimes(2);
    expect(setHeight).toHaveBeenLastCalledWith('node_pan_mount', 36);
  });

  it('reports immediately on initial mount inside .react-flow__node when real height exceeds expected height by > 2px', () => {
    const wrapper = document.createElement('div');
    wrapper.className = 'react-flow__node';
    wrapper.style.height = '34px';
    const nodeEl = document.createElement('div');
    wrapper.appendChild(nodeEl);

    const ref: RefObject<HTMLElement> = { current: nodeEl };
    const setHeight = vi.fn();

    renderHook(() => useNodeHeightObserver(ref, 'node_tall_mount', setHeight, true, false));
    const ro = instances[0];

    ro.callback(
      [{ target: nodeEl, borderBoxSize: [{ blockSize: 64, inlineSize: 220 }] } as unknown as ResizeObserverEntry],
      ro as unknown as ResizeObserver,
    );
    expect(setHeight).toHaveBeenCalledTimes(1);
    expect(setHeight).toHaveBeenLastCalledWith('node_tall_mount', 64);
  });
});
