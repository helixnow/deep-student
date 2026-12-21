import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invokeMock, visibilityMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  visibilityMock: vi.fn(() => ({ isActive: false })),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
vi.mock('@/hooks/useViewVisibility', () => ({ useViewVisibility: visibilityMock }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/components/custom-scroll-area', () => ({
  CustomScrollArea: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('@/components/layout', () => ({
  useMobileHeader: vi.fn(),
  MobileSlidingLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('@/components/shared/CommonTooltip', () => ({
  CommonTooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/components/ui/SegmentedControl', () => ({
  SegmentedControl: () => <div data-testid="segmented-control" />,
}));
vi.mock('@/features/chat/anki', () => ({
  exportCardsAsApkg: vi.fn(async () => ({ success: true })),
}));
vi.mock('@/debug-panel/debugMasterSwitch', () => ({
  debugLog: { error: vi.fn() },
}));

import { AnkiTasksApp } from '../AnkiTasksApp';
import { getTaskDashboardAgentSurface } from '@/features/workbench/apps/system/agentSurfaceRegistry';

interface TestSession {
  documentId: string;
  documentName: string;
  sourceSessionId: string | null;
  totalTasks: number;
  completedTasks: number;
  failedTasks: number;
  activeTasks: number;
  pausedTasks: number;
  lastUpdated: string;
  createdAt: string;
  totalCards: number;
}

interface TestStats {
  totalCards: number;
  totalDocuments: number;
  errorCards: number;
  templateCount: number;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function makeSession(name: string, activeTasks = 0): TestSession {
  return {
    documentId: `doc-${name}`,
    documentName: name,
    sourceSessionId: null,
    totalTasks: Math.max(activeTasks, 1),
    completedTasks: activeTasks > 0 ? 0 : 1,
    failedTasks: 0,
    activeTasks,
    pausedTasks: 0,
    lastUpdated: '2026-07-11T08:00:00.000Z',
    createdAt: '2026-07-11T08:00:00.000Z',
    totalCards: 0,
  };
}

const emptyStats: TestStats = {
  totalCards: 0,
  totalDocuments: 0,
  errorCards: 0,
  templateCount: 0,
};

describe('AnkiTasksApp visibility, polling, and request ordering', () => {
  let sessionResponses: Array<Promise<TestSession[]>>;
  let statsResponses: Array<Promise<TestStats>>;
  let cards: { id: string; front: string }[];
  let recovery: ReturnType<typeof deferred<number>>;
  let mediaListenerCount: number;

  beforeEach(() => {
    sessionResponses = [];
    statsResponses = [];
    cards = [];
    recovery = deferred<number>();
    mediaListenerCount = 0;
    visibilityMock.mockClear();
    visibilityMock.mockReturnValue({ isActive: false });
    invokeMock.mockReset();
    invokeMock.mockImplementation((command: string) => {
      if (command === 'recover_stuck_document_tasks') return recovery.promise;
      if (command === 'get_document_cards') return Promise.resolve(cards);
      if (command === 'get_all_custom_templates') return Promise.resolve([]);
      if (command === 'get_prevent_sleep' || command === 'set_prevent_sleep') {
        return Promise.resolve(false);
      }
      if (command === 'list_document_sessions') {
        const response = sessionResponses.shift();
        if (!response) throw new Error('Unexpected list_document_sessions call');
        return response;
      }
      if (command === 'get_anki_stats') {
        const response = statsResponses.shift();
        if (!response) throw new Error('Unexpected get_anki_stats call');
        return response;
      }
      return Promise.resolve(null);
    });

    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn((query: string) => ({
        matches: true,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn((type: string) => {
          if (type === 'change') mediaListenerCount += 1;
        }),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(() => true),
      })),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('uses the Workbench visibility override while still calling the legacy visibility hook', async () => {
    sessionResponses.push(Promise.resolve([
      makeSession('row one'),
      makeSession('row two'),
      makeSession('row three'),
    ]));
    statsResponses.push(Promise.resolve(emptyStats));

    render(<AnkiTasksApp isVisible />);

    expect(await screen.findByText('row one')).toBeInTheDocument();
    expect(visibilityMock).toHaveBeenCalledWith('task-dashboard');
    expect(invokeMock).toHaveBeenCalledWith('list_document_sessions', { limit: 500 });
    // One page-level useBreakpoint instance owns five media-query subscriptions;
    // SessionRow must not multiply them by the number of rows.
    expect(mediaListenerCount).toBe(5);
  });

  it('ignores an older visibility-triggered response that settles last', async () => {
    const oldSessions = deferred<TestSession[]>();
    const oldStats = deferred<TestStats>();
    const latestSessions = deferred<TestSession[]>();
    const latestStats = deferred<TestStats>();
    sessionResponses.push(oldSessions.promise, latestSessions.promise);
    statsResponses.push(oldStats.promise, latestStats.promise);

    render(<AnkiTasksApp isVisible />);
    await waitFor(() => {
      expect(invokeMock.mock.calls.filter(([command]) => command === 'list_document_sessions')).toHaveLength(1);
    });

    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => {
      expect(invokeMock.mock.calls.filter(([command]) => command === 'list_document_sessions')).toHaveLength(2);
    });

    await act(async () => {
      latestSessions.resolve([makeSession('latest visibility')]);
      latestStats.resolve(emptyStats);
      await Promise.resolve();
    });
    expect(await screen.findByText('latest visibility')).toBeInTheDocument();

    await act(async () => {
      oldSessions.resolve([makeSession('stale visibility')]);
      oldStats.resolve(emptyStats);
      await Promise.resolve();
    });
    expect(screen.queryByText('stale visibility')).not.toBeInTheDocument();
    expect(screen.getByText('latest visibility')).toBeInTheDocument();
  });

  it('defers refreshing after recovery if the window has been hidden meanwhile', async () => {
    sessionResponses.push(Promise.resolve([makeSession('before')]), Promise.resolve([makeSession('after')]));
    statsResponses.push(Promise.resolve(emptyStats), Promise.resolve(emptyStats));
    const view = render(<AnkiTasksApp isVisible />);
    await screen.findByText('before');
    fireEvent.click(screen.getByRole('button', { name: 'taskDashboard.recoverStuck' }));
    view.rerender(<AnkiTasksApp isVisible={false} />);
    await act(async () => recovery.resolve(1));
    expect(invokeMock.mock.calls.filter(([command]) => command === 'list_document_sessions')).toHaveLength(1);
    view.rerender(<AnkiTasksApp isVisible />);
    expect(await screen.findByText('after')).toBeInTheDocument();
  });

  it('refreshes the expanded card preview on return even if only the cards changed', async () => {
    const doc = { ...makeSession('preview'), totalCards: 1 };
    sessionResponses.push(Promise.resolve([doc]), Promise.resolve([doc]));
    statsResponses.push(Promise.resolve(emptyStats), Promise.resolve(emptyStats));
    cards = [{ id: 'card', front: 'old preview' }];
    const view = render(<AnkiTasksApp isVisible />);
    await screen.findAllByText('preview');
    fireEvent.click(view.container.querySelector('.wb-at-row-main')!);
    await screen.findByText('old preview');
    view.rerender(<AnkiTasksApp isVisible={false} />);
    cards = [{ id: 'card', front: 'new preview' }];
    view.rerender(<AnkiTasksApp isVisible />);
    expect(await screen.findByText('new preview')).toBeInTheDocument();
    expect(screen.queryByText('old preview')).toBeNull();
  });

  it('reloads edited cards on document visibility return without requiring a task timestamp change', async () => {
    const doc = { ...makeSession('visible preview'), totalCards: 1 };
    sessionResponses.push(Promise.resolve([doc]), Promise.resolve([doc]));
    statsResponses.push(Promise.resolve(emptyStats), Promise.resolve(emptyStats));
    cards = [{ id: 'card', front: 'before hiding' }];
    const view = render(<AnkiTasksApp isVisible />);
    await screen.findAllByText('visible preview');
    fireEvent.click(view.container.querySelector('.wb-at-row-main')!);
    await screen.findByText('before hiding');
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    fireEvent(document, new Event('visibilitychange'));
    cards = [{ id: 'card', front: 'after return' }];
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    fireEvent(document, new Event('visibilitychange'));
    expect(await screen.findByText('after return')).toBeInTheDocument();
    expect(screen.queryByText('before hiding')).toBeNull();
  });

  it('invalidates the outstanding list read on document hide and reloads on return', async () => {
    const slow = deferred<TestSession[]>();
    sessionResponses.push(slow.promise, Promise.resolve([makeSession('back')]));
    statsResponses.push(Promise.resolve(emptyStats), Promise.resolve(emptyStats));
    render(<AnkiTasksApp isVisible />);
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => slow.resolve([makeSession('outdated')]));
    expect(screen.queryByText('outdated')).toBeNull();
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    fireEvent(document, new Event('visibilitychange'));
    expect(await screen.findByText('back')).toBeInTheDocument();
  });

  it('clears focus if the selected session disappears on refresh', async () => {
    sessionResponses.push(Promise.resolve([makeSession('removed')]), Promise.resolve([]));
    statsResponses.push(Promise.resolve(emptyStats), Promise.resolve(emptyStats));
    render(<AnkiTasksApp isVisible workbenchWindowId="tasks" />);
    fireEvent.click(await screen.findByText('removed'));
    const surface = getTaskDashboardAgentSurface('tasks')!;
    expect(surface.snapshot().focusedSessionId).toBe('doc-removed');
    fireEvent(document, new Event('visibilitychange'));
    await screen.findByText('taskDashboard.empty');
    expect(surface.snapshot().focusedSessionId).toBeNull();
  });

  it('does not report all tasks as done if a stopped session has failures', async () => {
    sessionResponses.push(Promise.resolve([{ ...makeSession('failed'), failedTasks: 1, completedTasks: 0 }]));
    statsResponses.push(Promise.resolve(emptyStats));
    render(<AnkiTasksApp isVisible />);
    await screen.findByText('failed');
    expect(screen.queryByText('taskDashboard.allDone')).toBeNull();
    expect(screen.getByText('taskDashboard.sectionAttention')).toBeInTheDocument();
  });

  it('trims pasted document IDs in the task search', async () => {
    sessionResponses.push(Promise.resolve([makeSession('wanted'), makeSession('other')]));
    statsResponses.push(Promise.resolve(emptyStats));
    render(<AnkiTasksApp isVisible />);
    await screen.findByText('wanted');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '  DOC-WANTED  ' } });
    expect(screen.queryByText('other')).toBeNull();
    expect(screen.getByText('wanted')).toBeInTheDocument();
  });

  it('waits for the initial result, then uses 5s for active and 30s for idle', async () => {
    vi.useFakeTimers();
    const initialSessions = deferred<TestSession[]>();
    const initialStats = deferred<TestStats>();
    sessionResponses.push(
      initialSessions.promise,
      Promise.resolve([]),
      Promise.resolve([]),
    );
    statsResponses.push(
      initialStats.promise,
      Promise.resolve(emptyStats),
      Promise.resolve(emptyStats),
    );

    render(<AnkiTasksApp isVisible />);
    const listCallCount = () =>
      invokeMock.mock.calls.filter(([command]) => command === 'list_document_sessions').length;
    expect(listCallCount()).toBe(1);

    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(listCallCount()).toBe(1);

    await act(async () => {
      initialSessions.resolve([makeSession('active first', 1)]);
      initialStats.resolve(emptyStats);
      await Promise.resolve();
    });

    act(() => {
      vi.advanceTimersByTime(4_999);
    });
    expect(listCallCount()).toBe(1);

    await act(async () => {
      vi.advanceTimersByTime(1);
      await Promise.resolve();
    });
    expect(listCallCount()).toBe(2);

    act(() => {
      vi.advanceTimersByTime(29_999);
    });
    expect(listCallCount()).toBe(2);

    await act(async () => {
      vi.advanceTimersByTime(1);
      await Promise.resolve();
    });
    expect(listCallCount()).toBe(3);
  });
});
