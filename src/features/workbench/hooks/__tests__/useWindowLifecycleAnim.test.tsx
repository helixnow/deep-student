import React from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WindowShell } from '../../components/WindowShell';
import { registerTestApp } from '../../core/__tests__/testUtils';
import { resetWindowStoreForTests, useWindowStore } from '../../core/windowStore';
import { workbenchBus } from '../../core/workbenchBus';
import { resetShowDesktopStashForTests, toggleShowDesktop } from '../showDesktop';
import { requestMinimizeAnimated } from '../useWindowLifecycleAnim';

const typeId = 'window-lifecycle-test';
const launch = (instanceKey: string) => workbenchBus.launch({ typeId, instanceKey, reason: 'dock' })!;
const store = useWindowStore.getState;
const receive = vi.fn();

registerTestApp(typeId, {
  minSize: { w: 320, h: 240 },
  render: React.lazy(async () => ({ default: () => <input aria-label="Draft" /> })),
  onActivation: receive,
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  resetWindowStoreForTests({ w: 1440, h: 900 });
  resetShowDesktopStashForTests();
  receive.mockReset();
  workbenchBus.setEnabled(true);
});

afterEach(() => {
  cleanup();
  workbenchBus.setEnabled(false);
  vi.useRealTimers();
});

async function startClosing(id: string) {
  const { container } = render(<WindowShell windowId={id} />);
  const shell = container.querySelector<HTMLElement>('[data-wb-window-id]')!;
  await act(async () => {});
  fireEvent.change(shell.querySelector('input')!, { target: { value: 'Draft 草稿' } });
  await act(async () => {
    fireEvent.click(shell.querySelector('.wb-traffic-close')!);
  });
  expect(shell).toHaveAttribute('data-wb-lifec', 'closing');
  return shell;
}

describe('窗口退场被打断', () => {
  it('激活冻结窗口先唤醒应用再投递，保留准确的目标实例', async () => {
    const id = launch('one');
    launch('other');
    const { container } = render(<WindowShell windowId={id} />);
    await act(async () => {});
    act(() => store().setLifecycles({ [id]: 'frozen' }));
    expect(container.querySelector('input')).toBeNull();
    receive.mockImplementation(() => ({ handled: Boolean(container.querySelector('input')) }));
    let activation!: ReturnType<typeof workbenchBus.activateDetailed>;
    await act(async () => {
      activation = workbenchBus.activateDetailed({ typeId, instanceKey: 'one', action: 'resume' });
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await expect(activation).resolves.toMatchObject({ delivered: true, result: { handled: true } });
    expect(receive).toHaveBeenCalledWith(expect.objectContaining({ windowId: id, instanceKey: 'one' }));
    expect(store().focusStack.at(-1)).toBe(id);
  });

  it('关闭动画中重开同一实例，移除隐藏壳的动画并保留输入', async () => {
    const id = launch('one');
    const shell = await startClosing(id);
    act(() => { expect(launch('one')).toBe(id); });
    expect(store().transientPhases?.[id]).toBeUndefined();
    expect(shell).not.toHaveAttribute('data-wb-lifec');
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(shell.querySelector('input')).toHaveValue('Draft 草稿');
    expect(store().focusStack).toEqual([id]);
  });

  it('同一轮事件里重开后旧 animationend 不再提交关闭', async () => {
    const id = launch('one');
    const shell = await startClosing(id);
    act(() => {
      launch('one');
      shell.dispatchEvent(new Event('animationend'));
    });
    expect(store().focusStack).toEqual([id]);
    expect(shell).not.toHaveAttribute('data-wb-lifec');
  });

  it('显示桌面不覆盖已经批准的关闭，恢复时只带回其余窗口', async () => {
    const other = launch('other');
    const id = launch('one');
    const shell = await startClosing(id);
    act(toggleShowDesktop);
    expect(store().transientPhases?.[id]).toBe('closing');
    fireEvent.animationEnd(shell);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    act(toggleShowDesktop);
    expect(Object.keys(store().windows)).toEqual([other]);
    expect(store().focusStack).toEqual([other]);
  });

  it('快速最小化、恢复、再次最小化，旧兜底定时器不能提前隐藏新一轮动画', async () => {
    const id = launch('one');
    const { container } = render(<WindowShell windowId={id} />);
    const shell = container.querySelector<HTMLElement>('[data-wb-window-id]')!;
    act(() => requestMinimizeAnimated(id));
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    act(() => { launch('one'); });
    act(() => requestMinimizeAnimated(id));
    await act(async () => { await vi.advanceTimersByTimeAsync(470); });
    expect(store().windows[id].minimized).toBe(false);
    expect(shell).toHaveAttribute('data-wb-lifec', 'minimizing');
    fireEvent.animationEnd(shell);
    expect(store().windows[id].minimized).toBe(true);
  });
});

describe('缩放后恢复浮窗', () => {
  it.each([[360, 630], [430, 800], [844, 218], [1100, 650]])('工作区 %i × %i 内可操作', async (w, h) => {
    const id = launch('one');
    store().setTitle(id, '课堂笔记 · ' + 'Research material '.repeat(12));
    store().moveWindow(id, { x: 920, y: 580, w: 400, h: 300 });
    store().minimizeWindow(id);
    const { container } = render(<WindowShell windowId={id} />);
    await act(async () => {
      store().setDesktopSize({ w, h });
      launch('one');
    });
    const shell = container.querySelector<HTMLElement>('[data-wb-window-id]')!;
    expect(shell).toHaveAccessibleName(/课堂笔记 · Research material/);
    expect(shell).not.toHaveAttribute('aria-hidden');
    expect(parseFloat(shell.style.left) + parseFloat(shell.style.width)).toBeLessThanOrEqual(w);
    expect(parseFloat(shell.style.top) + parseFloat(shell.style.height)).toBeLessThanOrEqual(h);
  });
});
