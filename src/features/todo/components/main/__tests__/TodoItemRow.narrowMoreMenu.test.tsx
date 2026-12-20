import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { TodoItem } from '../../../types';
import { TodoItemRow } from '../TodoItemRow';

const makeLinkedItem = (): TodoItem => ({
  id: 'ti_narrow_1',
  todoListId: 'tdl_inbox',
  title: '复习离散数学讲义',
  status: 'pending',
  priority: 'high',
  dueDate: '2026-11-29',
  tagsJson: '[]',
  sortOrder: 0,
  attachmentsJson: JSON.stringify(['file:file-1', 'note:note-1']),
  createdAt: '2026-11-24T00:00:00Z',
  updatedAt: '2026-11-24T00:00:00Z',
});

describe('TodoItemRow narrow container (<440px vs 440–499px) overflow menu deduplication', () => {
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

  afterEach(() => {
    cleanup();
  });

  it('opens linked materials from the attachment count without firing a row click', () => {
    const onSelect = vi.fn();
    render(
      <TodoItemRow
        item={makeLinkedItem()}
        onToggle={vi.fn()}
        onSelect={onSelect}
        onDelete={vi.fn()}
        isSelected={false}
      />,
    );

    fireEvent.click(screen.getByText('2', { selector: 'button' }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith('ti_narrow_1');
  });

  it('includes linked-materials (Paperclip) and open-detail actions inside TouchRowMoreMenu when row width < 440px', () => {
    const onSelect = vi.fn();
    const { container } = render(
      <TodoItemRow
        item={makeLinkedItem()}
        onToggle={vi.fn()}
        onSelect={onSelect}
        onDelete={vi.fn()}
        isSelected={false}
      />,
    );

    const rowRoot = container.firstElementChild as HTMLElement;
    Object.defineProperty(rowRoot, 'clientWidth', { configurable: true, value: 380 });

    fireEvent.click(screen.getByTestId('todo-row-more-ti_narrow_1'));

    const linksMenuItem = screen.getByTestId('todo-row-more-links-ti_narrow_1');
    const detailMenuItem = screen.getByTestId('todo-row-more-detail-ti_narrow_1');
    expect(linksMenuItem).toBeInTheDocument();
    expect(detailMenuItem).toBeInTheDocument();

    fireEvent.click(linksMenuItem);
    expect(onSelect).toHaveBeenCalledWith('ti_narrow_1');
  });

  it('omits duplicate open-detail and linked-materials items from TouchRowMoreMenu at 440–499px where inline CaretRight and Paperclip are visible', () => {
    const { container } = render(
      <TodoItemRow
        item={makeLinkedItem()}
        onToggle={vi.fn()}
        onSelect={vi.fn()}
        onDelete={vi.fn()}
        isSelected={false}
      />,
    );

    const rowRoot = container.firstElementChild as HTMLElement;
    Object.defineProperty(rowRoot, 'clientWidth', { configurable: true, value: 460 });

    fireEvent.click(screen.getByTestId('todo-row-more-ti_narrow_1'));

    expect(screen.queryByTestId('todo-row-more-detail-ti_narrow_1')).toBeNull();
    expect(screen.queryByTestId('todo-row-more-links-ti_narrow_1')).toBeNull();
    // Delete action in overflow menu is still present at 460px (<500px)
    expect(screen.getByTestId('todo-row-more-delete-ti_narrow_1')).toBeInTheDocument();
  });
});
