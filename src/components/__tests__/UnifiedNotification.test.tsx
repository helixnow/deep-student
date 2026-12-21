import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UnifiedNotification } from '../UnifiedNotification';

describe('UnifiedNotification async action handling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('prefers-reduced-motion'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  it('awaits async action settlement before closing, guards double-click, and pauses auto-dismiss', async () => {
    let resolveAction!: () => void;
    const actionPromise = new Promise<void>((resolve) => {
      resolveAction = resolve;
    });
    const onClick = vi.fn(() => actionPromise);
    const onClose = vi.fn();

    render(
      <UnifiedNotification
        notification={{
          type: 'success',
          message: '笔记已移至回收站 · Linear Algebra',
          visible: true,
          action: { label: '撤销', onClick },
        }}
        onClose={onClose}
      />,
    );

    const actionBtn = screen.getByRole('button', { name: '撤销' });
    fireEvent.click(actionBtn);

    expect(onClick).toHaveBeenCalledTimes(1);
    expect(actionBtn).toBeDisabled();
    expect(actionBtn).toHaveAttribute('aria-busy', 'true');
    expect(onClose).not.toHaveBeenCalled();

    // Double-click while in-flight must not re-invoke
    fireEvent.click(actionBtn);
    expect(onClick).toHaveBeenCalledTimes(1);

    // Auto-dismiss timer must remain paused while async action is running
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20000);
    });
    expect(onClose).not.toHaveBeenCalled();

    // Once resolved, toast closes cleanly
    await act(async () => {
      resolveAction();
      await Promise.resolve();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('logs uncaught async action rejections instead of swallowing them and closes cleanly', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onClick = vi.fn(() => Promise.reject(new Error('restore boom')));
    const onClose = vi.fn();

    render(
      <UnifiedNotification
        notification={{
          type: 'success',
          message: '笔记已移至回收站',
          visible: true,
          action: { label: '撤销', onClick },
        }}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(errorSpy).toHaveBeenCalledWith(
      '[UnifiedNotification] Async action handler failed:',
      expect.any(Error),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });

  it('closes immediately for synchronous actions', () => {
    const onClick = vi.fn();
    const onClose = vi.fn();

    render(
      <UnifiedNotification
        notification={{
          type: 'info',
          message: 'Sync toast',
          visible: true,
          action: { label: 'Apply', onClick },
        }}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('UnifiedNotification interaction lifetime', () => {
  const warning = { type: 'warning', message: 'Notice', visible: true, progress: true } as const;
  const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('matchMedia', (media: string) => ({
      matches: media === '(pointer: coarse)' || media === '(hover: none)',
    }));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('cancels delayed close on hide, reopen and unmount', () => {
    const onClose = vi.fn();
    const { rerender, unmount } = render(<UnifiedNotification notification={warning} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button'));
    rerender(<UnifiedNotification notification={{ ...warning, visible: false }} onClose={onClose} />);
    expect(screen.queryByRole('alert')).toBeNull();
    rerender(<UnifiedNotification notification={warning} onClose={onClose} />);
    advance(250);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button'));
    unmount();
    advance(7000);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('ignores the previous promise after the same notification is reopened', async () => {
    let finish!: () => void;
    const onClose = vi.fn();
    const action = { label: 'Undo', onClick: () => new Promise<void>(resolve => { finish = resolve; }) };
    const notification = { ...warning, action };
    const { rerender } = render(<UnifiedNotification notification={notification} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    rerender(<UnifiedNotification notification={{ ...notification, visible: false }} onClose={onClose} />);
    rerender(<UnifiedNotification notification={notification} onClose={onClose} />);
    await act(async () => finish());
    advance(500);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled();
  });

  it('pauses under a finger, resumes the remaining time after cancellation and ignores synthetic hover', () => {
    const onClose = vi.fn();
    render(<UnifiedNotification notification={warning} onClose={onClose} />);
    const toast = screen.getByRole('alert');
    advance(5500);
    fireEvent.touchStart(toast, { touches: [{ identifier: 1, clientX: 100, clientY: 20 }] });
    advance(9000);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.touchCancel(toast);
    fireEvent.mouseEnter(toast);
    advance(619);
    expect(toast).toHaveClass('show');
    advance(1);
    expect(toast).toHaveClass('hide');
    advance(180);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('ignores pinches and vertical scrolls, but dismisses a horizontal swipe without invoking the action', () => {
    const onClose = vi.fn();
    const onClick = vi.fn();
    render(<UnifiedNotification notification={{ ...warning, action: { label: 'Undo', onClick } }} onClose={onClose} />);
    const action = screen.getByRole('button', { name: 'Undo' });
    const start = { identifier: 1, clientX: 120, clientY: 110 };
    const end = { ...start, clientX: 20 };
    fireEvent.touchStart(action, { touches: [start, { ...end, identifier: 2 }] });
    fireEvent.touchEnd(action, { changedTouches: [end] });
    fireEvent.touchStart(action, { touches: [start] });
    fireEvent.touchEnd(action, { changedTouches: [{ ...end, clientY: 210 }] });
    advance(500);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.touchStart(action, { touches: [start] });
    fireEvent.touchEnd(action, { changedTouches: [end] });
    fireEvent.click(action);
    advance(200);
    expect(onClick).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('dismisses only the focused notification on Escape and returns to its connected origin', () => {
    const onClose = vi.fn();
    const pageEscape = vi.fn();
    render(
      <div onKeyDown={pageEscape}>
        <button>Editor</button>
        <UnifiedNotification notification={warning} onClose={onClose} />
      </div>,
    );
    const editor = screen.getByRole('button', { name: 'Editor' });
    const close = screen.getByRole('button', { name: '关闭通知' });
    act(() => editor.focus());
    act(() => close.focus());
    advance(9000);
    expect(close).toHaveFocus();
    fireEvent.keyDown(close, { key: 'Escape' });
    advance(200);
    expect(onClose).toHaveBeenCalledOnce();
    expect(pageEscape).not.toHaveBeenCalled();
    expect(editor).toHaveFocus();
  });

  it('copies the entire error, handles unavailable clipboard and ignores stale completion', async () => {
    const error = { ...warning, type: 'error' as const, title: '失败', message: 'error '.repeat(150) };
    const onClose = vi.fn();
    const { rerender, unmount } = render(<UnifiedNotification notification={error} onClose={onClose} />);
    const copy = screen.getByRole('button', { name: '复制错误信息' });
    const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const setClipboard = (value: unknown) => Object.defineProperty(navigator, 'clipboard', { configurable: true, value });
    try {
      setClipboard(undefined);
      fireEvent.click(copy);
      expect(screen.getByText('复制失败')).toBeVisible();
      let finish!: () => void;
      const writeText = vi.fn().mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
      setClipboard({ writeText });
      fireEvent.click(copy);
      expect(writeText).toHaveBeenCalledWith('失败: ' + error.message);
      rerender(<UnifiedNotification notification={{ ...error, message: 'other' }} onClose={onClose} />);
      await act(async () => finish());
      expect(screen.queryByText('已复制到剪贴板')).toBeNull();
      expect(screen.queryByText('复制失败')).toBeNull();
      await act(async () => { fireEvent.click(copy); });
      expect(writeText).toHaveBeenLastCalledWith('失败: other');
      expect(screen.getByText('已复制到剪贴板')).toBeInTheDocument();
      unmount();
      advance(7000);
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      if (original) Object.defineProperty(navigator, 'clipboard', original);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });
});
