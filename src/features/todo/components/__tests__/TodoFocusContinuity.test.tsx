import React from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  listPomodorosByTodo,
  POMODORO_RECORD_SAVED_EVENT,
  type PomodoroRecord,
  usePomodoroStore,
} from '@/features/pomodoro';
import { useTodoStore } from '../../stores/useTodoStore';
import type { TodoItem } from '../../types';
import { TodoItemDetail } from '../main/TodoItemDetail';
import { TodoItemRow } from '../main/TodoItemRow';

vi.mock('react-i18next', async () => {
  const i18n = (await import('i18next')).createInstance();
  const todo = (await import('@/locales/en-US/todo.json')).default;
  const common = (await import('@/locales/en-US/common.json')).default;
  await i18n.init({ lng: 'en-US', resources: { 'en-US': { todo, common } }, defaultNS: 'todo' });
  return { initReactI18next: { type: '3rdParty', init: vi.fn() }, useTranslation: () => ({ t: i18n.t, i18n }) };
});
vi.mock('@/features/pomodoro', async original => ({
  ...await original<typeof import('@/features/pomodoro')>(),
  listPomodorosByTodo: vi.fn(),
}));
vi.mock('../../api', async original => ({
  ...await original<typeof import('../../api')>(),
  listAllTags: vi.fn(async () => []),
}));

const a: TodoItem = {
  id: 'a', todoListId: 'week', title: 'Calculus', status: 'pending', priority: 'none',
  tagsJson: '[]', sortOrder: 0, attachmentsJson: '[]', createdAt: '', updatedAt: '',
};
const b: TodoItem = { ...a, id: 'b', title: 'Linear algebra' };
const timer = usePomodoroStore.getState;
const history = vi.mocked(listPomodorosByTodo);
const button = (name: string) => screen.getByRole('button', { name });
const detail = (item: TodoItem) => <TodoItemDetail key={item.id} item={item} onClose={vi.fn()} />;
const row = (item: TodoItem) => (
  <TodoItemRow item={item} isSelected={false} onSelect={vi.fn()} onDelete={vi.fn()} onToggle={vi.fn()} />
);

function record(task: TodoItem, seconds: number): PomodoroRecord {
  return {
    id: task.id, todoItemId: task.id, status: 'interrupted', type: 'work', duration: 1500,
    actualDuration: seconds, startTime: new Date(Date.now() - seconds * 1000).toISOString(),
    createdAt: new Date().toISOString(),
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2027, 0, 4, 0, 1));
  history.mockReset().mockResolvedValue([]);
  useTodoStore.setState({ items: [a, b] });
  timer().stop(false);
});

afterEach(() => {
  cleanup();
  timer().stop(false);
  useTodoStore.setState(useTodoStore.getInitialState(), true);
  vi.useRealTimers();
});

describe('Task focus actions', () => {
  it('does not reverse an action on double click or held Enter, but accepts a fresh keypress', async () => {
    const user = userEvent.setup();
    render(detail(a));
    await user.dblClick(button('Start Focus Session'));
    const phaseId = timer().phaseId;
    expect(timer().status).toBe('running');
    await user.dblClick(button('Pause'));
    expect(timer().status).toBe('paused');
    const resume = button('Resume');
    resume.focus();
    await user.keyboard('{Enter>}');
    expect(fireEvent.keyDown(resume, { key: 'Enter', repeat: true })).toBe(false);
    await user.keyboard('{/Enter}');
    expect(timer()).toMatchObject({ status: 'running', phaseId });
    await user.keyboard('{Enter}');
    expect(timer()).toMatchObject({ status: 'paused', phaseId });
  });

  it('does not send the previous task’s pause to a new timer in the same event', () => {
    timer().start(a.id, a.title);
    render(detail(a));
    const pause = button('Pause');
    act(() => {
      timer().start(b.id, b.title);
      fireEvent.click(pause);
    });
    expect(timer()).toMatchObject({ currentTaskId: b.id, status: 'running' });
  });

  it('labels a paused row as Resume and ignores key repeats without restarting its phase', async () => {
    const user = userEvent.setup();
    render(row(a));
    const control = button('Start Focus Session');
    await user.click(control);
    const phaseId = timer().phaseId;
    expect(control).toHaveAccessibleName('Focusing');
    act(() => { vi.setSystemTime(Date.now() + 15_000); timer().pause(); });
    expect(control).toHaveAccessibleName('Resume');
    expect(fireEvent.keyDown(control, { key: 'Enter', repeat: true })).toBe(false);
    control.focus();
    await user.keyboard('{Enter}');
    expect(timer()).toMatchObject({ currentTaskId: a.id, status: 'running', phaseId, timeLeft: 1485 });
  });

  it.each([['row', row], ['detail', detail]] as const)(
    'dismisses the %s switch if its target is completed, reopened or renamed',
    async (_, view) => {
      timer().start(a.id, a.title);
      const { rerender } = render(view(b));
      fireEvent.click(button('Start Focus Session'));
      expect(screen.getByRole('alertdialog')).toHaveTextContent(b.title);
      rerender(view({ ...b, status: 'completed' }));
      expect(screen.queryByRole('alertdialog')).toBeNull();
      rerender(view(b));
      expect(screen.queryByRole('alertdialog')).toBeNull();
      fireEvent.click(button('Start Focus Session'));
      rerender(view({ ...b, title: 'Physics' }));
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(timer().currentTaskId).toBe(a.id);
      fireEvent.click(button('Start Focus Session'));
      const dialog = screen.getByRole('alertdialog');
      await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Transfer session' })); });
      expect(timer()).toMatchObject({ currentTaskId: b.id, currentTaskTitle: 'Physics' });
    },
  );

  it('rejects an old transfer even if the replacement phase has the same task and timestamp', () => {
    timer().start(a.id, a.title);
    const { sessionStartTime, phaseId } = timer();
    render(detail(b));
    fireEvent.click(button('Start Focus Session'));
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    act(() => { timer().stop(false); timer().start(a.id, a.title); });
    expect(timer().sessionStartTime).toBe(sessionStartTime);
    expect(timer().phaseId).not.toBe(phaseId);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});

describe('Task focus history', () => {
  it('distinguishes a credited early finish from an interruption and shows the exact time spent', async () => {
    history.mockResolvedValue([
      { ...record(a, 65), status: 'completed' },
      { ...record(a, 13), id: 'interrupted' },
    ]);
    render(detail(a));
    const group = await screen.findByRole('group', { name: 'Focus History' });
    expect(group).toHaveTextContent('1 completed · 1 min 18s focused');
    expect(within(group).getByText('1 min 5s')).toBeInTheDocument();
    expect(within(group).getByText('Finished early · 25 min planned')).toBeInTheDocument();
    expect(within(group).getByText('Interrupted')).toBeInTheDocument();
  });

  it('retains hours and seconds when adding several focus sessions', async () => {
    history.mockResolvedValue([record(a, 3599), { ...record(a, 65), id: 'other' }]);
    render(detail(a));
    const group = await screen.findByRole('group', { name: 'Focus History' });
    expect(group).toHaveTextContent('0 completed · 1 h 1 min 4s focused');
  });

  it('returns focus to the live timer when the history start button disappears', async () => {
    const user = userEvent.setup();
    history.mockResolvedValue([record(a, 17)]);
    render(detail(a));
    const group = await screen.findByRole('group', { name: 'Focus History' });
    const start = within(group).getByRole('button', { name: 'Start Focus Session' });
    start.focus();
    await user.keyboard('{Enter}');
    expect(button('Pause')).toHaveFocus();
    expect(within(group).queryByRole('button', { name: 'Start Focus Session' })).toBeNull();
  });

  it('only restores focus after retry when the user stayed on that button', async () => {
    history.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([record(a, 17)]);
    render(detail(a));
    const retry = await screen.findByRole('button', { name: 'Retry' });
    retry.focus();
    await act(async () => { fireEvent.click(retry); });
    expect(screen.getByRole('group', { name: 'Focus History' })).toHaveFocus();
    expect(screen.getByText('Today 17s')).toBeInTheDocument();
  });

  it('picks up other windows’ interruptions and deletions, and never labels tomorrow as today after rollback', async () => {
    const interrupted = record(a, 17);
    history.mockResolvedValueOnce([]).mockResolvedValueOnce([interrupted]).mockResolvedValueOnce([interrupted]);
    const { container } = render(detail(a));
    await act(async () => { fireEvent(window, new Event('focus')); });
    expect(screen.getByText('Today 17s')).toBeInTheDocument();
    expect(container.querySelector('time')).toHaveTextContent('Today');
    vi.setSystemTime(new Date(2027, 0, 3, 23, 59));
    await act(async () => { fireEvent(window, new Event('pageshow')); });
    expect(screen.queryByText('Today 17s')).toBeNull();
    expect(container.querySelector('time')).toHaveTextContent('1/4/2027');
    await act(async () => { fireEvent(document, new Event('visibilitychange')); });
    expect(screen.queryByText('Interrupted')).toBeNull();
  });

  it('ignores unrelated saves and does not let a late retry replace the next task’s history', async () => {
    let resolve!: (records: PomodoroRecord[]) => void;
    history.mockRejectedValueOnce(new Error('offline'))
      .mockReturnValueOnce(new Promise(done => { resolve = done; }))
      .mockResolvedValueOnce([record(b, 29)]);
    const { rerender } = render(detail(a));
    const retry = await screen.findByRole('button', { name: 'Retry' });
    fireEvent(window, new CustomEvent(POMODORO_RECORD_SAVED_EVENT, { detail: { todoItemId: b.id } }));
    retry.focus();
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(history).toHaveBeenCalledTimes(2);
    expect(retry).toHaveFocus();
    expect(retry).toHaveAttribute('aria-disabled', 'true');
    rerender(detail(b));
    await act(async () => resolve([record(a, 17)]));
    expect(screen.getByText('Today 29s')).toBeInTheDocument();
    expect(screen.queryByText('Today 17s')).toBeNull();
  });
});
