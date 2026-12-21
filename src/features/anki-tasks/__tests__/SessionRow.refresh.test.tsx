import React from 'react';
import userEvent from '@testing-library/user-event';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import zhAnki from '@/locales/zh-CN/anki.json';
import { SessionRow } from '../components/SessionRow';
import type { DocumentSession } from '../types';

const { invokeMock, notify } = vi.hoisted(() => ({ invokeMock: vi.fn(), notify: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));
vi.mock('@/components/custom-scroll-area', () => ({
  CustomScrollArea: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('@/components/shared/CommonTooltip', () => ({
  CommonTooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/features/chat/anki', () => ({ exportCardsAsApkg: vi.fn() }));
vi.mock('@/debug-panel/debugMasterSwitch', () => ({ debugLog: { error: vi.fn() } }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

const first = { id: 'a', status: 'Failed', segment_index: 0, error_message: 'first error' };
const second = { id: 'b', status: 'Truncated', segment_index: 1, error_message: 'second error' };
const session: DocumentSession = {
  documentId: 'doc', documentName: 'Test', sourceSessionId: null,
  totalTasks: 2, completedTasks: 0, failedTasks: 1, activeTasks: 1, pausedTasks: 0,
  lastUpdated: '2026-07-11T08:00:00.000Z', createdAt: '2026-07-11T08:00:00.000Z', totalCards: 0,
};
const later = '2026-07-11T08:00:05.000Z';
const onRefresh = vi.fn();
function row(changes: Partial<DocumentSession> = {}, expanded = true) {
  return <SessionRow session={{ ...session, ...changes }} expanded={expanded} isSmallScreen={false}
    onToggle={vi.fn()} onJump={vi.fn()} onRefresh={onRefresh} />;
}

describe('SessionRow detail updates and retry targets', () => {
  let tasks: typeof first[];
  let readTasks: () => Promise<typeof first[]>;
  let readCards: () => Promise<{ id: string; front: string }[]>;
  let trigger: (taskId: string) => Promise<void>;
  beforeEach(() => {
    tasks = [first];
    readTasks = async () => tasks;
    readCards = async () => [];
    trigger = vi.fn(async () => undefined);
    onRefresh.mockReset();
    notify.mockClear();
    invokeMock.mockReset().mockImplementation((command: string, args?: { taskId: string }) => {
      if (command === 'get_document_tasks') return readTasks();
      if (command === 'get_document_cards') return readCards();
      if (command === 'get_all_custom_templates') return Promise.resolve([]);
      if (command === 'trigger_task_processing') return trigger(args!.taskId);
      throw new Error(command);
    });
  });

  it('loads failed segments after a StrictMode effect replay', async () => {
    render(<React.StrictMode>{row()}</React.StrictMode>);
    expect(await screen.findByText('first error')).toBeInTheDocument();
  });

  it('updates failures when a different segment fails but the count is unchanged', async () => {
    const view = render(row());
    expect(await screen.findByText('first error')).toBeInTheDocument();
    tasks = [second];
    view.rerender(row({ lastUpdated: later }));
    expect(await screen.findByText('second error')).toBeInTheDocument();
    expect(screen.queryByText('first error')).toBeNull();
  });

  it('ignores older task responses when a newer poll has already settled', async () => {
    const slow = deferred<typeof first[]>();
    readTasks = () => slow.promise;
    const view = render(row());
    readTasks = async () => [first, second];
    view.rerender(row({ lastUpdated: later, failedTasks: 2, activeTasks: 0 }));
    expect(await screen.findByText('second error')).toBeInTheDocument();
    await act(async () => slow.resolve([first]));
    expect(screen.getByText('second error')).toBeInTheDocument();
  });

  it('rechecks failed IDs before retrying all, including newly cancelled segments', async () => {
    render(row());
    await screen.findByText('first error');
    tasks = [{ ...first, status: 'Pending' }, { ...second, status: 'Cancelled' }];
    fireEvent.click(screen.getByRole('button', { name: 'tasks.retryAll' }));
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
    expect(trigger).toHaveBeenCalledExactlyOnceWith('b');
  });

  it('does not restart an already requeued segment from a stale button', async () => {
    render(row());
    const panel = await screen.findByRole('alert');
    tasks = [{ ...first, status: 'Pending' }];
    fireEvent.click(within(panel).getByRole('button', { name: 'taskDashboard.retryFailed' }));
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
    expect(trigger).not.toHaveBeenCalled();
    expect(screen.queryByText('first error')).toBeNull();
  });

  it('keeps the remaining failure actionable after a partial retry', async () => {
    tasks = [first, second];
    trigger = vi.fn(async (id: string) => {
      if (id === 'b') throw new Error('not ready');
      tasks = [second];
    });
    render(row({ failedTasks: 2, activeTasks: 0 }));
    fireEvent.click(await screen.findByRole('button', { name: 'tasks.retryAll' }));
    await waitFor(() => expect(screen.queryByText('first error')).toBeNull());
    expect(trigger).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledWith('warning', 'taskDashboard.retryPartial');
    expect(screen.getByText('second error')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'tasks.retryAll' })).toBeEnabled();
  });

  it('keeps the no-cards status consistent between the row and its details', async () => {
    render(row({ failedTasks: 0, activeTasks: 0, completedTasks: 2 }));
    await screen.findByText('taskDashboard.noCards');
    expect(screen.getAllByText(zhAnki.taskDashboard.statusNoCards)).toHaveLength(2);
    expect(screen.queryByText('taskDashboard.statusDone')).toBeNull();
  });

  it('shares the retry lock across the row and details, including collapse and reopen', async () => {
    const slow = deferred<void>();
    trigger = vi.fn(() => slow.promise);
    const view = render(row());
    const panel = await screen.findByRole('alert');
    fireEvent.click(within(panel).getByRole('button', { name: 'taskDashboard.retryFailed' }));
    await waitFor(() => expect(trigger).toHaveBeenCalledTimes(1));
    view.rerender(row({}, false));
    expect(screen.getByRole('button', { name: 'taskDashboard.retryFailed' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'taskDashboard.deleteSession' })).toBeDisabled();
    view.rerender(row());
    expect(await screen.findByRole('button', { name: 'tasks.retryAll' })).toBeDisabled();
    await act(async () => slow.resolve());
    await waitFor(() => expect(screen.getByRole('button', { name: 'tasks.retryAll' })).toBeEnabled());
    expect(trigger).toHaveBeenCalledTimes(1);
  });

  it('keeps the latest card snapshot when progress changes during a slow read', async () => {
    const slow = deferred<{ id: string; front: string }[]>();
    readCards = () => slow.promise;
    const view = render(row({ totalCards: 1 }));
    readCards = async () => [{ id: 'x', front: 'new card' }];
    view.rerender(row({ totalCards: 1, lastUpdated: later }));
    await act(async () => slow.resolve([{ id: 'x', front: 'old card' }]));
    expect(await screen.findByText('new card')).toBeInTheDocument();
    expect(screen.queryByText('old card')).toBeNull();
  });

  it('refreshes an edited card on reopen even if its task timestamp is unchanged', async () => {
    readCards = async () => [{ id: 'x', front: 'original' }];
    const view = render(row({ totalCards: 1 }));
    await screen.findByText('original');
    view.rerender(row({ totalCards: 1 }, false));
    readCards = async () => [{ id: 'x', front: 'edited' }];
    view.rerender(row({ totalCards: 1 }));
    expect(await screen.findByText('edited')).toBeInTheDocument();
    expect(screen.queryByText('original')).toBeNull();
  });

  it('opens details with the keyboard and keeps the source action independent on mobile', async () => {
    const user = userEvent.setup();
    const jump = vi.fn();
    function MobileRow() {
      const [expanded, setExpanded] = React.useState(false);
      return <SessionRow session={{ ...session, sourceSessionId: 'course' }} isSmallScreen
        expanded={expanded} onToggle={() => setExpanded(value => !value)}
        onJump={jump} onRefresh={onRefresh} />;
    }
    render(<MobileRow />);
    const toggle = screen.getByRole('button', { name: /Test/ });
    await user.tab();
    expect(toggle).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(await screen.findByText('first error')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'taskDashboard.jumpToChat' }));
    expect(jump).toHaveBeenCalledTimes(1);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    toggle.focus();
    await user.keyboard(' ');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
  });

  it('explains which failed segment each retry targets', async () => {
    tasks = [first, second];
    render(row({ failedTasks: 2, activeTasks: 0 }));
    const panel = await screen.findByRole('alert');
    const buttons = within(panel).getAllByRole('button', { name: 'taskDashboard.retryFailed' });
    expect(buttons[0]).toHaveAccessibleDescription(/first error/);
    expect(buttons[1]).toHaveAccessibleDescription(/second error/);
  });

  it('keeps a card load failure visible and retries the preview without generating again', async () => {
    readCards = async () => { throw new Error('snapshot unavailable'); };
    render(row({ totalCards: 1, failedTasks: 0 }));
    const error = await screen.findByRole('alert');
    expect(error).toHaveTextContent('snapshot unavailable');
    readCards = async () => [{ id: 'x', front: 'existing card' }];
    fireEvent.click(within(error).getByRole('button', { name: 'taskDashboard.retry' }));
    expect(await screen.findByText('existing card')).toBeInTheDocument();
    expect(screen.queryByText('snapshot unavailable')).toBeNull();
    expect(trigger).not.toHaveBeenCalled();
  });

  it('reports a fully rejected retry as an error with the host reason', async () => {
    trigger = async () => { throw new Error('no generation service'); };
    render(row());
    fireEvent.click(await screen.findByRole('button', { name: 'tasks.retryAll' }));
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
    expect(notify).toHaveBeenCalledWith('error', expect.stringContaining('no generation service'));
    expect(screen.getByText('first error')).toBeInTheDocument();
  });
});
