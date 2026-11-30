import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TodoSidebar } from '../TodoSidebar';
import { useTodoStore } from '../../stores/useTodoStore';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, opts?: string | Record<string, unknown>) => {
      if (typeof opts === 'string') return opts;
      if (opts && typeof opts.defaultValue === 'string') return opts.defaultValue;
      return key;
    },
    i18n: { language: 'zh-CN' },
  }),
}));

describe('TodoSidebar + 新建列表 regression fix', () => {
  const createListMock = vi.fn(async (title: string) => ({
    id: `list_${title}`,
    title,
    sortOrder: 1,
    isDefault: false,
    isFavorite: false,
    createdAt: '',
    updatedAt: '',
  }));

  beforeEach(() => {
    vi.clearAllMocks();
    useTodoStore.setState({
      lists: [
        {
          id: 'inbox',
          title: '收件箱',
          sortOrder: 0,
          isDefault: true,
          isFavorite: false,
          createdAt: '',
          updatedAt: '',
        },
      ],
      activeListId: 'inbox',
      items: [],
      isLoadingItems: false,
      overdueCount: 0,
      workspaceView: 'todos',
      counts: null,
      trashCounts: null,
      filter: {
        view: 'all',
        search: '',
        showCompleted: false,
        sortBy: 'manual',
        priorityFilter: null,
      },
      createList: createListMock as never,
      refreshCounts: vi.fn(async () => undefined) as never,
      refreshTrashCounts: vi.fn(async () => undefined) as never,
      setActiveList: vi.fn() as never,
      setViewFilter: vi.fn() as never,
      setWorkspaceView: vi.fn() as never,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('keeps the + 新建列表 button visible without hover and creates a list without premature blur destruction', async () => {
    render(<TodoSidebar />);

    const newListBtn = screen.getByTestId('todo-sidebar-new-list-btn');
    expect(newListBtn.className).not.toContain('opacity-0');

    fireEvent.mouseDown(newListBtn);
    fireEvent.click(newListBtn);

    const input = screen.getByTestId('todo-sidebar-new-list-input') as HTMLInputElement;
    expect(input).toBeInTheDocument();

    // Immediate blur within grace window (e.g. drawer focus transition) must NOT destroy the input
    fireEvent.blur(input);
    expect(screen.getByTestId('todo-sidebar-new-list-input')).toBeInTheDocument();

    fireEvent.change(input, { target: { value: '高数期末冲刺' } });
    fireEvent.click(screen.getByTestId('todo-sidebar-new-list-confirm'));

    await waitFor(() => {
      expect(createListMock).toHaveBeenCalledWith('高数期末冲刺');
    });
  });
});
