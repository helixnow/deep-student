import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown> | string) =>
      typeof opts === 'string'
        ? opts
        : (opts?.defaultValue as string) || key,
    i18n: { language: 'zh-CN' },
  }),
}));

import { useTodoStore } from '../../../stores/useTodoStore';
import { TodoQuickAdd } from '../TodoQuickAdd';

describe('TodoQuickAdd deferred blur collapse (DEFECT-4)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useTodoStore.setState({
      lists: [
        {
          id: 'tdl_inbox',
          title: 'Inbox',
          isDefault: true,
          sortOrder: 0,
          isFavorite: false,
          createdAt: '',
          updatedAt: '',
        } as never,
      ],
      activeListId: null,
      quickAddPreset: null,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('defers collapsing on blur so clicking a sprint button directly underneath is never swallowed', () => {
    const onSprintClick = vi.fn();

    render(
      <div>
        <TodoQuickAdd />
        <button type="button" data-testid="below-sprint-btn" onClick={onSprintClick}>
          开始今日冲刺
        </button>
      </div>,
    );

    const input = screen.getByPlaceholderText('todo:actions.quickAddPlaceholder');
    fireEvent.focus(input);
    // Priority segmented control is rendered only when expanded
    expect(screen.getByRole('radiogroup', { name: 'todo:fields.priority' })).toBeInTheDocument();

    const sprintBtn = screen.getByTestId('below-sprint-btn');
    // Simulate mousedown blurring the input before mouseup/click completes
    fireEvent.mouseDown(sprintBtn);
    fireEvent.blur(input, { relatedTarget: sprintBtn });

    // Must remain expanded synchronously so layout does not shift before click completes
    expect(screen.getByRole('radiogroup', { name: 'todo:fields.priority' })).toBeInTheDocument();

    fireEvent.click(sprintBtn);
    expect(onSprintClick).toHaveBeenCalledTimes(1);

    // After the defer window elapses with focus outside, the empty bar collapses cleanly
    act(() => {
      vi.advanceTimersByTime(160);
    });
    expect(screen.queryByRole('radiogroup', { name: 'todo:fields.priority' })).toBeNull();
  });

  it('cancels deferred collapse if focus returns inside TodoQuickAdd before timeout', () => {
    render(<TodoQuickAdd />);
    const input = screen.getByPlaceholderText('todo:actions.quickAddPlaceholder');
    fireEvent.focus(input);
    expect(screen.getByRole('radiogroup', { name: 'todo:fields.priority' })).toBeInTheDocument();

    fireEvent.blur(input, { relatedTarget: null });
    act(() => {
      vi.advanceTimersByTime(60);
    });
    fireEvent.focus(input);
    act(() => {
      vi.advanceTimersByTime(200);
    });

    expect(screen.getByRole('radiogroup', { name: 'todo:fields.priority' })).toBeInTheDocument();
  });
});
