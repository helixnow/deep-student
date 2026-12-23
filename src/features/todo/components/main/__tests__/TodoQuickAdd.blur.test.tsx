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

  it.each([
    ['明天背单词10  分钟 #英语', '背单词10  分钟'],
    ['明天背单词10 #英语 分钟', '背单词10 分钟'],
  ])('keeps a dismissed duration literal when removing a tag in %s and recognizes a new duration', async (title, remaining) => {
    const { createItem, updateItem } = useTodoStore.getState();
    const create = vi.fn<typeof createItem>().mockImplementation(async input => ({
      ...input, id: 'saved', priority: 'none', status: 'pending', tagsJson: '[]',
      attachmentsJson: '[]', createdAt: '', updatedAt: '', sortOrder: 0,
    }));
    const update = vi.fn<typeof updateItem>();
    useTodoStore.setState({ createItem: create, updateItem: update, inputDrafts: {} });
    try {
      render(<TodoQuickAdd />);
      const input = screen.getByPlaceholderText('todo:actions.quickAddPlaceholder');
      fireEvent.change(input, { target: { value: title } });
      fireEvent.click(screen.getByRole('button', { name: /todo:quickAdd.keepDuration/ }));
      fireEvent.click(screen.getByRole('button', { name: '移除 英语' }));
      expect(input).toHaveValue('明天' + remaining);
      expect(screen.queryByText('todo:stats.pomodoroLoad')).toBeNull();
      await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ title: remaining }));
      expect(update).not.toHaveBeenCalled();

      fireEvent.change(input, { target: { value: '背单词10  分钟' } });
      fireEvent.click(screen.getByRole('button', { name: /todo:quickAdd.keepDuration/ }));
      fireEvent.change(input, { target: { value: '背单词50  分钟' } });
      expect(screen.getByText('todo:stats.pomodoroLoad')).toBeInTheDocument();
      await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
      expect(update).toHaveBeenCalledExactlyOnceWith({ id: 'saved', estimatedPomodoros: 2 });
    } finally {
      useTodoStore.setState({ createItem, updateItem, inputDrafts: {} });
    }
  });

  it('keeps a dismissed duration in the title through edits and a failed save, scoped to this draft', async () => {
    vi.setSystemTime(new Date(2026, 11, 23, 12));
    const { createItem, updateItem } = useTodoStore.getState();
    const create = vi.fn<typeof createItem>().mockRejectedValueOnce(new Error('offline'))
      .mockImplementation(async input => ({
        ...input, id: 'saved', priority: 'none', status: 'pending', tagsJson: '[]',
        attachmentsJson: '[]', createdAt: '', updatedAt: '', sortOrder: 0,
      }));
    const update = vi.fn<typeof updateItem>();
    useTodoStore.setState({ createItem: create, updateItem: update, inputDrafts: {} });
    try {
      render(<TodoQuickAdd />);
      const input = screen.getByPlaceholderText('todo:actions.quickAddPlaceholder');
      const text = '明天早上8点 每天背单词10分钟';
      fireEvent.change(input, { target: { value: text } });
      fireEvent.click(screen.getByRole('button', { name: /todo:quickAdd.keepDuration/ }));
      expect(input).toHaveValue(text);
      fireEvent.change(input, { target: { value: text + ' 提醒我' } });
      await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
      expect(input).toHaveValue(text + ' 提醒我');
      expect(screen.queryByText('todo:stats.pomodoroLoad')).toBeNull();
      await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
      expect(create).toHaveBeenNthCalledWith(2, expect.objectContaining({
        title: '背单词10分钟', dueDate: '2026-12-24', dueTime: '08:00',
        reminder: '2026-12-24T08:00', repeatJson: '{"freq":"daily","interval":1}',
      }));
      expect(update).not.toHaveBeenCalled();
      fireEvent.change(input, { target: { value: '复习10分钟' } });
      expect(screen.getByText('todo:stats.pomodoroLoad')).toBeInTheDocument();
    } finally {
      useTodoStore.setState({ createItem, updateItem, inputDrafts: {} });
    }
  });

  it.each([
    ['Review Bayes theorem', 'Review Bayes theorem', true],
    ['Study conditional ', 'Study conditional probability', true],
    ['', '单词复习', false],
  ] as const)('commits the visible composition before Add, including when the draft was "%s"', async (prefix, visible, emitsEnd) => {
    const createItem = vi.fn(async (input: { title: string }) => ({ ...input, id: 'saved' }));
    const original = useTodoStore.getState().createItem;
    useTodoStore.setState({ createItem: createItem as never, inputDrafts: {} });
    try {
      render(<TodoQuickAdd />);
      const input = screen.getByPlaceholderText('todo:actions.quickAddPlaceholder');
      act(() => input.focus());
      if (prefix) fireEvent.change(input, { target: { value: prefix } });
      fireEvent.compositionStart(input);
      fireEvent.input(input, { isComposing: true, inputType: 'insertCompositionText', target: { value: visible } });
      fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
      expect(createItem).not.toHaveBeenCalled();
      const add = screen.getByRole('button', { name: 'todo:actions.add' });
      // Native pointer activation must be allowed to finish the IME edit before click.
      expect(fireEvent.mouseDown(add)).toBe(true);
      if (emitsEnd) fireEvent.compositionEnd(input);
      act(() => add.focus());
      await act(async () => { fireEvent.click(add); });
      expect(createItem).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title: visible }));
      expect(input).toHaveFocus();
      expect(input).toHaveValue('');

      fireEvent.input(input, { inputType: 'insertFromPaste', target: { value: '明天00:10交英语作业，提前15分钟提醒我' } });
      const next = screen.getByRole('button', { name: 'todo:actions.add' });
      expect(fireEvent.mouseDown(next)).toBe(false);
      await act(async () => { fireEvent.click(next); });
      expect(createItem).toHaveBeenNthCalledWith(2, expect.objectContaining({ title: '交英语作业', dueTime: '00:10' }));
      expect(input).toHaveFocus();
      expect(input).toHaveValue('');
    } finally {
      useTodoStore.setState({ createItem: original, inputDrafts: {} });
    }
  });

  it.each(['midnight', 'wake'])('recomputes relative dates and cross-day reminders after %s without retyping', async (event) => {
    vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 59));
    const createItem = vi.fn(async () => ({ id: 'saved' }));
    const original = useTodoStore.getState().createItem;
    useTodoStore.setState({ createItem: createItem as never, inputDrafts: {} });
    try {
      render(<TodoQuickAdd />);
      const input = screen.getByPlaceholderText('todo:actions.quickAddPlaceholder');
      act(() => input.focus());
      fireEvent.change(input, { target: { value: '明天00:10交英语作业，提前15分钟提醒我' } });
      expect(screen.getByLabelText('todo:fields.dueDate')).toHaveValue('2027-01-01');
      act(() => {
        if (event === 'midnight') vi.advanceTimersByTime(2000);
        else {
          vi.setSystemTime(new Date(2027, 0, 1, 1));
          window.dispatchEvent(new Event('focus'));
        }
      });
      expect(screen.getByLabelText('todo:fields.dueDate')).toHaveValue('2027-01-02');
      await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
      expect(createItem).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        title: '交英语作业', dueDate: '2027-01-02', dueTime: '00:10', reminder: '2027-01-01T23:55',
      }));
    } finally {
      useTodoStore.setState({ createItem: original, inputDrafts: {} });
    }
  });

  it('keeps parsed fields and manually adjusted reminders consistent through submit', async () => {
    const createItem = vi.fn(async () => ({ id: 'saved' }));
    const original = useTodoStore.getState().createItem;
    useTodoStore.setState({ createItem: createItem as never });
    try {
      render(<TodoQuickAdd />);
      const input = screen.getByPlaceholderText('todo:actions.quickAddPlaceholder');
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: '2030-05-10 14:00 提醒我 预习 !高' } });
      const date = screen.getByLabelText('todo:fields.dueDate');
      expect(date).toHaveValue('2030-05-10');
      expect(screen.getByRole('radio', { name: 'todo:priority.high' })).toHaveAttribute('aria-checked', 'true');
      fireEvent.click(screen.getByRole('radio', { name: 'todo:priority.none' }));
      fireEvent.change(date, { target: { value: '2030-05-11' } });
      await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
      expect(createItem).toHaveBeenCalledWith(expect.objectContaining({
        title: '预习', priority: 'none', dueDate: '2030-05-11', dueTime: '14:00', reminder: '2030-05-11T14:00',
      }));
      expect(input).toHaveFocus();
      expect(date).toHaveValue('');
    } finally {
      useTodoStore.setState({ createItem: original });
    }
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
