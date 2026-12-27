import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as todoApi from '@/features/todo/api';
import type { TodoItem } from '@/features/todo/types';
import { useWindowStore } from '../../../core/windowStore';
import { useTodoTrashView } from '@/features/todo/components/TodoTrashDialog';
import { useTodoStore } from '@/features/todo/stores/useTodoStore';
import { handleTodoActivation } from '../todoActivation';

const add = (dueDate: string) => handleTodoActivation({
  windowId: 'todo', instanceKey: null, action: 'quickAdd', payload: { dueDate },
});

describe('calendar quick add', () => {
  let firstRead: Promise<void>;
  let finish: () => void;
  const load = vi.fn(async () => {});

  beforeEach(() => {
    firstRead = new Promise<void>(resolve => { finish = resolve; });
    load.mockReset().mockImplementationOnce(async () => {
      useTodoStore.setState(state => ({ itemsRequestVersion: state.itemsRequestVersion + 1 }));
      await firstRead;
    });
    useTodoStore.setState({
      lists: [{ id: 'course', title: '课程', isDefault: true, isFavorite: false, sortOrder: 0, createdAt: '', updatedAt: '' }],
      activeListId: 'course',
      loadItems: load,
      reloadCurrentView: vi.fn(async () => {}),
    });
  });

  afterEach(() => {
    useTodoStore.setState(useTodoStore.getInitialState(), true);
  });

  it('does not overwrite the newer selected day when the older read is last', async () => {
    const previous = add('2026-12-31');
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    await add('2027-01-01');
    finish();
    const result = await previous;
    expect(useTodoStore.getState().quickAddPreset?.dueDate).toBe('2027-01-01');
    expect(result.acknowledged).not.toBe(true);
  });

  it('does not apply an old date preset to another list after navigation', async () => {
    const previous = add('2026-12-31');
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    useTodoStore.getState().setActiveList('other');
    finish();
    await previous;
    expect(useTodoStore.getState().quickAddPreset).toBeNull();
  });
});

describe('Today queue activation', () => {
  const state = useTodoStore.getState;
  const trash = useTodoTrashView.getState;
  const close = vi.fn(useTodoTrashView.getInitialState().close);
  const activate = (action: string, payload: unknown) => handleTodoActivation({
    windowId: 'todo', instanceKey: null, action, payload,
  });
  const today = () => activate('showView', { view: 'today', fromTodayReview: true });
  const search = () => activate('search', { query: 'reading' });
  const reload = vi.fn(async () => {});
  const searchItems = vi.fn(async () => {});

  beforeEach(() => {
    vi.clearAllMocks();
    useTodoTrashView.setState({ isOpen: true, close });
    useTodoStore.setState({
      workspaceView: 'automations', activeListId: 'course',
      filter: { view: 'upcoming', search: 'tomorrow', priorityFilter: 'medium', sortBy: 'priority', showCompleted: true },
      reloadCurrentView: reload, searchItems,
    });
  });

  afterEach(() => {
    useTodoTrashView.setState(useTodoTrashView.getInitialState(), true);
    state().setSearch('');
    useTodoStore.setState(useTodoStore.getInitialState(), true);
    vi.useRealTimers();
  });

  it('opens the complete queue once and cancels the old search debounce', async () => {
    vi.useFakeTimers();
    state().setSearch('tomorrow');
    expect(await today()).toEqual({ handled: true, acknowledged: true });
    await vi.advanceTimersByTimeAsync(350);
    expect(trash().isOpen).toBe(false);
    expect(reload).toHaveBeenCalledOnce();
    expect(state()).toMatchObject({
      workspaceView: 'todos', activeListId: null,
      filter: { view: 'today', search: '', priorityFilter: null, sortBy: 'priority', showCompleted: true },
    });
  });

  it.each([
    { view: 'today' },
    { view: 'today', fromTodayReview: 'true' },
    { view: 'upcoming', fromTodayReview: true },
  ])('keeps ordinary filters for %o', async payload => {
    await activate('showView', payload);
    expect(state().filter).toMatchObject({ view: payload.view, search: 'tomorrow', priorityFilter: 'medium' });
  });

  it('lets a later search win before the queue starts reading', async () => {
    const [entry, later] = await Promise.all([today(), search()]);
    expect(state().filter.search).toBe('reading');
    expect(searchItems).toHaveBeenCalledExactlyOnceWith('reading');
    expect(reload).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
    expect(entry).toEqual({ handled: true });
    expect(later.acknowledged).toBe(true);
  });

  it('lets a later queue request win over a pending search', async () => {
    const [previous, entry] = await Promise.all([search(), today()]);
    expect(state().filter).toMatchObject({ view: 'today', search: '', priorityFilter: null });
    expect(previous.acknowledged).not.toBe(true);
    expect(entry.acknowledged).toBe(true);
  });

  it('keeps search and priority changes made while the queue is opening', async () => {
    const entry = today();
    state().setSearch('reading');
    state().setPriorityFilter('high');
    expect(await entry).toEqual({ handled: true });
    expect(state().filter).toMatchObject({ search: 'reading', priorityFilter: 'high' });
    expect(close).not.toHaveBeenCalled();
  });

  it('still combines search and priority when both arrive together', async () => {
    await Promise.all([search(), activate('setFilters', { priority: 'high' })]);
    expect(state().filter).toMatchObject({ search: 'reading', priorityFilter: 'high' });
  });

  it('preserves a concurrent search when switching ordinary views', async () => {
    await Promise.all([search(), activate('showView', { view: 'today' })]);
    expect(state().filter).toMatchObject({ view: 'today', search: 'reading', priorityFilter: 'medium' });
  });

  it('lets a newer ordinary view keep both original filters', async () => {
    const [entry, later] = await Promise.all([today(), activate('showView', { view: 'today' })]);
    expect(state().filter).toMatchObject({ view: 'today', search: 'tomorrow', priorityFilter: 'medium' });
    expect(entry.acknowledged).not.toBe(true);
    expect(later.acknowledged).toBe(true);
    expect(close).toHaveBeenCalledOnce();
  });

  it('runs only the latest of two simultaneous queue entries', async () => {
    const [first, second] = await Promise.all([today(), today()]);
    expect(first.acknowledged).not.toBe(true);
    expect(second.acknowledged).toBe(true);
    expect(close).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
  });

  it('ignores invalid views while the queue is opening', async () => {
    const [entry, invalid] = await Promise.all([today(), activate('showView', { view: 'unknown' })]);
    expect(invalid.code).toBe('INVALID_ARGS');
    expect(entry.acknowledged).toBe(true);
    expect(state().filter.search).toBe('');
  });

  it.each(['same query', 'different then same', 'debounce'])(
    'does not acknowledge a stale search after %s starts another read',
    async scenario => {
      vi.useFakeTimers();
      const initial = useTodoStore.getInitialState();
      useTodoStore.setState({
        searchItems: initial.searchItems,
        reloadCurrentView: initial.reloadCurrentView,
        refreshOverdueCount: vi.fn(async () => {}),
      });
      const first = Promise.withResolvers<TodoItem[]>();
      const latest = Promise.withResolvers<TodoItem[]>();
      const read = vi.spyOn(todoApi, 'searchTodoItems').mockReturnValueOnce(first.promise);
      try {
        const earlier = search();
        await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
        if (scenario === 'different then same') {
          read.mockResolvedValueOnce([]);
          await activate('search', { query: 'tomorrow' });
        }
        read.mockReturnValueOnce(latest.promise);
        const later = scenario === 'debounce' ? null : search();
        if (!later) await vi.advanceTimersByTimeAsync(350);
        const expectedCalls = scenario === 'different then same' ? 3 : 2;
        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(expectedCalls));
        expect(read).toHaveBeenLastCalledWith('reading');
        if (later) {
          latest.resolve([]);
          expect((await later).acknowledged).toBe(true);
        }
        first.resolve([]);
        expect(await earlier).toEqual({ handled: true });
        if (!later) {
          expect(state().isLoadingItems).toBe(true);
          latest.reject(new Error('search failed'));
          await vi.advanceTimersByTimeAsync(0);
          expect(state().itemsLoadFailed).toBe(true);
        }
      } finally {
        read.mockRestore();
      }
    },
  );

  it.each(['showView', 'search'])('does not acknowledge %s after the target window closes', async action => {
    const desk = useWindowStore.getState();
    const windowId = desk.openWindow({ typeId: 'todo' });
    const closeWindow = async () => { desk.closeWindow(windowId); };
    useTodoStore.setState({ reloadCurrentView: closeWindow, searchItems: closeWindow });
    try {
      const payload = action === 'showView' ? { view: 'today', fromTodayReview: true } : { query: 'reading' };
      const result = await handleTodoActivation({ windowId, instanceKey: null, action, payload });
      expect(useWindowStore.getState().windows[windowId]).toBeUndefined();
      expect(result).toEqual({ handled: true });
    } finally {
      desk.closeWindow(windowId);
    }
  });

  it('does not acknowledge a failed read even when the view is today', async () => {
    reload.mockImplementationOnce(async () => { useTodoStore.setState({ itemsLoadFailed: true }); });
    expect(await today()).toEqual({ handled: true });
    expect(state().filter.view).toBe('today');
  });

  it('does not acknowledge a queue if closing trash fails', async () => {
    close.mockImplementationOnce(() => { throw new Error('trash unavailable'); });
    expect(await today()).toEqual({ handled: true });
    expect(trash().isOpen).toBe(true);
  });

  it('does not acknowledge a queue hidden by a later navigation to trash', async () => {
    reload.mockImplementationOnce(async () => { trash().open(); });
    expect(await today()).toEqual({ handled: true });
    expect(trash().isOpen).toBe(true);
  });

  it('preserves a new search and filter while the queue is loading', async () => {
    let release!: () => void;
    reload.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const entry = today();
    await vi.waitFor(() => expect(reload).toHaveBeenCalled());
    state().setSearch('reading');
    state().setPriorityFilter('high');
    release();
    expect(await entry).toEqual({ handled: true });
    expect(state().filter).toMatchObject({ search: 'reading', priorityFilter: 'high' });
  });
});
