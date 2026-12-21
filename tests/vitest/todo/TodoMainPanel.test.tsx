import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { TodoMainPanel } from '@/features/todo/components/TodoMainPanel';
import { useTodoStore } from '@/features/todo/stores/useTodoStore';
import { useViewStore } from '@/stores/viewStore';
import { ContainerSizeProvider } from '@/hooks/useBreakpoint';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, string>) => {
      if (vars?.date) return `${key}:${vars.date}`;
      return key;
    },
    i18n: { language: 'zh-CN' },
  }),
}));

vi.mock('@/features/pomodoro/components/PomodoroPanel', () => ({
  PomodoroPanel: () => null,
}));

function resetTodoStore() {
  useTodoStore.setState({
    lists: [],
    activeListId: null,
    items: [],
    selectedItemId: null,
    filter: {
      view: 'all',
      search: '',
      priorityFilter: null,
      showCompleted: false,
    },
    isLoadingLists: false,
    isLoadingItems: false,
    itemsLoadFailed: false,
    itemsRequestVersion: 0,
    error: null,
  });
}

function seedPendingItem(id = 'item-1', title = 'Pending item') {
  useTodoStore.setState({
    items: [
      {
        id,
        todoListId: 'list-1',
        title,
        status: 'pending',
        priority: 'none',
        tagsJson: '[]',
        sortOrder: 0,
        attachmentsJson: '[]',
        createdAt: '',
        updatedAt: '',
      },
    ] as any,
  });
}

describe('TodoMainPanel', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    // jsdom 未实现 scrollIntoView；键盘焦点行滚动依赖它
    Element.prototype.scrollIntoView = vi.fn();
    resetTodoStore();
    useViewStore.setState({ currentView: 'todo', previousView: null });
  });

  afterEach(() => {
    resetTodoStore();
    useViewStore.setState({ currentView: 'chat-v2', previousView: null });
  });

  it('renders completed items in the completed smart view even when showCompleted is false', () => {
    useTodoStore.setState({
      filter: {
        view: 'completed',
        search: '',
        priorityFilter: null,
        showCompleted: false,
      },
      items: [
        {
          id: 'done-1',
          todoListId: 'list-1',
          title: 'Completed item',
          status: 'completed',
          priority: 'none',
          tagsJson: '[]',
          sortOrder: 0,
          attachmentsJson: '[]',
          createdAt: '',
          updatedAt: '',
        },
      ] as any,
    });

    render(<TodoMainPanel />);

    expect(screen.getByText('Completed item')).toBeInTheDocument();
  });

  describe('keyboard shortcut scope', () => {
    const row = () => document.querySelector('[data-agent-entity="todo:item-1"]');

    it('moves keyboard focus with j in the legacy todo view', () => {
      seedPendingItem();
      render(<TodoMainPanel />);

      fireEvent.keyDown(document.body, { key: 'j' });

      expect(row()).toHaveAttribute('data-focused', 'true');
    });

    it('does not repeat destructive actions or consume IME and already handled shortcuts', () => {
      seedPendingItem();
      const { toggleItem, deleteItem } = useTodoStore.getState();
      const toggle = vi.fn(async () => {});
      const remove = vi.fn(async () => {});
      useTodoStore.setState({ toggleItem: toggle, deleteItem: remove });
      try {
        render(<TodoMainPanel />);
        fireEvent.keyDown(document.body, { key: 'j' });
        fireEvent.keyDown(document.body, { key: 'x', isComposing: true });
        fireEvent.keyDown(document.body, { key: ' ', keyCode: 229 });
        fireEvent.keyDown(document.body, { key: 'x', repeat: true });
        const handled = new KeyboardEvent('keydown', { key: 'x', bubbles: true, cancelable: true });
        handled.preventDefault();
        fireEvent(document.body, handled);
        fireEvent.keyDown(document.body, { key: 'Delete', repeat: true });
        expect(toggle).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
        fireEvent.keyDown(document.body, { key: 'x' });
        expect(toggle).toHaveBeenCalledExactlyOnceWith('item-1');
      } finally {
        useTodoStore.setState({ toggleItem, deleteItem });
      }
    });

    it('targets only the active workbench task inputs when a hidden panel is still mounted', () => {
      useTodoStore.setState({ activeListId: 'list-1' });
      render(
        <>
          <section hidden><input data-todo-quick-add /><input data-todo-search /></section>
          <section data-wb-window="" data-focused="">
            <div data-wb-sys-app="todo"><TodoMainPanel /></div>
          </section>
        </>,
      );
      const host = document.querySelector('[data-wb-sys-app="todo"]')!;
      fireEvent.keyDown(host, { key: 'n' });
      expect(host.querySelector('[data-todo-quick-add]')).toHaveFocus();
      fireEvent.keyDown(host, { key: '/' });
      expect(host.querySelector('[data-todo-search]')).toHaveFocus();
    });

    it.each([[360, 780], [430, 932], [844, 390], [540, 720]])(
      'keeps the draft and focuses the search in a %i × %i workbench window with a titlebar portal',
      (width, height) => {
        const reloadCurrentView = useTodoStore.getState().reloadCurrentView;
        useTodoStore.setState({ activeListId: 'list-1', inputDrafts: {}, reloadCurrentView: vi.fn(async () => {}) });
        const shell = (target?: HTMLElement) => (
          <section data-wb-window="" data-focused="">
            <header data-testid="titlebar" />
            <div data-wb-sys-app="todo">
              <ContainerSizeProvider width={width} height={height}>
                {target && <TodoMainPanel titlebarPortalTarget={target} />}
              </ContainerSizeProvider>
            </div>
          </section>
        );
        try {
          const { rerender } = render(shell());
          rerender(shell(screen.getByTestId('titlebar')));
          const host = document.querySelector('[data-wb-sys-app="todo"]')!;
          const draft = '整理笔记 · English speaking practice '.repeat(10);
          const add = screen.getByLabelText('todo:actions.quickAddPlaceholder');
          fireEvent.change(add, { target: { value: draft } });
          fireEvent.keyDown(host, { key: '/' });
          const search = screen.getByRole('searchbox', { name: 'todo:actions.search' });
          expect(search).toHaveFocus();
          if (width < 768) {
            fireEvent.keyDown(search, { key: 'Escape', isComposing: true });
            expect(search).toHaveFocus();
            fireEvent.keyDown(search, { key: 'Escape' });
            const trigger = screen.getByRole('button', { name: 'todo:actions.search' });
            expect(trigger).toHaveFocus();
            fireEvent.touchStart(trigger);
            fireEvent.touchEnd(trigger);
            fireEvent.click(trigger);
            expect(screen.getByRole('searchbox')).toHaveFocus();
            fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Escape' });
          }
          fireEvent.keyDown(host, { key: 'n' });
          expect(add).toHaveFocus();
          expect(add).toHaveValue(draft);
        } finally {
          useTodoStore.setState({ reloadCurrentView, inputDrafts: {} });
        }
      },
    );

    it('stays inert in other legacy views', () => {
      useViewStore.setState({ currentView: 'chat-v2', previousView: null });
      seedPendingItem();
      render(<TodoMainPanel />);

      fireEvent.keyDown(document.body, { key: 'j' });

      expect(row()).not.toHaveAttribute('data-focused');
    });

    it('works inside a focused workbench todo window even when currentView is not todo', () => {
      useViewStore.setState({ currentView: 'chat-v2', previousView: null });
      seedPendingItem();
      render(
        <section data-wb-window="" data-focused="">
          <div data-wb-sys-app="todo">
            <TodoMainPanel />
          </div>
        </section>,
      );

      fireEvent.keyDown(document.querySelector('[data-wb-sys-app="todo"]')!, { key: 'j' });

      expect(row()).toHaveAttribute('data-focused', 'true');
    });

    it('ignores keys when the hosting workbench window is not focused', () => {
      useViewStore.setState({ currentView: 'chat-v2', previousView: null });
      seedPendingItem();
      render(
        <section data-wb-window="">
          <div data-wb-sys-app="todo">
            <TodoMainPanel />
          </div>
        </section>,
      );

      fireEvent.keyDown(document.querySelector('[data-wb-sys-app="todo"]')!, { key: 'j' });

      expect(row()).not.toHaveAttribute('data-focused');
    });

    it('ignores keys originating outside the hosting workbench window', () => {
      // 即便 legacy 视图恰好是 todo，窗口化承载也只认窗内事件
      seedPendingItem();
      render(
        <section data-wb-window="" data-focused="">
          <div data-wb-sys-app="todo">
            <TodoMainPanel />
          </div>
        </section>,
      );

      fireEvent.keyDown(document.body, { key: 'j' });

      expect(row()).not.toHaveAttribute('data-focused');
    });
  });

  it('offers an inline retry instead of an empty or actionable stale view when a read fails', () => {
    const { reloadCurrentView, toggleItem } = useTodoStore.getState();
    const reload = vi.fn(async () => {});
    const toggle = vi.fn(async () => {});
    seedPendingItem();
    useTodoStore.setState({ activeListId: 'list-1', reloadCurrentView: reload, toggleItem: toggle });
    try {
      render(<TodoMainPanel />);
      fireEvent.keyDown(document.body, { key: 'j' });
      expect(screen.getByText(/1\s+todo:stats.pending/)).toBeInTheDocument();
      act(() => useTodoStore.setState({ isLoadingItems: true }));
      expect(screen.queryByText(/todo:stats.pending/)).toBeNull();
      expect(screen.getByRole('status', { name: 'common:loading' })).toBeInTheDocument();
      act(() => useTodoStore.setState({ itemsLoadFailed: true, isLoadingItems: false }));
      expect(screen.queryByText(/todo:stats.pending/)).toBeNull();
      expect(screen.getByRole('alert')).toHaveTextContent('todo:itemsLoadFailed');
      expect(screen.queryByText('Pending item')).toBeNull();
      expect(screen.queryByTestId('todo-empty-state')).toBeNull();
      fireEvent.keyDown(document.body, { key: 'x' });
      expect(toggle).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'common:retry' }));
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      useTodoStore.setState({ reloadCurrentView, toggleItem, itemsLoadFailed: false });
    }
  });

  it('advances the Today default and silently refreshes the list and counts on a new local day', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 59));
    const initial = useTodoStore.getState();
    const reload = vi.fn(async () => {});
    const counts = vi.fn(async () => {});
    useTodoStore.setState({
      activeListId: 'list-1', inputDrafts: {},
      filter: { ...initial.filter, view: 'today' },
      reloadCurrentView: reload, refreshCounts: counts,
    });
    try {
      render(<TodoMainPanel />);
      const input = screen.getByPlaceholderText('todo:actions.quickAddPlaceholder');
      act(() => input.focus());
      fireEvent.input(input, { target: { value: '分析错题' } });
      expect(screen.getByLabelText('todo:fields.dueDate')).toHaveValue('2026-12-31');
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(screen.getByLabelText('todo:fields.dueDate')).toHaveValue('2027-01-01');
      expect(input).toHaveValue('分析错题');
      expect(input).toHaveFocus();
      expect(reload).toHaveBeenCalledExactlyOnceWith({ background: true });
      expect(counts).toHaveBeenCalledTimes(1);
    } finally {
      useTodoStore.setState({ inputDrafts: {}, reloadCurrentView: initial.reloadCurrentView, refreshCounts: initial.refreshCounts });
      vi.useRealTimers();
    }
  });

  describe('today empty-state accomplishment feedback', () => {
    it('shows completed count badge, warm hint, and next-step actions when all today tasks are done', () => {
      useTodoStore.setState({
        lists: [{ id: 'list-1', title: 'Inbox', sortOrder: 0, isDefault: true, isFavorite: false, createdAt: '', updatedAt: '' }],
        activeListId: 'list-1',
        filter: {
          view: 'today',
          search: '',
          priorityFilter: null,
          showCompleted: false,
          sortBy: 'manual',
        },
        items: [
          {
            id: 'done-today-1',
            todoListId: 'list-1',
            title: '背完 50 个单词',
            status: 'completed',
            priority: 'none',
            tagsJson: '[]',
            sortOrder: 0,
            attachmentsJson: '[]',
            createdAt: '',
            updatedAt: '',
          },
          {
            id: 'done-today-2',
            todoListId: 'list-1',
            title: '完成线代第一章',
            status: 'completed',
            priority: 'high',
            tagsJson: '[]',
            sortOrder: 1,
            attachmentsJson: '[]',
            createdAt: '',
            updatedAt: '',
          },
        ] as any,
      });

      render(<TodoMainPanel />);

      expect(screen.getByText('todo:empty.todayClear')).toBeInTheDocument();
      expect(screen.getByTestId('todo-today-all-done-badge')).toBeInTheDocument();
      expect(screen.getByText('todo:empty.todayAllDoneHint')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'todo:empty.planUpcoming' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'todo:empty.reviewCompleted' })).toBeInTheDocument();
    });

    it('shows fresh empty state with quick-add focus button when today has zero tasks', () => {
      useTodoStore.setState({
        lists: [{ id: 'list-1', title: 'Inbox', sortOrder: 0, isDefault: true, isFavorite: false, createdAt: '', updatedAt: '' }],
        activeListId: 'list-1',
        filter: {
          view: 'today',
          search: '',
          priorityFilter: null,
          showCompleted: false,
          sortBy: 'manual',
        },
        items: [],
      });

      render(<TodoMainPanel />);

      expect(screen.queryByTestId('todo-today-all-done-badge')).toBeNull();
      expect(screen.getByText('todo:empty.todayClearHint')).toBeInTheDocument();
      const addFirstBtn = screen.getByRole('button', { name: 'todo:empty.addFirstToday' });
      fireEvent.click(addFirstBtn);
      expect(document.activeElement).toBe(document.querySelector('[data-todo-quick-add]'));
    });
  });
});
