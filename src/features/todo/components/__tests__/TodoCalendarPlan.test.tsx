import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TodoItem } from '../../types';
import { useTodoStore } from '../../stores/useTodoStore';
import { TodoItemDetail } from '../main/TodoItemDetail';
import { MiniCalendar } from '../main/detail/MiniCalendar';
import { RescheduleMenu } from '../main/RescheduleMenu';
import { TodoItemRow } from '../main/TodoItemRow';
import { TodoMainPanel } from '../TodoMainPanel';
import { quadrantDropChanges } from '../main/MatrixBoard';
import { ContainerSizeProvider } from '@/hooks/useBreakpoint';

vi.mock('react-i18next', async () => {
  const i18n = (await import('i18next')).createInstance();
  const todo = (await import('@/locales/zh-CN/todo.json')).default;
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { todo } }, defaultNS: 'todo' });
  return { initReactI18next: { type: '3rdParty', init: vi.fn() }, useTranslation: () => ({ t: i18n.t, i18n }) };
});
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/features/pomodoro', async importOriginal => ({
  ...await importOriginal<typeof import('@/features/pomodoro')>(),
  listPomodorosByTodo: vi.fn(async () => []),
}));
vi.mock('../../api', async importOriginal => ({
  ...await importOriginal<typeof import('../../api')>(),
  listAllTags: vi.fn(async () => []),
}));

const pending: TodoItem = {
  id: 'study', todoListId: 'course', title: '复习', status: 'pending', priority: 'none',
  dueDate: '2026-12-31', repeatJson: '{"freq":"daily","interval":1,"until":"2027-01-30"}',
  tagsJson: '[]', sortOrder: 0, attachmentsJson: '[]', createdAt: '', updatedAt: '',
};
const update = vi.fn(async () => true);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 31, 23, 59));
  update.mockClear();
  useTodoStore.setState({ items: [pending], updateItem: update });
});

afterEach(() => {
  cleanup();
  useTodoStore.setState(useTodoStore.getInitialState(), true);
  vi.useRealTimers();
});

describe('待办详情中的计划日期', () => {
  it('按截止日排序时先比同日时刻，再比优先级，仍能切回原手动顺序', () => {
    const items: TodoItem[] = [
      { ...pending, id: 'submit', dueTime: '20:00', priority: 'high' },
      { ...pending, id: 'unscheduled', dueDate: undefined },
      { ...pending, id: 'day', priority: 'urgent' },
      { ...pending, id: 'practice', dueTime: '17:00' },
      { ...pending, id: 'images', dueTime: '10:00' },
      { ...pending, id: 'urgent', dueTime: '17:00', priority: 'urgent' },
      { ...pending, id: 'tomorrow', dueDate: '2027-01-01', dueTime: '00:00' },
    ];
    useTodoStore.setState({
      items, activeListId: pending.todoListId, refreshCounts: vi.fn(async () => {}),
      filter: { ...useTodoStore.getState().filter, view: 'all', sortBy: 'dueDate' },
    });
    const { container } = render(<ContainerSizeProvider width={360}><TodoMainPanel /></ContainerSizeProvider>);
    const order = () => Array.from(container.querySelectorAll('[data-agent-entity^="todo:"]'),
      row => row.getAttribute('data-agent-entity')!.slice('todo:'.length));
    expect(order()).toEqual(['images', 'urgent', 'practice', 'submit', 'day', 'tomorrow', 'unscheduled']);
    act(() => useTodoStore.getState().setSortBy('manual'));
    expect(order()).toEqual(items.map(item => item.id));
  });

  it('午夜跳到 01:00 的月份仍从周一画到最后一个周日', () => {
    vi.stubEnv('TZ', 'America/Santiago');
    try {
      // 2026-09-06 当地午夜跳时，不应让之后的每个日期都停在 01:00。
      const select = vi.fn();
      render(<MiniCalendar value="2026-09-06" onSelect={select} />);
      const dates = screen.getAllByRole('gridcell');
      expect(dates[0]).toHaveAccessibleName('2026-08-31');
      expect(dates).toHaveLength(35);
      expect(dates.at(-1)).toHaveAccessibleName('2026-10-04');
      fireEvent.click(dates.at(-1)!);
      expect(select).toHaveBeenCalledExactlyOnceWith('2026-10-04');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('页面从缓存恢复时校准跨年的今天，不改用户指定的截止日', () => {
    render(<MiniCalendar value="2026-12-30" onSelect={vi.fn()} />);
    expect(screen.getByRole('gridcell', { current: 'date' })).toHaveAccessibleName('2026-12-31');
    vi.setSystemTime(new Date(2027, 0, 1, 0, 1));
    fireEvent(window, new Event('pageshow'));
    expect(screen.getByRole('gridcell', { current: 'date' })).toHaveAccessibleName('2027-01-01');
    expect(screen.getByRole('gridcell', { selected: true })).toHaveAccessibleName('2026-12-30');
  });

  it.each([360, 1024])('跨年唤醒后重算已展开的改期选项和所在行的相对日期（%i）', async width => {
    const item = { ...pending, dueDate: '2026-12-30' };
    useTodoStore.setState({
      items: [item], activeListId: item.todoListId, refreshCounts: vi.fn(async () => {}),
      filter: { ...useTodoStore.getState().filter, view: 'all', sortBy: 'dueDate' },
    });
    const { container } = render(<ContainerSizeProvider width={width}><TodoMainPanel /></ContainerSizeProvider>);
    expect(screen.getByTitle('2026-12-30')).toHaveTextContent('昨天');
    if (width === 360) {
      const row = container.querySelector('[data-agent-entity="todo:study"]')!;
      Object.defineProperty(row, 'clientWidth', { configurable: true, value: width });
      fireEvent.click(screen.getByTestId('todo-row-more-study'));
      fireEvent.click(screen.getByRole('menuitem', { name: '改期' }));
    } else {
      fireEvent.click(screen.getByRole('button', { name: '改期' }));
    }
    await act(async () => {
      vi.setSystemTime(new Date(2027, 0, 1, 0, 3));
      fireEvent(window, new Event('focus'));
    });
    expect(container.querySelector('[title="2026-12-30"]')).not.toHaveTextContent('昨天');
    fireEvent.click(screen.getByRole(width === 360 ? 'button' : 'menuitem', { name: /明天/ }));
    expect(update).toHaveBeenCalledExactlyOnceWith({ id: item.id, dueDate: '2027-01-02' });
  });

  it('移出紧急象限时仅重复任务保留日期和时间', () => {
    const item = { ...pending, dueTime: '00:05' };
    expect(quadrantDropChanges(item, 'importantNotUrgent')).toEqual({
      id: item.id, priority: 'high', dueDate: '2027-01-01',
    });
    expect(quadrantDropChanges({ ...item, repeatJson: undefined }, 'importantNotUrgent')).toEqual({
      id: item.id, priority: 'high', dueDate: '',
    });
  });

  it('桌面改期菜单不提供无法保存的重复计划清空日期操作', () => {
    render(<RescheduleMenu item={pending} />);
    fireEvent.click(screen.getByRole('button', { name: '改期' }));
    expect(screen.getByRole('menu')).toBeInTheDocument();
    expect(screen.queryByText('移除日期')).toBeNull();
  });

  it('窄窗行菜单同样保留重复计划的锚定日期', () => {
    const { container } = render(
      <TodoItemRow item={pending} isSelected={false} onSelect={vi.fn()} onToggle={vi.fn()} onDelete={vi.fn()} />,
    );
    Object.defineProperty(container.firstElementChild, 'clientWidth', { configurable: true, value: 360 });
    fireEvent.click(screen.getByTestId('todo-row-more-study'));
    fireEvent.click(screen.getByRole('menuitem', { name: '改期' }));
    expect(screen.getByRole('group', { name: '改期' })).toBeInTheDocument();
    expect(screen.queryByText('移除日期')).toBeNull();
  });

  it('窄行可用方向键进入改期，Esc 只取消当前选日并还焦', () => {
    render(<TodoItemRow item={pending} isSelected={false} onSelect={vi.fn()} onToggle={vi.fn()} onDelete={vi.fn()} />);
    const trigger = screen.getByTestId('todo-row-more-study');
    trigger.focus();
    fireEvent.click(trigger);
    expect(document.activeElement).toHaveAttribute('role', 'menuitemradio');
    fireEvent.keyDown(document.activeElement!, { key: 'End' });
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    const reschedule = screen.getByRole('menuitem', { name: '改期' });
    expect(reschedule).toHaveFocus();
    fireEvent.click(reschedule);
    expect(screen.getByRole('button', { name: '明天' })).toHaveFocus();
    const date = screen.getByLabelText('截止日期');
    date.focus();
    fireEvent.keyDown(date, { key: 'Escape', isComposing: true });
    expect(date).toHaveFocus();
    expect(fireEvent.keyDown(date, { key: 'Escape' })).toBe(false);
    expect(trigger).toHaveFocus();
    expect(screen.queryByRole('group', { name: '改期' })).toBeNull();
    expect(update).not.toHaveBeenCalled();
  });

  it('窄行逐位输入日期期间不提交中间年份，确认后只提交一次', () => {
    render(<TodoItemRow item={pending} isSelected={false} onSelect={vi.fn()} onToggle={vi.fn()} onDelete={vi.fn()} />);
    const trigger = screen.getByTestId('todo-row-more-study');
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('menuitem', { name: '改期' }));
    const date = screen.getByLabelText('截止日期');
    date.focus();
    fireEvent.change(date, { target: { value: '0002-12-31' } });
    expect(update).not.toHaveBeenCalled();
    fireEvent.change(date, { target: { value: '2027-01-02' } });
    fireEvent.keyDown(date, { key: 'Enter' });
    expect(update).toHaveBeenCalledExactlyOnceWith({ id: pending.id, dueDate: '2027-01-02' });
    expect(trigger).toHaveFocus();
  });

  it('跨月浏览后 Esc 还焦，重开回到已保存日期，选日提交一次并还焦', async () => {
    const close = vi.fn();
    render(<TodoItemDetail item={pending} onClose={close} />);
    const trigger = screen.getByTestId('todo-detail-due-date');
    trigger.focus();
    fireEvent.click(trigger);
    const day = screen.getByRole('gridcell', { name: '2026-12-31' });
    day.focus();
    fireEvent.keyDown(day, { key: 'ArrowRight' });
    expect(document.activeElement).toHaveAttribute('aria-label', '2027-01-01');
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(trigger).toHaveFocus();
    expect(close).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    fireEvent.click(trigger);
    const selected = screen.getByRole('gridcell', { name: '2026-12-31' });
    expect(selected).toHaveAttribute('tabindex', '0');
    expect(selected).toHaveAttribute('aria-current', 'date');
    const tomorrow = screen.getByRole('gridcell', { name: '2027-01-01' });
    tomorrow.focus();
    fireEvent.click(tomorrow);
    expect(trigger).toHaveFocus();
    await waitFor(() => expect(update).toHaveBeenCalledWith({ id: 'study', dueDate: '2027-01-01' }));
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('回到今天后落到今天的网格单元，不会提交', async () => {
    const select = vi.fn();
    render(<MiniCalendar value="2027-02-28" onSelect={select} />);
    const back = screen.getByRole('button', { name: '回到今天' });
    back.focus();
    fireEvent.click(back);
    expect(document.activeElement).toHaveAttribute('aria-label', '2026-12-31');
    expect(select).not.toHaveBeenCalled();
  });

  it('修改重复频率保留独立结束日，间隔可按名称定位', async () => {
    render(<TodoItemDetail item={pending} onClose={vi.fn()} />);
    await act(async () => { fireEvent.click(screen.getByRole('radio', { name: '每周' })); });
    expect(update).toHaveBeenCalledWith({
      id: pending.id, repeatJson: '{"freq":"weekly","interval":1,"until":"2027-01-30"}',
    });
    expect(screen.getByRole('spinbutton', { name: '间隔' })).toHaveValue(1);
  });

  it('已完成的历史记录不再预测一个未必存在的下一期，重开后重新显示预览', () => {
    const { rerender } = render(<TodoItemDetail item={{ ...pending, status: 'completed' }} onClose={vi.fn()} />);
    expect(screen.queryByText(/下次：2027-01-01/)).toBeNull();
    rerender(<TodoItemDetail item={pending} onClose={vi.fn()} />);
    expect(screen.getByText(/下次：2027-01-01/)).toBeInTheDocument();
  });
});
