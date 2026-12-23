import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { StudyRecords } from '../StudyRecords';
import { manageStudyRecords, openStudySource, type StudyOpenResult, type StudyPage, type StudyRecord } from '@/api/memoryApi';

const active = vi.hoisted(() => ({ id: 'current', listeners: new Set<() => void>() }));
vi.mock('@/features/chat/core/session/sessionManager', () => ({
  sessionManager: {
    getCurrentSessionId: () => active.id,
    subscribe: (fn: () => void) => {
      active.listeners.add(fn);
      return () => active.listeners.delete(fn);
    },
  },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { count: number }) =>
      [key.split('.').pop(), options?.count].join(' ').trim(),
  }),
}));
const reveal = vi.hoisted(() => vi.fn());
vi.mock('@/ui-kernel/bootstrap', () => ({ getAppKernel: () => ({ anchors: { reveal } }) }));
vi.mock('@/api/memoryApi', () => ({ manageStudyRecords: vi.fn(), openStudySource: vi.fn() }));
const authorize = vi.mocked(openStudySource);

const manage = vi.mocked(manageStudyRecords);
const item: StudyRecord = {
  id: 'claim_a', kind: 'goal', revision: 2, expiresAt: null, content: '复习讲义',
  sources: [{ id: 'note_math', kind: 'vfs', page: 12, offset: 0 }],
};
const page: StudyPage = { items: [item], more: false, scope: '数学' };
const restricted = { ...page, items: [{ ...item, content: null, sources: [] }] };

function pendingPage<T = StudyPage>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function openRecords() {
  const view = render(<StudyRecords />);
  expect(manage).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('title'));
  return view;
}

beforeEach(() => {
  manage.mockReset();
  authorize.mockReset();
  reveal.mockReset();
  active.id = 'current';
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('keeps mixed text and full IDs readable, including byte zero, without fetching details', async () => {
  const id = 'claim_' + 'a'.repeat(240);
  const sourceId = 'note_' + 'b'.repeat(240);
  const content = '复习 Study https://example.com/' + 'x'.repeat(240) + ' 讲义';
  manage.mockResolvedValueOnce({
    ...page, items: [{ ...item, id, content, sources: [{ ...item.sources[0], id: sourceId }] }],
  });
  openRecords();
  expect(await screen.findByText(content)).toHaveClass('whitespace-pre-wrap', 'break-words', 'min-w-0');
  expect(screen.getByText('sourceCount 1')).toBeVisible();
  const summary = screen.getByText('why');
  const details = summary.closest('details')!;
  expect(details.open).toBe(false);
  fireEvent.click(summary);
  expect(screen.getByText(sourceId)).not.toBeVisible();
  fireEvent.click(screen.getByText('sourceId'));
  expect(screen.getByText(sourceId)).toBeVisible();
  expect(details).toHaveClass('min-w-0');
  for (const value of [id, sourceId]) expect(screen.getByText(value)).toHaveClass('break-all');
  for (const value of ['page 12', 'byte 0']) {
    expect(screen.getByText(value)).toHaveClass('tabular-nums', 'whitespace-nowrap');
  }
  expect(manage).toHaveBeenCalledTimes(1);
});

it('distinguishes a failed read from an empty space and retries in place', async () => {
  manage.mockRejectedValueOnce(new Error('internal')).mockResolvedValueOnce({ ...page, items: [] });
  openRecords();
  expect(await screen.findByRole('alert')).toHaveTextContent('loadError');
  expect(screen.queryByText('empty')).toBeNull();
  fireEvent.click(screen.getByText('retry'));
  expect(await screen.findByText('empty')).toBeVisible();
  expect(screen.getByText('emptyHint')).toBeVisible();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(manage).toHaveBeenLastCalledWith('current', 0, { action: 'list' });
});

it('clears the draft and old sources on invalidation and only allows confirmed withdrawal', async () => {
  manage.mockResolvedValueOnce(page).mockResolvedValueOnce(restricted)
    .mockResolvedValueOnce({ ...page, items: [] });
  openRecords();
  fireEvent.click(await screen.findByText('edit'));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '草稿' } });
  fireEvent.click(screen.getByText('refresh'));
  expect(await screen.findByText('review')).toBeVisible();
  expect(screen.getByText('reviewHint')).toBeVisible();
  expect(screen.queryByText('复习讲义')).toBeNull();
  expect(screen.queryByText('note_math')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByText('edit')).toBeNull();
  expect(screen.queryByText('why')).toBeNull();
  expect(screen.queryByText('empty')).toBeNull();
  fireEvent.click(screen.getByText('startWithdraw'));
  expect(screen.getByText('confirm')).toBeVisible();
  expect(manage).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByText('withdraw'));
  expect(await screen.findByText('empty')).toBeVisible();
  expect(manage).toHaveBeenLastCalledWith('current', 0, { action: 'withdraw', id: item.id, revision: 2 });
});

it('identifies restricted records of the same kind and revision before withdrawing the second', async () => {
  const ids = ['claim_1234567890abcdef111111', 'claim_1234567890abcdef222222'];
  const items: StudyRecord[] = ids.map(id => ({
    ...item, id, kind: 'plan', revision: 1, content: null, sources: [],
  }));
  manage.mockResolvedValueOnce({ ...page, items }).mockResolvedValueOnce({ ...page, items: [items[0]] });
  openRecords();
  const rows = (await screen.findAllByText('review')).map(text => within(text.closest('section')!));
  expect(rows).toHaveLength(2);
  rows.forEach((row, index) => {
    const identifier = row.getByTitle(ids[index]);
    expect(identifier).toBeVisible();
    expect(identifier).toHaveTextContent(index === 0 ? 'claim_12…111111' : 'claim_12…222222');
    expect(row.getByRole('button', { name: `startWithdraw ${ids[index]}` })).toBeVisible();
    expect(row.queryByText('复习讲义')).toBeNull();
    expect(row.queryByText('note_math')).toBeNull();
    expect(row.queryByText('why')).toBeNull();
    expect(row.queryByText(/sourceCount/)).toBeNull();
    expect(row.queryByRole('list')).toBeNull();
    expect(row.queryByText('edit')).toBeNull();
  });
  fireEvent.click(rows[1].getByText('startWithdraw'));
  expect(rows[1].getByText('confirm')).toBeVisible();
  expect(rows[1].getByText(ids[1])).toBeVisible();
  expect(screen.queryByText(ids[0])).toBeNull();
  expect(manage).toHaveBeenCalledTimes(1);
  fireEvent.click(rows[1].getByRole('button', { name: `withdraw ${ids[1]}` }));
  await waitFor(() => expect(screen.queryByTitle(ids[1])).toBeNull());
  expect(screen.getByTitle(ids[0])).toBeVisible();
  expect(manage).toHaveBeenCalledTimes(2);
  expect(manage).toHaveBeenLastCalledWith('current', 0, { action: 'withdraw', id: ids[1], revision: 1 });
});

it('shows full restricted IDs when their abbreviated forms would be identical', async () => {
  const ids = ['claim_12aaaaaa345678', 'claim_12bbbbbb345678'];
  manage.mockResolvedValueOnce({
    ...page, items: ids.map(id => ({ ...item, id, content: null, sources: [] })),
  });
  openRecords();
  for (const id of ids) expect(await screen.findByText(id)).toBeVisible();
});

it('uses the corrected record and its new revision for subsequent actions', async () => {
  manage.mockResolvedValueOnce(page)
    .mockResolvedValueOnce({ ...page, items: [{ ...item, content: '新目标', revision: 3 }] })
    .mockResolvedValueOnce({ ...page, items: [] });
  openRecords();
  fireEvent.click(await screen.findByText('edit'));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '新目标' } });
  fireEvent.click(screen.getByText('save'));
  expect(await screen.findByText('v3')).toBeVisible();
  expect(screen.getByText('新目标')).toBeVisible();
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(screen.getByText('startWithdraw'));
  fireEvent.click(screen.getByText('cancel'));
  expect(manage).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByText('startWithdraw'));
  fireEvent.click(screen.getByText('withdraw'));
  expect(await screen.findByText('empty')).toBeVisible();
  expect(manage).toHaveBeenLastCalledWith('current', 0, { action: 'withdraw', id: item.id, revision: 3 });
});

it('submits the displayed revision and rereads after a conflict without replaying the edit', async () => {
  manage.mockResolvedValueOnce(page).mockRejectedValueOnce(new Error('stale'))
    .mockResolvedValueOnce(restricted);
  openRecords();
  fireEvent.click(await screen.findByText('edit'));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '更正' } });
  fireEvent.click(screen.getByText('save'));
  expect(await screen.findByRole('alert')).toHaveTextContent('error');
  expect(manage).toHaveBeenLastCalledWith('current', 0, {
    action: 'edit', id: item.id, revision: 2, content: '更正',
  });
  expect(screen.queryByText('复习讲义')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(screen.getByText('retry'));
  expect(await screen.findByText('review')).toBeVisible();
  expect(manage).toHaveBeenLastCalledWith('current', 0, { action: 'list' });
  expect(screen.queryByText('edit')).toBeNull();
});

it('retries a failed next page at its offset and returns to the first page', async () => {
  const first = { ...page, more: true };
  manage.mockResolvedValueOnce(first).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ ...page, items: [{ ...item, content: '第二页' }] })
    .mockResolvedValueOnce(first);
  openRecords();
  fireEvent.click(await screen.findByText('next'));
  fireEvent.click(await screen.findByText('retry'));
  expect(await screen.findByText('第二页')).toBeVisible();
  expect(screen.queryByText('next')).toBeNull();
  fireEvent.click(screen.getByText('prev'));
  expect(await screen.findByText('复习讲义')).toBeVisible();
  expect(manage.mock.calls.map(([, offset]) => offset)).toEqual([0, 8, 8, 0]);
});

it('drops a late response after switching sessions', async () => {
  const old = pendingPage();
  manage.mockReturnValueOnce(old.promise).mockResolvedValueOnce(restricted);
  openRecords();
  await waitFor(() => expect(manage).toHaveBeenCalledTimes(1));
  act(() => {
    active.id = 'other';
    active.listeners.forEach(fn => fn());
  });
  expect(screen.getByText('title').closest('details')?.open).toBe(false);
  fireEvent.click(screen.getByText('title'));
  expect(await screen.findByText('review')).toBeVisible();
  expect(manage).toHaveBeenLastCalledWith('other', 0, { action: 'list' });
  await act(async () => old.resolve(page));
  expect(screen.queryByText('复习讲义')).toBeNull();
  expect(screen.getByText('review')).toBeVisible();
});

it('ignores the previous request when closed and reopened in the same session', async () => {
  const old = pendingPage();
  manage.mockReturnValueOnce(old.promise).mockResolvedValueOnce(restricted);
  openRecords();
  await waitFor(() => expect(manage).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByText('title'));
  await waitFor(() => expect(screen.getByText('refresh')).toBeEnabled());
  fireEvent.click(screen.getByText('title'));
  expect(await screen.findByText('review')).toBeVisible();
  await act(async () => old.resolve(page));
  expect(screen.queryByText('复习讲义')).toBeNull();
});

it('delays feedback until 300 ms and clears the timer on fast completion and unmount', async () => {
  const fast = pendingPage();
  const slow = pendingPage();
  manage.mockResolvedValueOnce(page).mockReturnValueOnce(fast.promise)
    .mockReturnValueOnce(slow.promise).mockReturnValueOnce(pendingPage().promise);
  const view = openRecords();
  await screen.findByText('复习讲义');
  vi.useFakeTimers();
  const refresh = screen.getByText('refresh');
  fireEvent.click(refresh);
  expect(refresh).toBeDisabled();
  act(() => { vi.advanceTimersByTime(299); });
  expect(screen.queryByRole('status')).toBeNull();
  await act(async () => fast.resolve(page));
  expect(vi.getTimerCount()).toBe(0);
  expect(screen.queryByRole('status')).toBeNull();

  fireEvent.click(refresh);
  act(() => { vi.advanceTimersByTime(300); });
  expect(screen.getByRole('status')).toHaveTextContent('busy');
  expect(screen.getByText('复习讲义')).toBeVisible();
  await act(async () => slow.resolve(page));
  expect(screen.queryByRole('status')).toBeNull();
  expect(refresh).toBeEnabled();

  fireEvent.click(refresh);
  expect(vi.getTimerCount()).toBe(1);
  view.unmount();
  expect(vi.getTimerCount()).toBe(0);
});

async function showSources(sources: StudyRecord['sources']) {
  manage.mockResolvedValueOnce({ ...page, items: [{ ...item, sources }] });
  openRecords();
  fireEvent.click(await screen.findByText('why'));
  return screen.getAllByRole('listitem').map(row => within(row));
}

it('identifies untitled notes in the row and button while keeping full IDs collapsed', async () => {
  const ids = ['note_1234567890abcdef111111', 'note_1234567890abcdef222222'];
  const rows = await showSources(ids.map(id => ({
    id, kind: 'vfs', title: null, sourceType: 'notes', canOpen: true, page: null, offset: null,
  })));
  rows.forEach((row, i) => {
    const shortId = i === 0 ? 'note_123…111111' : 'note_123…222222';
    expect(row.getByText(shortId)).toBeVisible();
    expect(row.getByRole('button', { name: 'openSource notes ' + shortId })).toBeVisible();
    expect(row.getByText(ids[i])).not.toBeVisible();
    fireEvent.click(row.getByText('sourceId'));
    expect(row.getByText(ids[i])).toBeVisible();
  });
});

it('distinguishes pages and byte offsets of one PDF, falling back to ordinals for identical locations', async () => {
  const pdf = { id: 'file_1234567890abcdef111111', kind: 'vfs', title: '讲义', sourceType: 'files', canOpen: true } as const;
  const rows = await showSources([
    { ...pdf, page: 2, offset: 0 }, { ...pdf, page: 3, offset: 0 },
    { ...pdf, page: 3, offset: 9 }, { ...pdf, page: 3, offset: 9 },
  ]);
  const locations = ['page 2 byte 0', 'page 3 byte 0', 'page 3 byte 9 #3', 'page 3 byte 9 #4'];
  rows.forEach((row, i) => {
    expect(row.getByText('file_123…111111')).toBeVisible();
    expect(row.getByText(i === 0 ? 'page 2' : 'page 3')).toBeVisible();
    expect(row.getByText(i < 2 ? 'byte 0' : 'byte 9')).toBeVisible();
    if (i >= 2) expect(row.getByText('#' + (i + 1))).toBeVisible();
    expect(row.getByRole('button', { name: 'openSource 讲义 file_123…111111 ' + locations[i] })).toBeVisible();
    expect(row.getByText(pdf.id)).not.toBeVisible();
  });
});

it('distinguishes different IDs with the same compact form and title', async () => {
  const rows = await showSources(['note_123aaaaaa111111', 'note_123bbbbbb111111'].map(id => ({
    id, kind: 'vfs', title: '物理实验', canOpen: true, page: null, offset: null,
  })));
  rows.forEach((row, i) => {
    expect(row.getByText('#' + (i + 1))).toBeVisible();
    expect(row.getByRole('button', { name: 'openSource 物理实验 note_123…111111 #' + (i + 1) })).toBeVisible();
  });
});

it('keeps a literal title distinct from another source’s generated name', async () => {
  const note = { kind: 'vfs', sourceType: 'notes', canOpen: true, page: null, offset: null } as const;
  const rows = await showSources([
    { ...note, id: 'note_1234567890abcdef111111', title: null },
    { ...note, id: 'note_other', title: 'notes note_123…111111' },
  ]);
  rows.forEach((row, i) => {
    expect(row.getByText('#' + (i + 1))).toBeVisible();
    expect(row.getByRole('button', { name: 'openSource notes note_123…111111 #' + (i + 1) })).toBeVisible();
  });
});

it('renders STEM titles as visible plain text without extra IDs on unique labels', async () => {
  const titles = ['微积分 dy/dx', '速度 (m/s)', '不等式 x < y', 'a<b>c', 'Array<T>', 'TCP/IP 协议', 'std::vector'];
  const rows = await showSources(titles.map((title, i) => ({
    id: 'note_' + i, kind: 'vfs', title, canOpen: true, page: null, offset: null,
  })));
  rows.forEach((row, i) => {
    expect(row.getByText(titles[i])).toBeVisible();
    expect(row.getByText(titles[i]).childElementCount).toBe(0);
    expect(row.getByRole('button', { name: 'openSource ' + titles[i] })).toBeVisible();
  });
});

const titled: StudyPage = {
  ...page, items: [{ ...item, sources: [
    { ...item.sources[0], title: '高等数学讲义', sourceType: 'files', canOpen: true },
    { id: 'event_1', kind: 'event', title: '导数', sourceType: 'wrong', canOpen: true, page: null, offset: null },
    { id: 'memo_1', kind: 'memory', title: '个人目标', canOpen: false, page: null, offset: null },
  ] }],
};
const question = { kind: 'qbank', resourceId: 'exam_1', questionId: 'q_2' } as const;

async function expandSources() {
  manage.mockResolvedValueOnce(titled);
  openRecords();
  fireEvent.click(await screen.findByText('why'));
  return screen.findByRole('button', { name: 'openSource 导数' });
}

it('keeps details expanded and checks only the selected button before revealing the authorized question', async () => {
  const pending = pendingPage<StudyOpenResult>();
  authorize.mockReturnValueOnce(pending.promise);
  reveal.mockResolvedValueOnce({ ok: true, outcome: 'opened-and-revealed' });
  const button = await expandSources();
  expect(screen.getByText('高等数学讲义')).toBeVisible();
  expect(screen.getByText('event · wrong')).toBeVisible();
  expect(screen.getByText('个人目标')).toBeVisible();
  expect(screen.queryByRole('button', { name: /个人目标/ })).toBeNull();
  expect(screen.getByText('event_1')).not.toBeVisible();
  fireEvent.click(within(button.closest('li')!).getByText('sourceId'));
  expect(screen.getByText('event_1')).toBeVisible();
  fireEvent.click(button);
  fireEvent.click(button);
  expect(authorize).toHaveBeenCalledTimes(1);
  expect(authorize).toHaveBeenCalledWith('current', item.id, 2, 1);
  expect(reveal).not.toHaveBeenCalled();
  expect(button).toHaveAttribute('aria-busy', 'true');
  expect(screen.getByText('opening')).toBeVisible();
  expect(screen.getByRole('button', { name: 'openSource 高等数学讲义' })).toBeEnabled();
  expect(screen.getByText('event_1')).toBeVisible();
  await act(async () => pending.resolve({ ok: true, target: question }));
  expect(reveal).toHaveBeenCalledWith(question, expect.objectContaining({ splitIfClosed: true, pulse: true }));
  expect(button).toHaveAttribute('aria-busy', 'false');
  expect(screen.queryByRole('status')).toBeNull();
});

it.each(['stale', 'unauthorized'] as const)('clears a %s preview before rereading the current page', async reason => {
  const next = pendingPage();
  manage.mockResolvedValueOnce({ ...page, more: true }).mockResolvedValueOnce(titled).mockReturnValueOnce(next.promise);
  authorize.mockResolvedValueOnce({ ok: false, reason });
  openRecords();
  fireEvent.click(await screen.findByText('next'));
  await screen.findByText('sourceCount 3');
  fireEvent.click(screen.getByText('why'));
  fireEvent.click(screen.getByRole('button', { name: 'openSource 导数' }));
  expect(await screen.findByText('sourceChanged')).toBeVisible();
  expect(screen.queryByText('导数')).toBeNull();
  expect(screen.queryByText('复习讲义')).toBeNull();
  expect(manage).toHaveBeenLastCalledWith('current', 8, { action: 'list' });
  await act(async () => next.resolve(restricted));
  expect(screen.getByText('review')).toBeVisible();
  expect(reveal).not.toHaveBeenCalled();
});

it.each(['session', 'scope', 'refresh'])('ignores a late authorization after a %s change', async change => {
  const pending = pendingPage<StudyOpenResult>();
  authorize.mockReturnValueOnce(pending.promise);
  fireEvent.click(await expandSources());
  manage.mockResolvedValueOnce(restricted);
  if (change === 'session') {
    act(() => {
      active.id = 'other';
      active.listeners.forEach(fn => fn());
    });
  } else {
    if (change === 'scope') act(() => { window.dispatchEvent(new CustomEvent('study-space:changed')); });
    else fireEvent.click(screen.getByText('refresh'));
    expect(await screen.findByText('review')).toBeVisible();
  }
  await act(async () => pending.resolve({ ok: true, target: question }));
  expect(screen.queryByText('导数')).toBeNull();
  expect(reveal).not.toHaveBeenCalled();
});

it.each([
  [false, 'unhandled', 'openError'],
  [false, 'opened-and-revealed', 'openError'],
  [true, 'invalid-anchor', 'openError'],
  [true, 'opened-via-host', 'openedOnly'],
] as const)('reports kernel result %s / %s without claiming exact focus', async (ok, outcome, message) => {
  const target = { kind: 'pdf', resourceId: 'file_a', page: 3 } as const;
  authorize.mockResolvedValueOnce({ ok: true, target });
  reveal.mockResolvedValueOnce({ ok, outcome });
  await expandSources();
  fireEvent.click(screen.getByRole('button', { name: 'openSource 高等数学讲义' }));
  expect(await screen.findByText(message)).toBeVisible();
  expect(reveal).toHaveBeenCalledWith(target, expect.anything());
  expect(screen.getByText('byte 0')).toBeVisible();
});

it('keeps raw errors private and cancels pending viewer work on scope changes', async () => {
  authorize.mockRejectedValueOnce(new Error('/private/path')).mockResolvedValueOnce({ ok: true, target: question });
  const button = await expandSources();
  fireEvent.click(button);
  expect(await screen.findByText('openError')).toBeVisible();
  expect(screen.queryByText(/private/)).toBeNull();
  const pending = pendingPage<{ ok: boolean; outcome: string }>();
  reveal.mockReturnValueOnce(pending.promise);
  fireEvent.click(button);
  await waitFor(() => expect(reveal).toHaveBeenCalledTimes(1));
  manage.mockResolvedValueOnce(restricted);
  act(() => { window.dispatchEvent(new CustomEvent('study-space:changed')); });
  expect(reveal.mock.calls[0][1].signal.aborted).toBe(true);
  await act(async () => pending.resolve({ ok: true, outcome: 'opened-via-host' }));
  expect(screen.queryByText('openedOnly')).toBeNull();
});
