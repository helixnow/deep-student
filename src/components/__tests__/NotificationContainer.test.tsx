import React from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NotificationContainer } from '../NotificationContainer';
import { useReserveNotificationTop } from '@/hooks/useNotificationPlacement';
import { showGlobalNotification } from '../UnifiedNotification';
import { queueSavedFlashcard } from '../anki/utils/queueSavedFlashcard';
import { subscribeFlashcardsDueRefresh } from '@/events/flashcards';
import { moveNoteToTrash } from '@/features/notes/moveNoteToTrash';

const enqueue = vi.hoisted(() => vi.fn());
vi.mock('@/utils/chatApi', () => ({ enqueueAnkiLibraryCard: enqueue }));
vi.mock('@/i18n', () => ({
  default: { t: (key: string, opts?: { defaultValue: string }) =>
    key === 'common:retry' ? 'Retry' : opts?.defaultValue ?? key },
}));

const restoreItem = vi.hoisted(() => vi.fn());
vi.mock('@/dstu', () => ({
  dstu: { delete: async () => ({ ok: true }) },
  trashApi: { restoreItem },
  emitDstuFolderChange: vi.fn(),
}));
vi.mock('@/features/learning-hub', () => ({ finderUndoStack: { push: vi.fn() } }));
vi.mock('@/features/workbench', () => ({ closeWorkspaceResource: async () => true }));

const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

describe('NotificationContainer delivery and dismissal', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    enqueue.mockReset();
    vi.stubGlobal('matchMedia', (media: string) => ({
      media, matches: false, addListener: vi.fn(), removeListener: vi.fn(),
    }));
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('follows visible controls across cached panels and releases the top after unmount', async () => {
    function Panel({ active = true }: { active?: boolean }) {
      const ref = React.useRef<HTMLDivElement>(null);
      useReserveNotificationTop(ref, active);
      return <div ref={ref} />;
    }
    const container = render(<NotificationContainer />);
    const stack = container.getByRole('region');
    expect(stack).not.toHaveAttribute('data-top-reserved');
    const first = render(<div aria-hidden="true"><Panel /></div>);
    expect(stack).not.toHaveAttribute('data-top-reserved');
    await act(async () => { first.container.firstElementChild!.removeAttribute('aria-hidden'); });
    expect(stack).toHaveAttribute('data-top-reserved');
    const second = render(<Panel />);
    await act(async () => { first.container.setAttribute('inert', ''); });
    expect(stack).toHaveAttribute('data-top-reserved');
    second.rerender(<Panel active={false} />);
    expect(stack).not.toHaveAttribute('data-top-reserved');
    await act(async () => { first.container.removeAttribute('inert'); });
    expect(stack).toHaveAttribute('data-top-reserved');
    first.unmount();
    expect(stack).not.toHaveAttribute('data-top-reserved');
    second.unmount();
  });

  it('preserves both retry targets for two saved cards with identical warnings', async () => {
    render(<NotificationContainer />);
    enqueue.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      await queueSavedFlashcard('card-A');
      await queueSavedFlashcard('card-B');
    });
    const retries = screen.getAllByRole('button', { name: 'Retry' });
    expect(retries).toHaveLength(2);

    const refresh = vi.fn();
    const unsubscribe = subscribeFlashcardsDueRefresh(refresh);
    try {
      await act(async () => { fireEvent.click(retries[1]); });
      tick(200);
      expect(enqueue).toHaveBeenLastCalledWith('card-A');
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
      tick(200);
      expect(enqueue.mock.calls.flat()).toEqual(['card-A', 'card-B', 'card-A', 'card-B']);
      expect(refresh).toHaveBeenCalledTimes(2);
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    } finally {
      unsubscribe();
    }
  });

  it('keeps same-key retries after another failure, including synchronous reduced-motion dismissal', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      addListener: vi.fn(), removeListener: vi.fn(),
    }));
    render(<NotificationContainer />);
    enqueue.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
    const retry = async () => {
      if (await queueSavedFlashcard('A', retry)) {
        showGlobalNotification('success', 'Saved', undefined, { replaceKey: 'flashcard-queue:A' });
      }
    };
    await act(retry);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    tick(200);
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(screen.getByText('Saved')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(enqueue.mock.calls.flat()).toEqual(['A', 'A', 'A']);
  });

  it('isolates keys from each other and from unkeyed updates, even with identical content', () => {
    render(<NotificationContainer />);
    const send = (replaceKey?: string) => showGlobalNotification('info', 'Working', undefined, { replaceKey });
    act(() => { send('a'); send('b'); send(); send('b'); });
    expect(screen.getAllByRole('status')).toHaveLength(3);
    expect(screen.getByText('x2')).toBeVisible();
    act(() => { showGlobalNotification('success', 'Done', undefined, { replaceKey: 'b' }); });
    expect(screen.getAllByText('Working')).toHaveLength(2);
    expect(screen.queryByText('x2')).toBeNull();
  });

  it('keeps a refreshed warning open under focus and hover, including a late repeat during exit', () => {
    render(<NotificationContainer />);
    const send = () => showGlobalNotification('error', '同步失败', undefined, { progress: true });
    act(send);
    const toast = screen.getByRole('alert');
    fireEvent.mouseEnter(toast);
    const [copy, close] = within(toast).getAllByRole('button');
    act(() => copy.focus());
    tick(220);
    act(send);
    expect(toast.style.getPropertyValue('--notif-progress-play-state')).toBe('paused');
    tick(9000);
    expect(copy).toHaveFocus();
    fireEvent.mouseLeave(toast);
    act(() => close.focus());
    tick(9000);
    expect(close).toHaveFocus();
    fireEvent.click(close);
    tick(90);
    act(send);
    tick(200);
    expect(screen.getByText('x3')).toBeInTheDocument();
    act(() => close.blur());
    tick(7000);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('cannot remove a replacement action when the old promise settles after a view change', async () => {
    let finish!: () => void;
    const first = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const second = vi.fn();
    const shell = (view: string) => <><main key={view}>{view}</main><NotificationContainer /></>;
    const { rerender } = render(shell('A'));
    const notify = (onClick: () => unknown) => showGlobalNotification('info', '已引用', undefined, {
      action: { label: 'Go', onClick }, replaceKey: 'learning-hub-note-reference',
    });
    act(() => notify(first));
    fireEvent.click(screen.getByRole('button', { name: 'Go' }));
    rerender(shell('B'));
    tick(10);
    act(() => notify(second));
    await act(async () => finish());
    tick(200);
    fireEvent.click(screen.getByRole('button', { name: 'Go' }));
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
    tick(200);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('keeps the same in-flight action locked across re-delivery without losing the retry', async () => {
    let finish!: () => void;
    const onClick = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const send = () => showGlobalNotification('error', 'Offline', undefined, {
      action: { label: 'Retry', onClick }, replaceKey: 'upload:A',
    });
    render(<NotificationContainer />);
    act(send);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    tick(500);
    act(send);
    const retry = screen.getByRole('button', { name: 'Retry' });
    expect(retry).toBeDisabled();
    fireEvent.click(retry);
    expect(onClick).toHaveBeenCalledOnce();
    tick(16000);
    await act(async () => finish());
    tick(200);
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
    tick(13000);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('cancels an exit scheduled before a duplicate in the same millisecond', () => {
    render(<NotificationContainer />);
    const send = () => showGlobalNotification('warning', 'Disk full');
    act(send);
    fireEvent.click(screen.getByRole('button', { name: '关闭通知' }));
    act(send);
    tick(200);
    expect(screen.getByText('x2')).toBeVisible();
    tick(7000);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('routes indistinguishable note undo labels to the right resources and keeps a restore error visible', async () => {
    render(<NotificationContainer />);
    const afterRestore = vi.fn();
    restoreItem.mockResolvedValueOnce({ ok: false, error: { toUserMessage: () => '未能恢复乙' } })
      .mockResolvedValueOnce({ ok: true });
    await act(async () => {
      for (const noteId of ['甲', '乙']) {
        await moveNoteToTrash({ noteId, noteTitle: '同名', afterRestore });
      }
    });
    const [newer, older] = screen.getAllByRole('button', { name: '撤销' });
    await act(async () => { fireEvent.click(newer); fireEvent.click(newer); });
    tick(200);
    expect(screen.getByRole('alert')).toHaveTextContent('未能恢复乙');
    expect(afterRestore).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(older); });
    tick(200);
    expect(restoreItem.mock.calls).toEqual([['乙', 'note'], ['甲', 'note']]);
    expect(afterRestore).toHaveBeenCalledOnce();
    expect(screen.getByRole('status')).toHaveTextContent('已从回收站恢复笔记 · 同名');
    expect(screen.queryByRole('button', { name: '撤销' })).toBeNull();
  });

  it('reports unhandled failures without repeating the operation or leaking internal errors', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      render(<NotificationContainer />);
      const onClick = vi.fn().mockRejectedValue(new Error('private file details'));
      act(() => showGlobalNotification('info', 'Action ready', undefined, {
        action: { label: '重新打开', onClick },
      }));
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重新打开' })); });
      tick(200);
      expect(onClick).toHaveBeenCalledOnce();
      expect(screen.queryByRole('status')).toBeNull();
      expect(screen.getByRole('alert')).toHaveTextContent('重新打开 操作失败');
      expect(screen.getByRole('alert')).not.toHaveTextContent('private file details');
    } finally {
      log.mockRestore();
    }
  });

  it('listens before the first mounted view publishes from its effect and detaches on unmount', () => {
    function View() {
      React.useEffect(() => showGlobalNotification('error', 'Load failed'), []);
      return null;
    }
    const { unmount } = render(<><View /><NotificationContainer /></>);
    expect(screen.getByRole('alert')).toHaveTextContent('Load failed');
    unmount();
    act(() => showGlobalNotification('success', 'Old view'));
    render(<NotificationContainer />);
    expect(screen.queryByRole('status')).toBeNull();
    act(() => showGlobalNotification('info', 'New view'));
    expect(screen.getByRole('status')).toHaveTextContent('New view');
  });

  it('keeps controls stationary while the pointer rests on them, pausing across the whole card', () => {
    const onClick = vi.fn();
    render(<NotificationContainer />);
    act(() => showGlobalNotification('error', '长文'.repeat(100), undefined, {
      action: { label: 'Retry', onClick }, progress: true,
    }));
    const toast = screen.getByRole('alert');
    const retry = screen.getByRole('button', { name: 'Retry' });
    fireEvent.mouseEnter(retry);
    fireEvent.mouseDown(retry);
    tick(310);
    expect(toast).not.toHaveClass('expanded');
    expect(toast.style.getPropertyValue('--notif-progress-play-state')).toBe('paused');
    fireEvent.mouseUp(retry);
    fireEvent.click(retry);
    expect(onClick).toHaveBeenCalledOnce();
  });
});
