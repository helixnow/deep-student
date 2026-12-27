import React from 'react';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const breakpoint = vi.hoisted(() => ({ isSmallScreen: false }));

vi.mock('@/features/workbench/core/workbenchBus', () => ({
  workbenchBus: { isEnabled: () => false },
}));
vi.mock('@/hooks/useBreakpoint', () => ({
  useBreakpoint: () => breakpoint,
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
  TodoMainPanel: () => <div data-testid="todo-main-panel-stub" />,
  MobileDetailOverlay: ({ open, children }: { open: boolean; children: React.ReactNode }) => open ? children : null,
}));
vi.mock('../TodoTrashDialog', async original => ({
  ...await original<typeof import('../TodoTrashDialog')>(),
  TodoTrashScreen: () => <div data-testid="mobile-trash" />,
  TodoTrashWorkspace: () => null,
}));
vi.mock('../TodoAutomationWorkspace', () => ({
  TodoAutomationWorkspace: () => null,
}));
vi.mock('../../stores/useAutomationStore', () => ({
  useAutomationStore: (selector: (s: { count: number; max: number }) => unknown) =>
    selector({ count: 0, max: 20 }),
}));
vi.mock('../../api', async original => ({
  ...await original<typeof import('../../api')>(),
  ensureInbox: vi.fn(async () => ({ id: 'inbox' })),
  listTodoLists: vi.fn(async () => [{ id: 'inbox', isDefault: true }]),
  listTodoItems: vi.fn(async () => [{ id: 'tomorrow', title: 'Read tomorrow', status: 'pending' }]),
  listUpcomingItems: vi.fn(async () => []),
  getTodoItem: vi.fn(async () => ({ id: 'tomorrow', title: 'Read tomorrow', todoListId: 'inbox', status: 'pending' })),
  listTodayItems: vi.fn(async () => [{ id: 'reading', title: 'Read today', status: 'pending' }]),
  searchTodoItems: vi.fn(async () => [{ id: 'tomorrow', title: 'Read tomorrow', status: 'pending' }]),
  getActiveTodoSummary: vi.fn(async () => ({ stats: { overdueCount: 0 } })),
  getTodoCountsSnapshot: vi.fn(),
  getTodoTrashCounts: vi.fn(async () => ({ deletedItems: 0, deletedLists: 0 })),
}));

import * as api from '../../api';
import { useTodoStore } from '../../stores/useTodoStore';
import { APP_EVENTS, addAppEventListener, dispatchAppEvent } from '@/events';
import { usePendingTodoToday } from '@/events/todoNavigation';
import { useViewStore } from '@/stores/viewStore';
import { openTodayReviewTarget } from '@/features/learning-today/openTodayReview';
import { openTodoItem } from '../../openTodoItem';
import { activateTodoAutomations, activateTodoList, activateTodoSmartView, todoHotkeyHint } from '../todoShellNav';
import { TodoSidebar } from '../TodoSidebar';
import { useTodoTrashView } from '../TodoTrashDialog';
import { TodoContentView } from '../TodoContentView';

const state = useTodoStore.getState;
const closeTrash = vi.fn(useTodoTrashView.getInitialState().close);
const clickToday = async () => {
  openTodayReviewTarget('todos');
  await vi.dynamicImportSettled();
};
const commit = (view: 'todo' | 'settings') => useViewStore.getState().setCurrentView(view);
let acceptNavigation: boolean;
let commitNavigation: boolean;
let stopShell: () => void;

describe('TodoContentView — Today Learning direct entry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    breakpoint.isSmallScreen = false;
    useTodoTrashView.setState({ close: closeTrash });
    localStorage.clear();
    acceptNavigation = commitNavigation = true;
    stopShell = addAppEventListener(APP_EVENTS.NAVIGATE_TO_VIEW, ({ view }) => {
      if (!acceptNavigation || (view !== 'todo' && view !== 'settings')) return;
      const from = useViewStore.getState().currentView;
      if (from === view) return;
      dispatchAppEvent(APP_EVENTS.VIEW_SWITCHED, { from, to: view });
      if (commitNavigation) commit(view);
    });
  });

  afterEach(() => {
    cleanup();
    stopShell();
    dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, { view: 'settings' });
    useViewStore.setState(useViewStore.getInitialState(), true);
    vi.useRealTimers();
    useTodoStore.setState(useTodoStore.getInitialState(), true);
    useTodoTrashView.setState(useTodoTrashView.getInitialState(), true);
  });

  it('opens the requested list once and allows later sidebar navigation until a new launch', async () => {
    const setActiveList = vi.fn();
    const setViewFilter = vi.fn();
    useTodoStore.setState({ setActiveList, setViewFilter, initialize: vi.fn(async () => {}) });
    const { rerender } = render(<TodoContentView todoListId="study" />);
    await waitFor(() => expect(setActiveList).toHaveBeenCalledWith('study'));
    act(() => useTodoStore.setState({ activeListId: 'study' }));
    rerender(<TodoContentView todoListId="study" />);
    setActiveList.mockClear();

    act(() => useTodoStore.setState({ activeListId: null, filter: { ...state().filter, view: 'today' } }));
    rerender(<TodoContentView todoListId="study" />);
    expect(setActiveList).not.toHaveBeenCalled();
    expect(setViewFilter).not.toHaveBeenCalled();

    rerender(<TodoContentView todoListId="work" />);
    expect(setActiveList).toHaveBeenCalledWith('work');
    expect(setViewFilter).toHaveBeenCalledWith('all');
  });

  it('opens the whole queue on mount without rerunning the previous search during initialization', async () => {
    useTodoStore.setState({
      hasUserSelectedView: true,
      workspaceView: 'automations',
      activeListId: 'inbox',
      filter: { view: 'upcoming', search: 'tomorrow', priorityFilter: 'medium', sortBy: 'priority', showCompleted: true },
    });
    useTodoTrashView.getState().open();
    await clickToday();

    await act(async () => { render(<TodoContentView />); });
    expect(useTodoTrashView.getState().isOpen).toBe(false);

    expect(localStorage.getItem('todo.pendingSmartView')).toBeNull();
    expect(closeTrash).toHaveBeenCalledOnce();
    expect(api.searchTodoItems).not.toHaveBeenCalled();
    expect(api.listTodayItems).toHaveBeenCalledExactlyOnceWith(true);
    expect(state()).toMatchObject({
      workspaceView: 'todos', activeListId: null, items: [{ id: 'reading' }],
      filter: { view: 'today', search: '', priorityFilter: null, sortBy: 'priority', showCompleted: true },
    });
  });

  it('consumes a mounted entry once and cancels the old debounce without changing ordinary navigation', async () => {
    vi.useFakeTimers();
    await act(async () => { render(<TodoContentView />); });
    const navigate = () => dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, { view: 'todo' });
    await act(async () => {
      state().setPriorityFilter('medium');
      state().setSearch('tomorrow');
      state().setViewFilter('today');
      navigate();
    });
    expect(state().filter).toMatchObject({ search: 'tomorrow', priorityFilter: 'medium' });
    expect(state().items[0].id).toBe('tomorrow');
    expect(api.listTodayItems).not.toHaveBeenCalled();
    vi.mocked(api.searchTodoItems).mockClear();

    await act(clickToday);
    await act(async () => { await vi.advanceTimersByTimeAsync(350); });
    expect(localStorage.getItem('todo.pendingSmartView')).toBeNull();
    expect(api.searchTodoItems).not.toHaveBeenCalled();
    expect(api.listTodayItems).toHaveBeenCalledExactlyOnceWith(false);
    expect(state().filter).toMatchObject({ view: 'today', search: '', priorityFilter: null });
    expect(state().items[0].id).toBe('reading');

    act(() => { state().setPriorityFilter('high'); navigate(); });
    expect(state().filter.priorityFilter).toBe('high');
    expect(closeTrash).toHaveBeenCalledOnce();
  });

  it('does not consume an old persisted signal on either a workbench or plain mount', async () => {
    localStorage.setItem('todo.pendingSmartView', 'today');
    await act(async () => {
      render(<div data-wb-sys-app="todo"><TodoContentView initialView="automations" /></div>);
    });
    expect(state().workspaceView).toBe('automations');
    cleanup();
    commit('todo');
    await act(async () => { render(<TodoContentView />); });
    expect(api.listTodayItems).not.toHaveBeenCalled();
    expect(closeTrash).not.toHaveBeenCalled();
  });

  it('preserves a filter chosen after entry while inbox setup is still pending', async () => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(api.ensureInbox).mockImplementationOnce(async () => {
      await pending;
      return (await api.listTodoLists())[0];
    });
    await clickToday();
    render(<TodoContentView />);
    const entered = state().filter.view;
    await act(async () => { state().setPriorityFilter('high'); release(); });
    expect(entered).toBe('today');
    expect(state().filter).toMatchObject({ view: 'today', priorityFilter: 'high' });
    expect(api.listTodayItems).toHaveBeenCalledTimes(1);
  });

  it.each(['interruption', 'same-view navigation', 'side', 'automation', 'same automation', 'same list', 'focus', 'search', 'priority'] as const)(
    'drops an unmounted entry after a later %s', async action => {
      useTodoStore.setState({
        hasUserSelectedView: true,
        workspaceView: action === 'same automation' ? 'automations' : 'todos',
        activeListId: action === 'same list' ? 'inbox' : null,
        filter: { ...state().filter, view: action === 'same list' ? 'all' : 'today', search: 'tomorrow', priorityFilter: 'medium' },
      });
      await clickToday();
      if (action === 'interruption') dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, { view: 'settings' });
      if (action === 'interruption' || action === 'same-view navigation') {
        dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, { view: 'todo' });
      }
      if (action === 'side') activateTodoSmartView('upcoming');
      if (action === 'automation' || action === 'same automation') activateTodoAutomations();
      if (action === 'same list') activateTodoList('inbox');
      if (action === 'focus') await openTodoItem('tomorrow');
      if (action === 'search') {
        vi.useFakeTimers();
        state().setSearch('reading');
        await vi.advanceTimersByTimeAsync(350);
      }
      if (action === 'priority') state().setPriorityFilter('high');
      const { workspaceView, filter, selectedItemId } = state();
      closeTrash.mockClear();

      await act(async () => { render(<TodoContentView />); });
      expect(state()).toMatchObject({ workspaceView, filter, selectedItemId });
      expect(api.listTodayItems).not.toHaveBeenCalled();
      expect(closeTrash).not.toHaveBeenCalled();
    },
  );

  it.each(['shortcut', 'sidebar click', 'sidebar reselection'])('keeps a later trash %s before the page mounts', async action => {
    const filter = { ...state().filter, view: 'upcoming', search: 'tomorrow', priorityFilter: 'medium' } as const;
    useTodoStore.setState({ hasUserSelectedView: true, filter });
    if (action === 'sidebar reselection') useTodoTrashView.getState().open();
    await clickToday();
    const sidebar = render(<TodoSidebar />);
    expect(usePendingTodoToday.getState()).not.toBeNull();
    if (action === 'shortcut') {
      const host = sidebar.getByRole('navigation');
      host.getClientRects = () => [new DOMRect(0, 0, 200, 700)] as unknown as DOMRectList;
      expect(fireEvent.keyDown(document.body, { code: 'Digit8', metaKey: true })).toBe(false);
    } else {
      fireEvent.click(sidebar.getByTitle(title => title.endsWith(todoHotkeyHint(8))));
    }
    expect(useTodoTrashView.getState().isOpen).toBe(true);
    expect(usePendingTodoToday.getState()).toBeNull();
    await act(async () => { render(<TodoContentView />); });
    expect(useTodoTrashView.getState().isOpen).toBe(true);
    expect(state().filter).toEqual(filter);
    expect(api.listTodayItems).not.toHaveBeenCalled();
  });

  it('keeps the mobile trash screen chosen before a delayed route commit', async () => {
    breakpoint.isSmallScreen = true;
    commitNavigation = false;
    const page = render(<TodoContentView />);
    await act(clickToday);
    expect(usePendingTodoToday.getState()).not.toBeNull();
    fireEvent.click(page.getByTitle(title => title.endsWith(todoHotkeyHint(8))));
    expect(page.getByTestId('mobile-trash')).toBeTruthy();
    expect(usePendingTodoToday.getState()).toBeNull();
    await act(async () => { commit('todo'); });
    expect(page.getByTestId('mobile-trash')).toBeTruthy();
    expect(api.listTodayItems).not.toHaveBeenCalled();
  });

  it('waits for a committed classic route before changing a kept-alive Todo page', async () => {
    commitNavigation = false;
    await act(async () => { render(<TodoContentView />); });
    act(() => state().setPriorityFilter('medium'));
    await act(clickToday);
    expect(state().filter.priorityFilter).toBe('medium');
    expect(api.listTodayItems).not.toHaveBeenCalled();
    await act(async () => { commit('todo'); });
    expect(state().filter).toMatchObject({ view: 'today', priorityFilter: null });
    expect(api.listTodayItems).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('respects a selection made immediately after the click without waiting for another module', async () => {
    openTodayReviewTarget('todos');
    state().setPriorityFilter('high');
    await vi.dynamicImportSettled();
    await act(async () => { render(<TodoContentView />); });
    expect(state().filter.priorityFilter).toBe('high');
    expect(api.listTodayItems).not.toHaveBeenCalled();
  });

  it('releases a request cancelled synchronously during registration', async () => {
    const stop = usePendingTodoToday.subscribe((current, previous) => {
      if (current && !previous) state().setPriorityFilter('high');
    });
    try {
      await clickToday();
      expect(usePendingTodoToday.getState()).toBeNull();
      expect(state().filter.priorityFilter).toBe('high');
    } finally {
      stop();
    }
  });

  it('does not override a detour immediately after opening Today', async () => {
    openTodayReviewTarget('todos');
    dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, { view: 'settings' });
    await vi.dynamicImportSettled();
    expect(useViewStore.getState().currentView).toBe('settings');
    expect(usePendingTodoToday.getState()).toBeNull();
  });

  it('does not reuse a rejected navigation on the next ordinary visit', async () => {
    acceptNavigation = false;
    state().setPriorityFilter('high');
    await clickToday();
    commit('todo');
    await act(async () => { render(<TodoContentView />); });
    expect(state().filter.priorityFilter).toBe('high');
    expect(api.listTodayItems).not.toHaveBeenCalled();
  });
});
