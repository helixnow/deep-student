import React from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { TodoItem } from '../../types';
import { RowPriorityMenu } from '../main/RowPriorityMenu';
import { RescheduleMenu } from '../main/RescheduleMenu';
import { TodoItemRow } from '../main/TodoItemRow';

const makeItem = (overrides: Partial<TodoItem> = {}): TodoItem => ({
  id: 'ti_test_1',
  todoListId: 'tdl_inbox',
  title: '完成线性代数习题',
  status: 'pending',
  priority: 'medium',
  dueDate: '2026-11-25',
  tagsJson: '[]',
  sortOrder: 0,
  attachmentsJson: '[]',
  createdAt: '2026-11-24T00:00:00Z',
  updatedAt: '2026-11-24T00:00:00Z',
  ...overrides,
});

describe('TodoItemRow detail & completion separation (W8B-09)', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('prefers-reduced-motion'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    );
  });

  it('keeps priority choices keyboard navigable and returns focus on Escape', () => {
    render(<RowPriorityMenu item={makeItem()} />);
    const opener = screen.getByRole('button');
    fireEvent.click(opener);
    const choices = screen.getAllByRole('menuitemradio');
    expect(choices[2]).toHaveFocus();
    fireEvent.keyDown(choices[2], { key: 'ArrowDown' });
    expect(choices[3]).toHaveFocus();
    fireEvent.keyDown(choices[3], { key: 'Escape' });
    expect(opener).toHaveFocus();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('moves through rescheduling options and across calendar months without selecting a date', () => {
    render(<RescheduleMenu item={makeItem({ dueDate: '2026-11-30' })} />);
    const opener = screen.getByRole('button');
    fireEvent.click(opener);
    const choices = screen.getAllByRole('menuitem');
    expect(choices[0]).toHaveFocus();
    fireEvent.keyDown(choices[0], { key: 'ArrowDown' });
    expect(choices[1]).toHaveFocus();
    const initialDay = screen.getByRole('gridcell', { name: '2026-11-30' });
    initialDay.focus();
    expect(screen.getAllByRole('gridcell').filter(cell => cell.tabIndex === 0)).toEqual([initialDay]);
    fireEvent.keyDown(initialDay, { key: 'ArrowRight' });
    expect(document.activeElement).toHaveAttribute('aria-label', '2026-12-01');
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toHaveAttribute('aria-label', '2026-12-08');
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(opener).toHaveFocus();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('clicking the task title opens detail/subtasks and never marks it complete', () => {
    const onToggle = vi.fn();
    const onSelect = vi.fn();
    const onDelete = vi.fn();

    render(
      <TodoItemRow
        item={makeItem()}
        onToggle={onToggle}
        onSelect={onSelect}
        onDelete={onDelete}
        isSelected={false}
      />,
    );

    fireEvent.click(screen.getByTestId('todo-row-title-ti_test_1'));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith('ti_test_1');
    expect(onToggle).not.toHaveBeenCalled();
  });

  it('exposes a visible accessible detail trigger button that opens detail without toggling', () => {
    const onToggle = vi.fn();
    const onSelect = vi.fn();
    const onDelete = vi.fn();

    render(
      <TodoItemRow
        item={makeItem()}
        onToggle={onToggle}
        onSelect={onSelect}
        onDelete={onDelete}
        isSelected={false}
      />,
    );

    const detailBtn = screen.getByTestId('todo-row-detail-ti_test_1');
    expect(detailBtn).toBeTruthy();
    fireEvent.click(detailBtn);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith('ti_test_1');
    expect(onToggle).not.toHaveBeenCalled();
  });

  it('clicking only the checkbox toggles completion and does not open detail', () => {
    const onToggle = vi.fn();
    const onSelect = vi.fn();
    const onDelete = vi.fn();

    render(
      <TodoItemRow
        item={makeItem()}
        onToggle={onToggle}
        onSelect={onSelect}
        onDelete={onDelete}
        isSelected={false}
      />,
    );

    fireEvent.click(screen.getByTestId('todo-row-toggle-ti_test_1'));
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onToggle).toHaveBeenCalledWith('ti_test_1');
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('S4-10: displays linked completedPomodoros count on row even without estimatedPomodoros', () => {
    render(
      <TodoItemRow
        item={makeItem({ completedPomodoros: 3, estimatedPomodoros: 0 })}
        onToggle={vi.fn()}
        onSelect={vi.fn()}
        onDelete={vi.fn()}
        isSelected={false}
      />,
    );

    const badge = screen.getByTestId('todo-row-pomodoros-ti_test_1');
    expect(badge).toHaveTextContent('3');
  });

  it('S4-09: single-click selects detail, double-click edits inline without duplicate select, and explicit rename button starts editing', () => {
    const onSelect = vi.fn();
    const onRename = vi.fn();
    render(
      <TodoItemRow
        item={makeItem()}
        onToggle={vi.fn()}
        onSelect={onSelect}
        onDelete={vi.fn()}
        onRename={onRename}
        isSelected={false}
      />,
    );

    const titleBtn = screen.getByTestId('todo-row-title-ti_test_1');
    expect(titleBtn).toHaveAttribute('title', 'todo:actions.editTitleHint');

    fireEvent.click(titleBtn, { detail: 1 });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();

    fireEvent.click(titleBtn, { detail: 2 });
    expect(onSelect).toHaveBeenCalledTimes(1);
    fireEvent.doubleClick(titleBtn);
    expect(screen.getByRole('textbox')).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });

    const renameBtn = screen.getByTestId('todo-row-rename-ti_test_1');
    fireEvent.click(renameBtn);
    expect(screen.getByRole('textbox')).toBeInTheDocument();
  });

  it('guards inline title editing against IME composition and 80ms trailing Enter/Escape on 120Hz keyboards', () => {
    let now = 1_000;
    const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const onRename = vi.fn();

    try {
      render(
        <TodoItemRow
          item={makeItem()}
          onToggle={vi.fn()}
          onSelect={vi.fn()}
          onDelete={vi.fn()}
          onRename={onRename}
          isSelected={false}
        />,
      );

      fireEvent.click(screen.getByTestId('todo-row-rename-ti_test_1'));
      const input = screen.getByRole('textbox');
      fireEvent.change(input, { target: { value: '复习傅里叶变换' } });

      // 1) Active IME composition Enter must not commit
      fireEvent.keyDown(input, { key: 'Enter', isComposing: true, keyCode: 229 });
      expect(onRename).not.toHaveBeenCalled();
      expect(screen.getByRole('textbox')).toBeInTheDocument();

      // 2) compositionend followed within 80ms by trailing Enter/Escape must be ignored
      fireEvent.compositionEnd(input);
      now = 1_045;
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(onRename).not.toHaveBeenCalled();
      fireEvent.keyDown(input, { key: 'Escape' });
      expect(screen.getByRole('textbox')).toBeInTheDocument();

      // 3) Enter after the 80ms guard window commits the edited title cleanly
      now = 1_120;
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(onRename).toHaveBeenCalledTimes(1);
      expect(onRename).toHaveBeenCalledWith('ti_test_1', '复习傅里叶变换');
    } finally {
      dateSpy.mockRestore();
    }
  });
});
