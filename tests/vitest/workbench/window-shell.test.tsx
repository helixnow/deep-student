import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  WindowShell,
  snapZoneToDisplayMode,
  type WindowShellPointerArgs,
  type WindowShellPointerHook,
} from '@/features/workbench/components/WindowShell';
import { useWindowStore } from '@/features/workbench/core/windowStore';
import type { Frame } from '@/features/workbench/core/types';
import {
  getActiveWorkbenchCursor,
  resetWorkbenchCursorForTests,
} from '@/features/workbench/hooks/useWorkbenchGestures';
import {
  WORKBENCH_NATIVE_SURFACE_LAYOUT_EVENT,
  type NativeSurfaceLayoutEventDetail,
} from '@/features/workbench/core/nativeSurfaceEvents';
import { openTestWindow, registerTestApp, resetWorkbenchStore } from './testUtils';

/**
 * P2 useWindowPointer 尚未交付——本地临时 stub（仅测试文件内，遵守文件归属规则）。
 * 按 types.ts 冻结契约 WindowPointerCallbacks 驱动 WindowShell 的提交/直写 DOM 路径。
 */
function makeStubPointer() {
  const captured: { args: WindowShellPointerArgs | null } = { args: null };
  const useStub: WindowShellPointerHook = (args) => {
    captured.args = args;
    return { onMovePointerDown: vi.fn(), onResizePointerDown: vi.fn() };
  };
  return { captured, useStub };
}

function renderShell(
  windowId: string,
  props: Partial<React.ComponentProps<typeof WindowShell>> = {},
) {
  return render(
    <div style={{ position: 'relative', width: 1600, height: 900 }}>
      <WindowShell windowId={windowId} {...props} />
    </div>,
  );
}

const getWinEl = (id: string) =>
  document.querySelector(`[data-wb-window][data-window-id="${id}"]`) as HTMLElement;

describe('WindowShell 隔离渲染（Storybook 式测试页 DoD）', () => {
  beforeEach(() => {
    resetWorkbenchStore();
    registerTestApp();
    resetWorkbenchCursorForTests();
  });

  afterEach(() => {
    resetWorkbenchCursorForTests();
  });

  it('独立渲染完整窗口：chrome + 内容 + 缩放柄 + 类名契约', async () => {
    const id = openTestWindow({ title: '我的窗口' });
    renderShell(id);

    const el = getWinEl(id);
    expect(el).toBeInTheDocument();
    expect(el.className).toContain('wb-window');
    expect(el.className).toContain('wb-window-focused');
    // O9 编排为唯一开窗动画源；壳侧不再挂旧 wb-anim-open
    expect(el.className).not.toContain('wb-anim-open');
    expect(screen.getByText('我的窗口')).toBeInTheDocument();
    await screen.findByTestId('app-content');
    expect(document.querySelectorAll('[data-wb-resize]')).toHaveLength(8);
    // 静止与拖拽统一：绝对定位 + left/top 落位
    expect(el.style.position).toBe('absolute');
    expect(el.style.left).toMatch(/px$/);
    expect(el.style.top).toMatch(/px$/);
    expect(el.style.transform).toBe('');
    // 缩放柄 CSS 类化（角 12px 命中区由 wb-shell-rz-* 提供）
    expect(document.querySelector('.wb-shell-rz-se')).toBeInTheDocument();
  });

  it('非焦点窗口为 wb-window-idle，pointerdown 任意处夺焦', async () => {
    const a = openTestWindow({ title: 'A' });
    const b = openTestWindow({ title: 'B' });
    render(
      <div style={{ position: 'relative' }}>
        <WindowShell windowId={a} />
        <WindowShell windowId={b} />
      </div>,
    );

    expect(getWinEl(a).className).toContain('wb-window-idle');
    expect(getWinEl(b).className).toContain('wb-window-focused');

    fireEvent.pointerDown(getWinEl(a));
    // 按下先抬 zIndex；阴影档（focused class）下一帧再切，避免与拖拽首帧叠卡
    expect(Number(getWinEl(a).style.zIndex)).toBeGreaterThan(Number(getWinEl(b).style.zIndex || 0));
    await act(async () => {
      await Promise.resolve();
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
    });
    const state = useWindowStore.getState();
    expect(state.focusStack[state.focusStack.length - 1]).toBe(a);
    expect(getWinEl(a).className).toContain('wb-window-focused');
    expect(getWinEl(b).className).toContain('wb-window-idle');
  });

  it('根元素展开 getWindowA11yProps（role=dialog + data-wb-a11y-window）', () => {
    const id = openTestWindow({ title: '高数笔记' });
    renderShell(id);
    const el = getWinEl(id);
    expect(el.getAttribute('role')).toBe('dialog');
    expect(el.getAttribute('data-wb-a11y-window')).toBe('true');
    expect(el.getAttribute('aria-label')).toBeTruthy();
    expect(el.tabIndex).toBe(-1);
    expect(el.hasAttribute('aria-modal')).toBe(false);
  });
});

describe('WindowShell 三键 / 双击 / 平铺菜单', () => {
  beforeEach(() => {
    resetWorkbenchStore();
    registerTestApp();
    resetWorkbenchCursorForTests();
  });

  afterEach(() => {
    resetWorkbenchCursorForTests();
  });

  it('⌥+绿灯 maximize toggle，恢复语义（restoreFrame 往返）', () => {
    const id = openTestWindow();
    const original = { ...useWindowStore.getState().windows[id].frame };
    renderShell(id);

    // 绿灯默认 = 沉浸模式；⌥+点击走传统 zoom（maximize toggle）
    const zoom = screen.getByRole('button', { name: '进入沉浸模式' });
    fireEvent.click(zoom, { altKey: true });
    let win = useWindowStore.getState().windows[id];
    expect(win.displayMode).toBe('maximized');
    expect(win.restoreFrame).toEqual(original);
    // maximized 时缩放柄禁用
    expect(document.querySelectorAll('[data-wb-resize]')).toHaveLength(0);
    // maximized 占满桌面（margin 0）
    const el = getWinEl(id);
    expect(el.style.width).toBe('1600px');
    expect(el.style.height).toBe('900px');
    expect(el.style.left).toBe('0px');
    expect(el.style.top).toBe('0px');

    fireEvent.click(zoom, { altKey: true });
    win = useWindowStore.getState().windows[id];
    expect(win.displayMode).toBe('floating');
    expect(win.frame).toEqual(original);
    expect(win.restoreFrame).toBeNull();
  });

  it.each(['tiled-right', 'maximized', 'move', 'resize'] as const)(
    '外部恢复后、下一帧前发生 %s，不得写回旧浮窗位置和尺寸',
    (change) => {
      const id = openTestWindow();
      const store = useWindowStore.getState();
      store.setDisplayMode(id, 'tiled-left');
      renderShell(id);
      const el = getWinEl(id);
      const frames: FrameRequestCallback[] = [];
      const request = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => frames.push(cb));
      try {
        act(() => store.setDisplayMode(id, 'floating'));
        act(() => {
          if (change === 'move') store.moveWindow(id, { x: 77, y: 83, w: 520, h: 370 });
          else if (change === 'resize') store.setDesktopSize({ w: 620, h: 330 });
          else store.setDisplayMode(id, change);
        });
        const bounds = () => [el.style.left, el.style.top, el.style.width, el.style.height];
        const next = bounds();
        act(() => { for (const cb of frames.splice(0)) cb(performance.now()); });
        expect(bounds()).toEqual(next);
      } finally {
        request.mockRestore();
      }
    },
  );

  it('恢复动画期间再次平铺会立即归还原生表面并清理 transform-origin', () => {
    const id = openTestWindow();
    renderShell(id);
    const el = getWinEl(id);
    const origin = el.style.transformOrigin;
    const cancel = vi.fn();
    el.animate = vi.fn(() => Object.assign(new EventTarget(), { cancel })) as unknown as typeof el.animate;
    const zoom = screen.getByRole('button', { name: '进入沉浸模式' });
    fireEvent.click(zoom, { altKey: true });
    fireEvent.click(zoom, { altKey: true });
    expect(el.animate).toHaveBeenCalledOnce();
    act(() => useWindowStore.getState().setDisplayMode(id, 'tiled-right'));
    expect(cancel).toHaveBeenCalledOnce();
    expect(el.style.transformOrigin).toBe(origin);
  });

  it('连续 restore FLIP 的延迟 cancel 不会提前恢复后继动画的原生表面', () => {
    const originalAnimate = HTMLElement.prototype.animate;
    const animations: EventTarget[] = [];
    const nativeSurfaceEvents: NativeSurfaceLayoutEventDetail[] = [];
    const onNativeSurfaceLayout = (event: Event) => {
      nativeSurfaceEvents.push(
        (event as CustomEvent<NativeSurfaceLayoutEventDetail>).detail,
      );
    };

    HTMLElement.prototype.animate = vi.fn(function () {
      const animation = Object.assign(new EventTarget(), { cancel: vi.fn() });
      animations.push(animation);
      return animation as unknown as Animation;
    }) as unknown as typeof HTMLElement.prototype.animate;
    window.addEventListener(WORKBENCH_NATIVE_SURFACE_LAYOUT_EVENT, onNativeSurfaceLayout);

    try {
      const id = openTestWindow();
      renderShell(id);
      // ⌥+绿灯 = 传统 zoom（默认点击是沉浸模式 toggle）
      const zoom = screen.getByRole('button', { name: '进入沉浸模式' });
      const el = getWinEl(id);

      fireEvent.click(zoom, { altKey: true }); // floating -> maximized
      fireEvent.click(zoom, { altKey: true }); // maximized -> floating: animation A
      expect(animations).toHaveLength(1);
      expect(el.style.transformOrigin).toBe('0 0');

      fireEvent.click(zoom, { altKey: true }); // floating -> maximized
      fireEvent.click(zoom, { altKey: true }); // maximized -> floating: cancel A, then animation B
      expect(animations).toHaveLength(2);

      const allSurfacePhases = () =>
        nativeSurfaceEvents
          .filter((detail) => detail.scope === 'all')
          .map((detail) => detail.phase);
      expect(allSurfacePhases()).toEqual(['suspend', 'resume', 'suspend']);

      // 浏览器可能在新动画已启动后才派发旧动画的 cancel；旧 cleanup 必须 no-op。
      act(() => {
        animations[0].dispatchEvent(new Event('cancel'));
      });
      expect(allSurfacePhases()).toEqual(['suspend', 'resume', 'suspend']);
      expect(el.style.transformOrigin).toBe('0 0');

      act(() => {
        animations[1].dispatchEvent(new Event('finish'));
      });
      expect(allSurfacePhases()).toEqual(['suspend', 'resume', 'suspend', 'resume']);
      expect(el.style.transformOrigin).toBe('');
    } finally {
      HTMLElement.prototype.animate = originalAnimate;
      window.removeEventListener(WORKBENCH_NATIVE_SURFACE_LAYOUT_EVENT, onNativeSurfaceLayout);
    }
  });

  it('双击标题栏 = maximize toggle', () => {
    const id = openTestWindow();
    const { container } = renderShell(id);
    const bar = container.querySelector('[data-wb-titlebar]')!;
    fireEvent.doubleClick(bar);
    expect(useWindowStore.getState().windows[id].displayMode).toBe('maximized');
    fireEvent.doubleClick(bar);
    expect(useWindowStore.getState().windows[id].displayMode).toBe('floating');
  });

  it('最小化键：经 requestMinimizeAnimated → genie 结束后壳隐藏', async () => {
    const id = openTestWindow();
    renderShell(id);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '最小化窗口' }));
    });
    expect(useWindowStore.getState().windows[id].minimized).toBe(false);
    expect(useWindowStore.getState().transientPhases?.[id]).toBe('minimizing');
    const el = getWinEl(id);
    await act(async () => {
      fireEvent.animationEnd(el);
    });
    expect(useWindowStore.getState().windows[id].minimized).toBe(true);
    expect(el.style.visibility).toBe('hidden');
    // O9 genie 为唯一最小化动画源；壳侧不再挂旧 wb-anim-minimize
    expect(el.className).not.toContain('wb-anim-minimize');
    expect(el.getAttribute('aria-hidden')).toBe('true');
  });

  it('关闭键走 requestCloseAnimated：canClose=false 拦截', async () => {
    registerTestApp('test-app-block', { canClose: () => false });
    const id = openTestWindow({ typeId: 'test-app-block' });
    renderShell(id);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '关闭窗口' }));
    });
    expect(useWindowStore.getState().windows[id]).toBeDefined();
    expect(getWinEl(id)).toBeInTheDocument();
  });

  it('关闭键：canClose 通过后经 pop-out 收尾销毁', async () => {
    registerTestApp('test-app-ok', { canClose: () => true });
    const id = openTestWindow({ typeId: 'test-app-ok' });
    renderShell(id);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '关闭窗口' }));
    });
    expect(useWindowStore.getState().windows[id]).toBeDefined();
    expect(useWindowStore.getState().transientPhases?.[id]).toBe('closing');
    const el = getWinEl(id);
    await act(async () => {
      fireEvent.animationEnd(el);
    });
    expect(useWindowStore.getState().windows[id]).toBeUndefined();
    expect(getWinEl(id)).toBeNull();
  });

  it('平铺菜单选择左半屏 → computeTiledFrame 几何（1600×900, margin 8）', () => {
    const id = openTestWindow();
    renderShell(id);
    // 键盘打开菜单（绿灯 ArrowDown）
    fireEvent.keyDown(screen.getByRole('button', { name: '进入沉浸模式' }), { key: 'ArrowDown' });
    fireEvent.click(screen.getByRole('menuitem', { name: '平铺到左半屏' }));

    expect(useWindowStore.getState().windows[id].displayMode).toBe('tiled-left');
    const el = getWinEl(id);
    // halfW=800 → w=800-12=788, h=900-16=884, x=y=8；静止 left/top
    expect(el.style.left).toBe('8px');
    expect(el.style.top).toBe('8px');
    expect(el.style.width).toBe('788px');
    expect(el.style.height).toBe('884px');
    expect(el.style.transform).toBe('');
    expect(el.dataset.displayMode).toBe('tiled-left');
  });

  it('平铺菜单「居中」保持尺寸居中摆放', () => {
    const id = openTestWindow();
    renderShell(id);
    fireEvent.keyDown(screen.getByRole('button', { name: '进入沉浸模式' }), { key: 'ArrowDown' });
    fireEvent.click(screen.getByRole('menuitem', { name: '居中' }));

    const win = useWindowStore.getState().windows[id];
    expect(win.displayMode).toBe('floating');
    expect(win.frame).toEqual({ x: 480, y: 210, w: 640, h: 480 });
  });

  it('平铺菜单「恢复」回到 floating 原尺寸', () => {
    const id = openTestWindow();
    const original = { ...useWindowStore.getState().windows[id].frame };
    renderShell(id);
    fireEvent.keyDown(screen.getByRole('button', { name: '进入沉浸模式' }), { key: 'ArrowDown' });
    fireEvent.click(screen.getByRole('menuitem', { name: '平铺到右下角' }));
    expect(useWindowStore.getState().windows[id].displayMode).toBe('tiled-br');

    // 绿灯默认标签不随平铺态变化（⌥ 语义才切「还原窗口」）
    fireEvent.keyDown(screen.getByRole('button', { name: '进入沉浸模式' }), { key: 'ArrowDown' });
    fireEvent.click(screen.getByRole('menuitem', { name: '恢复原尺寸' }));
    const win = useWindowStore.getState().windows[id];
    expect(win.displayMode).toBe('floating');
    expect(win.frame).toEqual(original);
  });
});

describe('WindowShell 指针契约（stub 驱动 WindowPointerCallbacks）', () => {
  beforeEach(() => {
    resetWorkbenchStore();
    registerTestApp();
    resetWorkbenchCursorForTests();
  });

  afterEach(() => {
    resetWorkbenchCursorForTests();
  });

  it.each(['move', 'resize'])('combines a background %s and focus into a single reversible publication', async kind => {
    const id = openTestWindow();
    const other = openTestWindow();
    const { captured, useStub } = makeStubPointer();
    renderShell(id, { usePointer: useStub });
    const el = getWinEl(id);
    const before = useWindowStore.getState();
    const start = before.windows[id].frame;
    const target = kind === 'move' ? { ...start, x: 304 } : { ...start, w: 810 };
    const changed = vi.fn();
    const unsubscribe = useWindowStore.subscribe((s, prev) => {
      if (s.windows !== prev.windows || s.focusStack !== prev.focusStack) changed();
    });
    try {
      act(() => {
        if (kind === 'resize') {
          fireEvent(el.querySelector('[data-wb-resize="se"]')!,
            new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
        } else {
          fireEvent.pointerDown(el);
          captured.args!.onDragStateChange!(true);
        }
        captured.args!.callbacks.onFrameChange(target);
      });
      expect(before.windows).toBe(useWindowStore.getState().windows);
      expect(useWindowStore.getState().focusStack.at(-1)).toBe(other);
      if (kind === 'resize') expect(el.style.width).toBe('810px');
      else expect(el.style.transform).toContain('translate3d');
      expect(changed).not.toHaveBeenCalled();
      await act(async () => {
        captured.args!.callbacks.onCommit(target, null);
        captured.args!.onDragStateChange!(false);
      });
      expect(changed).toHaveBeenCalledTimes(1);
      expect(useWindowStore.getState().windows[id].frame).toEqual(target);
      expect(useWindowStore.getState().focusStack.at(-1)).toBe(id);
      act(() => { expect(before.undoLayout()).toBe(true); });
      expect(useWindowStore.getState().windows).toBe(before.windows);
      expect(useWindowStore.getState().focusStack.at(-1)).toBe(other);
    } finally {
      unsubscribe();
    }
  });

  it('defers focus across the microtask checkpoint before native title-bar handling', async () => {
    const id = openTestWindow();
    openTestWindow();
    const { captured, useStub } = makeStubPointer();
    renderShell(id, { usePointer: useStub });
    const before = useWindowStore.getState();
    const bar = getWinEl(id).querySelector('[data-wb-titlebar]')!;
    await act(async () => {
      fireEvent(bar, new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
      await Promise.resolve();
      expect(useWindowStore.getState().windows).toBe(before.windows);
      captured.args!.onDragStateChange!(true);
      captured.args!.onMoveCancelled!();
      captured.args!.onDragStateChange!(false);
    });
    await act(async () => { await new Promise<void>(r => requestAnimationFrame(() => r())); });
    expect(useWindowStore.getState().windows).toBe(before.windows);
  });

  it('cancels a background resize without publishing the preview or deferred focus', async () => {
    const id = openTestWindow();
    openTestWindow();
    renderShell(id);
    const el = getWinEl(id);
    const before = useWindowStore.getState();
    const handle = el.querySelector('[data-wb-resize="se"]')!;
    fireEvent(handle, new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 600 }));
    expect(el.classList.contains('wb-shell-resizing')).toBe(true);
    fireEvent(window, new MouseEvent('pointermove', { clientX: 760 }));
    await act(async () => { await new Promise<void>(r => requestAnimationFrame(() => r())); });
    expect(el.style.width).not.toBe(`${before.windows[id].frame.w}px`);
    fireEvent.keyDown(window, { key: 'Escape' });
    await act(async () => { await Promise.resolve(); });
    expect(el.style.width).toBe(`${before.windows[id].frame.w}px`);
    expect(el.style.zIndex).toBe(String(before.windows[id].zIndex));
    expect(useWindowStore.getState().windows).toBe(before.windows);
    expect(before.undoLayout()).toBe(false);
  });

  it('discards a stale drop if the same window was moved while previewing', () => {
    const id = openTestWindow();
    const { captured, useStub } = makeStubPointer();
    renderShell(id, { usePointer: useStub });
    const store = useWindowStore.getState();
    const preview = { ...store.windows[id].frame, x: 200 };
    const latest = { ...preview, x: 320 };
    act(() => {
      captured.args!.onDragStateChange!(true);
      captured.args!.callbacks.onFrameChange(preview);
      store.moveWindow(id, latest);
      captured.args!.callbacks.onCommit(preview, null);
      captured.args!.onDragStateChange!(false);
    });
    expect(getWinEl(id).style.left).toBe('320px');
    expect(useWindowStore.getState().windows[id].frame).toEqual(latest);
    act(() => { expect(store.undoLayout()).toBe(true); });
    expect(useWindowStore.getState().windows).toBe(store.windows);
  });

  it('onFrameChange 直接写 DOM，不进 store（60fps 纪律）', () => {
    const { captured, useStub } = makeStubPointer();
    const id = openTestWindow();
    const before = { ...useWindowStore.getState().windows[id].frame };
    renderShell(id, { usePointer: useStub });

    // 无手势会话：按静止契约写 left/top
    act(() => {
      captured.args!.callbacks.onFrameChange({ x: 5, y: 6, w: 400, h: 300 });
    });
    const el = getWinEl(id);
    expect(el.style.left).toBe('5px');
    expect(el.style.top).toBe('6px');
    expect(el.style.width).toBe('400px');
    expect(el.style.transform).toBe('');
    // store 未被拖动过程污染
    expect(useWindowStore.getState().windows[id].frame).toEqual(before);
  });

  it('拖拽会话：wb-shell-dragging + 锚点 left/top + translate3d 跟手；结束折回 left/top，store 落位', async () => {
    const { captured, useStub } = makeStubPointer();
    const id = openTestWindow();
    const start = { ...useWindowStore.getState().windows[id].frame };
    renderShell(id, { usePointer: useStub });
    const el = getWinEl(id);

    act(() => {
      captured.args!.onDragStateChange!(true);
    });
    expect(el.classList.contains('wb-shell-dragging')).toBe(true);
    // 光标盾故意延后一帧，避免与 pointerdown 首帧的合成层提升抢布局。
    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
    expect(getActiveWorkbenchCursor()).toBe('grabbing');

    act(() => {
      captured.args!.callbacks.onFrameChange({ x: 40, y: 50, w: start.w, h: start.h });
    });
    // move：锚定起始 left/top，位移走 translate3d（合成层跟手）
    expect(el.style.left).toBe(`${start.x}px`);
    expect(el.style.top).toBe(`${start.y}px`);
    expect(el.style.transform).toBe(
      `translate3d(${40 - start.x}px, ${50 - start.y}px, 0)`,
    );
    // store 仍未污染
    expect(useWindowStore.getState().windows[id].frame).toEqual(start);

    act(() => {
      captured.args!.onDragStateChange!(false);
      captured.args!.callbacks.onCommit({ x: 40, y: 50, w: start.w, h: start.h }, null);
    });
    expect(el.classList.contains('wb-shell-dragging')).toBe(false);
    expect(el.style.left).toBe('40px');
    expect(el.style.top).toBe('50px');
    expect(el.style.transform).toBe('');
    expect(getActiveWorkbenchCursor()).toBeNull();
    expect(useWindowStore.getState().windows[id].frame).toEqual({
      x: 40,
      y: 50,
      w: start.w,
      h: start.h,
    });
  });

  it('onCommit(frame, null) 提交浮动位置到 store', () => {
    const { captured, useStub } = makeStubPointer();
    const id = openTestWindow();
    renderShell(id, { usePointer: useStub });

    const target: Frame = { x: 100, y: 110, w: 420, h: 320 };
    act(() => {
      captured.args!.callbacks.onCommit(target, null);
    });
    expect(useWindowStore.getState().windows[id].frame).toEqual(target);
    expect(useWindowStore.getState().windows[id].displayMode).toBe('floating');
  });

  it('onCommit 命中吸附区 → setDisplayMode（zone 映射）', () => {
    const { captured, useStub } = makeStubPointer();
    const id = openTestWindow();
    renderShell(id, { usePointer: useStub });

    act(() => {
      captured.args!.callbacks.onCommit({ x: 0, y: 0, w: 1, h: 1 }, 'left');
    });
    expect(useWindowStore.getState().windows[id].displayMode).toBe('tiled-left');
  });

  it('onSnapZoneChange 上抛给 Desktop 层（SnapPreview 接线点）', () => {
    const { captured, useStub } = makeStubPointer();
    const onSnapZoneChange = vi.fn();
    const id = openTestWindow();
    renderShell(id, { usePointer: useStub, onSnapZoneChange });

    act(() => {
      captured.args!.callbacks.onSnapZoneChange('tr');
    });
    expect(onSnapZoneChange).toHaveBeenCalledWith(id, 'tr');
  });

  it('拖动会话中内容层 pointer-events:none（DOM 直写，0 React state）', () => {
    const { captured, useStub } = makeStubPointer();
    const id = openTestWindow();
    const { container } = renderShell(id, { usePointer: useStub });
    const content = container.querySelector('[data-wb-window-content]') as HTMLElement;

    expect(content.style.pointerEvents).toBe('');
    act(() => {
      captured.args!.onDragStateChange!(true);
    });
    expect(content.style.pointerEvents).toBe('none');
    act(() => {
      captured.args!.onDragStateChange!(false);
    });
    expect(content.style.pointerEvents).toBe('');
  });

  it('keeps controls reachable after parking a window across the left edge', () => {
    const id = openTestWindow();
    renderShell(id);
    const el = getWinEl(id);
    const title = el.querySelector<HTMLElement>('[data-wb-titlebar]')!;
    const store = useWindowStore.getState();
    act(() => store.moveWindow(id, { x: -160, y: 40, w: 600, h: 400 }));
    expect(el.style.left).toBe('-160px');
    expect(title.style.marginLeft).toBe('160px');
    act(() => store.setDisplayMode(id, 'tiled-right'));
    expect(title.style.marginLeft).toBe('');
  });

  it('snapZoneToDisplayMode 映射表完整', () => {
    expect(snapZoneToDisplayMode('left')).toBe('tiled-left');
    expect(snapZoneToDisplayMode('right')).toBe('tiled-right');
    expect(snapZoneToDisplayMode('tl')).toBe('tiled-tl');
    expect(snapZoneToDisplayMode('tr')).toBe('tiled-tr');
    expect(snapZoneToDisplayMode('bl')).toBe('tiled-bl');
    expect(snapZoneToDisplayMode('br')).toBe('tiled-br');
    expect(snapZoneToDisplayMode('top-maximize')).toBe('maximized');
  });

  it('平铺窗 tear-out 后又放回同侧吸附区时 DOM 恢复平铺几何而非卡在浮动尺寸', () => {
    const { captured, useStub } = makeStubPointer();
    const id = openTestWindow();
    act(() => {
      useWindowStore.getState().setDisplayMode(id, 'tiled-left');
    });
    renderShell(id, { usePointer: useStub, tileMargin: 8 });
    const el = getWinEl(id);
    expect(el.style.width).toBe('788px');
    expect(el.style.height).toBe('884px');

    act(() => {
      captured.args!.onDragStateChange!(true);
      captured.args!.onMoveArmed!({ x: 300, y: 20 });
    });
    // tear-out 后 DOM 已切到较小浮动尺寸
    expect(el.style.width).not.toBe('788px');

    act(() => {
      captured.args!.onDragStateChange!(false);
      captured.args!.callbacks.onCommit({ x: 40, y: 30, w: 600, h: 400 }, 'left');
    });

    expect(useWindowStore.getState().windows[id].displayMode).toBe('tiled-left');
    expect(el.style.left).toBe('8px');
    expect(el.style.top).toBe('8px');
    expect(el.style.width).toBe('788px');
    expect(el.style.height).toBe('884px');
    expect(el.className).toContain('wb-window-tiled');
  });
});
