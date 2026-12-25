import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const storeMocks = vi.hoisted(() => ({
  loadLists: vi.fn(),
  reloadCurrentView: vi.fn(),
  refreshTrashCounts: vi.fn(),
  initialize: vi.fn(async () => {}),
}));

vi.mock('@/hooks/useBreakpoint', () => ({
  useBreakpoint: () => ({ isSmallScreen: false }),
}));
vi.mock('@/features/pomodoro', () => ({
  PomodoroSettingsContent: () => null,
  PomodoroStatsContent: () => null,
  PomodoroPanel: () => null,
}));
vi.mock('@/features/workbench/agent/domainEvents', () => ({
  registerDomainListener: () => () => {},
}));
vi.mock('../TodoMainPanel', () => ({
  TodoMainPanel: () => (
    <div data-todo-detail-panel>
      <input aria-label="detail-title-input" defaultValue="draft edit" />
    </div>
  ),
  MobileDetailOverlay: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('../TodoTrashDialog', () => ({
  TodoTrashScreen: () => null,
  TodoTrashWorkspace: () => null,
  useTodoTrashView: (selector: (s: { isOpen: boolean; close: () => void }) => unknown) =>
    selector({ isOpen: false, close: vi.fn() }),
}));
vi.mock('../TodoAutomationWorkspace', () => ({
  TodoAutomationWorkspace: () => null,
}));
vi.mock('../../stores/useAutomationStore', () => ({
  useAutomationStore: (selector: (s: { count: number; max: number }) => unknown) =>
    selector({ count: 0, max: 20 }),
}));
vi.mock('../../stores/useTodoStore', () => ({
  useTodoStore: Object.assign(
    () => ({
      initialize: storeMocks.initialize,
      setActiveList: vi.fn(),
      setViewFilter: vi.fn(),
      activeListId: 'inbox',
      filter: { view: 'all', search: '', priorityFilter: null, showCompleted: false },
      lists: [{ id: 'inbox', title: '收件箱' }],
      items: [],
      selectedItemId: null,
      selectItem: vi.fn(),
      workspaceView: 'todos' as const,
      setWorkspaceView: vi.fn(),
      setSearch: vi.fn(),
    }),
    {
      getState: () => ({
        loadLists: storeMocks.loadLists,
        reloadCurrentView: storeMocks.reloadCurrentView,
        refreshTrashCounts: storeMocks.refreshTrashCounts,
      }),
    },
  ),
}));

import { notifyLearningSync } from '@/events/learningSync';
import { TodoContentView } from '../TodoContentView';

describe('TodoContentView learning-sync reload (B12-08 §3)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reloads lists, background view, and trash counts immediately on notifyLearningSync("vfs") when detail panel is unfocused, and stops on unmount', () => {
    const view = render(<TodoContentView />);

    act(() => {
      notifyLearningSync('vfs');
    });

    expect(storeMocks.loadLists).toHaveBeenCalledTimes(1);
    expect(storeMocks.reloadCurrentView).toHaveBeenCalledWith({ background: true });
    expect(storeMocks.refreshTrashCounts).toHaveBeenCalledTimes(1);

    // Unmount cleans up the onLearningSync subscription.
    view.unmount();
    vi.clearAllMocks();
    act(() => {
      notifyLearningSync('vfs');
    });
    expect(storeMocks.loadLists).not.toHaveBeenCalled();
    expect(storeMocks.reloadCurrentView).not.toHaveBeenCalled();
  });

  it('defers reload while focus is inside data-todo-detail-panel and runs once focus leaves', () => {
    render(<TodoContentView />);
    const input = screen.getByLabelText('detail-title-input') as HTMLInputElement;
    input.focus();
    expect(document.activeElement).toBe(input);

    act(() => {
      notifyLearningSync('vfs');
    });
    expect(storeMocks.reloadCurrentView).not.toHaveBeenCalled();

    // Still deferred while focused.
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(storeMocks.reloadCurrentView).not.toHaveBeenCalled();

    // Once user blurs detail input, the deferred reload fires on the next retry tick.
    input.blur();
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(storeMocks.loadLists).toHaveBeenCalledTimes(1);
    expect(storeMocks.reloadCurrentView).toHaveBeenCalledWith({ background: true });
    expect(storeMocks.refreshTrashCounts).toHaveBeenCalledTimes(1);
  });
});
