import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_EVENTS, addAppEventListener, dispatchAppEvent } from '@/events';
import { useTodoStore } from '@/features/todo/stores/useTodoStore';
import { takePendingTodoToday, usePendingTodoToday } from '@/events/todoNavigation';

const { launch, isEnabled, activateDetailed, openDueNotesReview, flashcards } = vi.hoisted(() => ({
  launch: vi.fn(),
  isEnabled: vi.fn(),
  activateDetailed: vi.fn(async () => ({ delivered: true, result: { handled: true } })),
  openDueNotesReview: vi.fn(),
  flashcards: { screen: 'library', setScreen: vi.fn() },
}));
vi.mock('@/features/workbench/core/workbenchBus', () => ({ workbenchBus: { launch, isEnabled, activateDetailed } }));
vi.mock('../todayLearning', () => ({ openDueNotesReview }));
vi.mock('@/features/flashcards/store/fsrsReviewStore', () => ({
  useFsrsReviewStore: { getState: () => flashcards },
}));

import { openResourceLibrary, openTodayReviewTarget } from '../openTodayReview';
import { closeDueMistakesReview, isDueMistakesReviewOpen } from '../dueMistakesReview';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('openTodayReviewTarget', () => {
  const navigations: Array<{ view?: string }> = [];
  let stopListening: () => void;

  beforeEach(() => {
    vi.clearAllMocks();
    navigations.length = 0;
    flashcards.screen = 'library';
    closeDueMistakesReview();
    stopListening = addAppEventListener(APP_EVENTS.NAVIGATE_TO_VIEW, detail => navigations.push(detail));
  });
  afterEach(() => stopListening());

  it('opens the flashcards Today screen on the study desktop, where classic view events go nowhere', async () => {
    isEnabled.mockReturnValue(true);
    openTodayReviewTarget('cards');
    await flush();
    expect(activateDetailed).toHaveBeenCalledWith(expect.objectContaining({
      typeId: 'flashcards',
      action: 'showScreen',
      payload: { screen: 'today' },
      fallbackLaunch: expect.objectContaining({ typeId: 'flashcards', payload: { screen: 'today' } }),
    }));
    expect(navigations).toEqual([]);
  });

  it('does not interrupt a running flashcards session, only brings the window forward', async () => {
    isEnabled.mockReturnValue(true);
    flashcards.screen = 'session';
    openTodayReviewTarget('cards');
    await flush();
    expect(launch).toHaveBeenCalledWith({ typeId: 'flashcards', reason: 'api' });
    expect(activateDetailed).not.toHaveBeenCalled();
  });

  it('keeps the classic view navigation and lands on Today when the study desktop is off', async () => {
    isEnabled.mockReturnValue(false);
    openTodayReviewTarget('cards');
    await flush();
    expect(flashcards.setScreen).toHaveBeenCalledWith('today');
    expect(launch).not.toHaveBeenCalled();
    expect(navigations).toEqual([{ view: 'flashcards' }]);
  });

  it('still navigates to flashcards in the classic shell when the Today screen cannot be selected', async () => {
    isEnabled.mockReturnValue(false);
    flashcards.setScreen.mockImplementationOnce(() => { throw new Error('store unavailable'); });
    openTodayReviewTarget('cards');
    await flush();
    expect(launch).not.toHaveBeenCalled();
    expect(navigations).toEqual([{ view: 'flashcards' }]);
  });

  it('opens due notes in the files window on the study desktop', () => {
    isEnabled.mockReturnValue(true);
    openTodayReviewTarget('notes');
    const opener = openDueNotesReview.mock.calls[0][0] as () => void;
    opener();
    expect(launch).toHaveBeenCalledWith({ typeId: 'files', reason: 'api' });
  });

  it('lets the classic shell use its own learning-hub navigation for notes', () => {
    isEnabled.mockReturnValue(false);
    openTodayReviewTarget('notes');
    expect(openDueNotesReview).toHaveBeenCalledWith(undefined);
  });

  it('starts the cross-question-set mistakes review in both shells', () => {
    isEnabled.mockReturnValue(true);
    openTodayReviewTarget('mistakes');
    expect(isDueMistakesReviewOpen()).toBe(true);
    expect(launch).not.toHaveBeenCalled();
    expect(navigations).toEqual([]);
  });

  it('requests the complete Today queue without changing filters if delivery fails', async () => {
    const before = useTodoStore.getState();
    activateDetailed.mockResolvedValueOnce({ delivered: false, result: { handled: false } });
    isEnabled.mockReturnValue(true);
    openTodayReviewTarget('todos');
    expect(useTodoStore.getState()).toBe(before);
    await flush();
    expect(useTodoStore.getState()).toBe(before);
    expect(usePendingTodoToday.getState()).toBeNull();
    expect(launch).not.toHaveBeenCalled();
    expect(activateDetailed).toHaveBeenCalledWith(expect.objectContaining({
      typeId: 'todo',
      action: 'showView',
      payload: { view: 'today', fromTodayReview: true },
      fallbackLaunch: expect.objectContaining({ typeId: 'todo' }),
    }));
    expect(navigations).toEqual([]);
  });

  it('navigates synchronously without leaving a persistent view override in the classic shell', () => {
    isEnabled.mockReturnValue(false);
    localStorage.removeItem('todo.pendingSmartView');
    openTodayReviewTarget('todos');
    expect(localStorage.getItem('todo.pendingSmartView')).toBeNull();
    expect(navigations).toEqual([{ view: 'todo' }]);
  });

  it('lets a late page take only the current request once and removes its listeners', () => {
    isEnabled.mockReturnValue(false);
    const stop = addAppEventListener(APP_EVENTS.NAVIGATE_TO_VIEW, ({ view }) => {
      if (view === 'todo') dispatchAppEvent(APP_EVENTS.VIEW_SWITCHED, { from: 'chat-v2', to: view });
    });
    const added = vi.spyOn(window, 'addEventListener');
    const removed = vi.spyOn(window, 'removeEventListener');
    try {
      openTodayReviewTarget('todos');
      dispatchAppEvent(APP_EVENTS.WORKBENCH_MODE_CHANGED, { enabled: true });
      expect(usePendingTodoToday.getState()).toBeNull();
      openTodayReviewTarget('todos');
      dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, { view: 'settings' });
      expect(usePendingTodoToday.getState()).toBeNull();
      openTodayReviewTarget('todos');
      const previous = usePendingTodoToday.getState();
      openTodayReviewTarget('todos');
      const latest = usePendingTodoToday.getState();
      expect(previous).not.toBeNull();
      expect(latest).not.toBe(previous);
      expect(takePendingTodoToday(previous)).toBe(false);
      expect(takePendingTodoToday(latest)).toBe(true);
      expect(takePendingTodoToday(latest)).toBe(false);
      expect(usePendingTodoToday.getState()).toBeNull();
      expect(added.mock.calls.length).toBeGreaterThan(0);
      for (const [type, listener] of added.mock.calls) {
        expect(removed.mock.calls.some(([name, fn]) => name === type && fn === listener)).toBe(true);
      }
    } finally {
      added.mockRestore();
      removed.mockRestore();
      stop();
      dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, { view: 'settings' });
    }
  });
});

describe('openResourceLibrary', () => {
  const navigations: unknown[] = [];
  let stopListening: () => void;

  beforeEach(() => {
    vi.clearAllMocks();
    navigations.length = 0;
    stopListening = addAppEventListener(APP_EVENTS.NAVIGATE_TO_VIEW, (detail, event) => {
      navigations.push([event.constructor.name, detail]);
    });
  });
  afterEach(() => stopListening());

  it('opens the files window on the study desktop', () => {
    isEnabled.mockReturnValue(true);
    openResourceLibrary();
    expect(launch).toHaveBeenCalledWith({ typeId: 'files', reason: 'api' });
    expect(navigations).toEqual([]);
  });

  it('navigates the classic shell to the learning hub', () => {
    isEnabled.mockReturnValue(false);
    openResourceLibrary();
    expect(launch).not.toHaveBeenCalled();
    expect(navigations).toEqual([['CustomEvent', { view: 'learning-hub' }]]);
  });
});
