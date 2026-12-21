import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  listAllPendingItems: vi.fn(),
  listTodoLists: vi.fn(),
  updateTodoItem: vi.fn(),
  activateDetailed: vi.fn(),
}));

vi.mock('@/features/todo/api', () => api);
vi.mock('@/features/todo/stores/useTodoStore', () => ({
  useTodoStore: { subscribe: () => () => {}, getState: () => ({}) },
}));
vi.mock('../../agent/domainEvents', () => ({ registerDomainListener: () => () => {} }));
vi.mock('../../core/workbenchBus', () => ({ workbenchBus: { activateDetailed: api.activateDetailed } }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/components/exam-sprint', () => ({
  ExamReadinessHud: () => null,
  useSprintLauncherSnapshot: () => ({ readiness: null }),
}));

import { DesktopAgendaWidget } from '../DesktopAgendaWidget';
import { StatusBarClock } from '../StatusBarClock';
import { refreshTodoAgenda, resetTodoAgendaSourceForTests } from '../../apps/system/todoAgendaSource';

function study(id: string, dueDate = '2026-12-31', dueTime = '08:00') {
  return { id, title: '复习' + id, todoListId: 'course', status: 'pending', priority: 'none', dueDate, dueTime, sortOrder: 0 };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 59));
  api.listAllPendingItems.mockReset().mockResolvedValue([]);
  api.listTodoLists.mockReset().mockResolvedValue([{ id: 'course', title: '期末' }]);
  api.updateTodoItem.mockReset();
  api.activateDetailed.mockReset().mockResolvedValue({ delivered: true, result: { handled: true } });
});

afterEach(() => {
  cleanup();
  resetTodoAgendaSourceForTests();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('日历与学习日程', () => {
  it('只触发窗口 focus 时菜单时钟与已打开的日程同步跨年', async () => {
    api.listAllPendingItems.mockResolvedValue([study('年末'), study('元旦', '2027-01-01')]);
    render(<StatusBarClock open />);
    await screen.findByText('复习年末');
    expect(screen.queryByText('复习元旦')).toBeNull();
    vi.setSystemTime(new Date(2027, 0, 1, 0, 0, 1));
    fireEvent(window, new Event('focus'));
    expect(screen.getByTestId('wb-menubar-clock')).toHaveTextContent('1月1日');
    expect(screen.getByText('复习元旦')).toBeInTheDocument();
    expect(screen.getByText('复习年末').closest('button')).toHaveAttribute('data-overdue', 'true');
  });

  it.each(['desktop', 'clock'])('%s 保留同名逾期任务的具体时段，便于区分', async view => {
    const am = { ...study('A', '2026-12-30'), title: '背单词' };
    const pm = { ...am, id: 'B', dueTime: '20:00' };
    api.listAllPendingItems.mockResolvedValue([pm, am]);
    render(view === 'desktop' ? <DesktopAgendaWidget /> : <StatusBarClock open />);
    const tasks = (await screen.findAllByText('背单词')).map(label => label.closest('button'));
    expect(tasks[0]).toHaveAccessibleName(/2026-12-30 08:00/);
    expect(tasks[1]).toHaveAccessibleName(/2026-12-30 20:00/);
    if (view === 'desktop') {
      expect(screen.getAllByRole('checkbox')[1]).toHaveAccessibleDescription(/背单词.*20:00/);
    }
  });

  it('同月从东京切到洛杉矶后，月历首格仍是当地的周一', async () => {
    vi.stubEnv('TZ', 'Asia/Tokyo');
    vi.setSystemTime(new Date('2026-12-15T00:15:00Z'));
    render(<DesktopAgendaWidget />);
    expect(screen.getAllByRole('gridcell')[0]).toHaveAttribute('data-date', '2026-11-30');
    vi.stubEnv('TZ', 'America/Los_Angeles');
    fireEvent(window, new Event('focus'));
    expect(screen.getByRole('gridcell', { selected: true })).toHaveAttribute('data-date', '2026-12-14');
    expect(screen.getAllByRole('gridcell')[0]).toHaveAttribute('data-date', '2026-11-30');
    expect(screen.getByRole('grid')).toHaveAccessibleName('2026年12月');
  });

  it('跨年唤醒时今天跟随本地日期，手动选择仍留在用户查看的月份', async () => {
    api.listAllPendingItems.mockResolvedValue([study('A', '2026-12-07')]);
    render(<DesktopAgendaWidget />);
    const selected = document.querySelector<HTMLElement>('[data-date="2026-12-07"]')!;
    fireEvent.click(selected);
    await screen.findByText('复习A');
    vi.setSystemTime(new Date(2027, 0, 1, 0, 0, 1));
    fireEvent(document, new Event('visibilitychange'));
    expect(screen.getByRole('gridcell', { selected: true })).toHaveAttribute('data-date', '2026-12-07');
    fireEvent.click(screen.getByTitle('回到今天'));
    expect(screen.getByRole('gridcell', { selected: true })).toHaveAttribute('data-date', '2027-01-01');
  });

  it('窗口重新聚焦时校正今天，日期网格按六周朗读，跨月后保留键盘焦点', async () => {
    render(<DesktopAgendaWidget />);
    const cell = screen.getByRole('gridcell', { selected: true });
    cell.focus();
    vi.setSystemTime(new Date(2027, 0, 1, 0, 0, 1));
    fireEvent(window, new Event('focus'));
    const selected = screen.getByRole('gridcell', { selected: true });
    expect(selected).toHaveAttribute('aria-current', 'date');
    expect(selected).toHaveAttribute('data-date', '2027-01-01');
    expect(within(screen.getByRole('grid')).getAllByRole('row')).toHaveLength(7);
    await waitFor(() => expect(selected).toHaveFocus());
    fireEvent.click(screen.getByRole('button', { name: '添加日程' }));
    expect(api.activateDetailed).toHaveBeenCalledWith(expect.objectContaining({
      action: 'quickAdd', payload: { dueDate: '2027-01-01' },
    }));
  });

  it('下个月同日超过四项时，展开后可直接操作第 5 项，不跳去只覆盖未来 7 天的清单', async () => {
    api.listAllPendingItems.mockResolvedValue(Array.from({ length: 5 }, (_, index) =>
      study(String(index + 1), '2027-01-25', '1' + index + ':00')));
    render(<DesktopAgendaWidget />);
    fireEvent.click(screen.getByRole('button', { name: '下个月' }));
    fireEvent.click(document.querySelector('[data-date="2027-01-25"]')!);
    const more = await screen.findByRole('button', { name: '还有 1 项' });
    more.focus();
    fireEvent.click(more);
    expect(api.activateDetailed).not.toHaveBeenCalled();
    const last = screen.getByText('复习5');
    expect(last.closest('button')).toHaveFocus();
    expect(screen.getAllByRole('checkbox')[4]).toHaveAccessibleDescription(/复习5.*14:00/);
  });

  it('完成后焦点留在同日任务，回执不抢走已经移开的焦点', async () => {
    const am = study('早');
    const pm = study('晚', '2026-12-31', '20:00');
    api.listAllPendingItems.mockResolvedValue([pm, am]);
    let finish!: () => void;
    api.updateTodoItem.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
    render(<DesktopAgendaWidget />);
    await screen.findByText(am.title);
    const first = screen.getAllByRole('checkbox')[0];
    first.focus();
    fireEvent.click(first);
    expect(screen.getByRole('checkbox')).toHaveFocus();
    const add = screen.getByRole('button', { name: '添加日程' });
    add.focus();
    api.listAllPendingItems.mockResolvedValue([pm]);
    await act(async () => finish());
    expect(add).toHaveFocus();
    expect(screen.getByRole('checkbox')).toHaveAccessibleDescription(/复习晚.*20:00/);
  });

  it.each(['desktop', 'clock'])('%s 失败时不宣称无事可做，重试读回并保留上一次内容', async (view) => {
    api.listAllPendingItems.mockRejectedValueOnce(new Error('offline')).mockResolvedValue([study('A')]);
    render(view === 'desktop' ? <DesktopAgendaWidget /> : <StatusBarClock open />);
    await act(async () => {});
    expect(screen.queryByText('这一天没有待完成事项')).toBeNull();
    const retry = screen.getByRole('button', { name: /重试/ });
    retry.focus();
    if (view === 'clock') {
      const open = screen.getByTestId('wb-menubar-agenda-open');
      fireEvent.keyDown(retry, { key: 'End' });
      expect(open).toHaveFocus();
      fireEvent.keyDown(open, { key: 'Tab' });
      expect(retry).toHaveFocus();
      fireEvent.keyDown(retry, { key: 'Tab', shiftKey: true });
      expect(open).toHaveFocus();
      fireEvent.keyDown(open, { key: 'Home' });
      expect(retry).toHaveFocus();
    }
    fireEvent.click(retry);
    const title = await screen.findByText('复习A');
    expect(title.closest('button')).toHaveFocus();
    api.listAllPendingItems.mockRejectedValueOnce(new Error('offline'));
    await act(async () => refreshTodoAgenda());
    expect(screen.getByText('复习A')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /重试/ })).toBeInTheDocument();
  });
});
