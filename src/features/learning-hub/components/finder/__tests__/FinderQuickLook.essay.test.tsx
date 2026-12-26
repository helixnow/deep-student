import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { DstuNode } from '@/dstu/types';
import { FinderQuickLook } from '../FinderQuickLook';
import { enrichQuickLookNode } from '../../../sidebar/quickLookEnricher';

const { read, content, cover, host } = vi.hoisted(() => ({
  read: vi.fn(), content: vi.fn(), cover: vi.fn(), host: { available: true },
}));
vi.mock('@/utils/settingsApi', () => ({ getSettingStrict: read }));
vi.mock('@/utils/shared', () => ({ get isTauriRuntime() { return host.available; } }));
vi.mock('../../../utils/proceduralTextCover', () => ({ renderProceduralTextCoverDataUrl: cover }));
vi.mock('@/dstu', () => ({
  dstu: { get: async () => null, getContent: content },
  pathApi: { getResourceLocation: async () => null },
  folderApi: {},
}));

const session: DstuNode = {
  id: 'essay_session_a', sourceId: 'essay_session_a', type: 'essay', name: '练习',
  path: '/essay_session_a', size: 37, createdAt: 1, updatedAt: 2, metadata: { totalRounds: 0 },
};
const options = {
  currentPath: { viewKind: 'folder', folderId: null, breadcrumbs: [], typeFilter: null },
  t: () => '根目录',
} as Parameters<typeof enrichQuickLookNode>[1];
const preview = (item: DstuNode, open = vi.fn()) => (
  <FinderQuickLook item={item} onClose={vi.fn()} onOpen={open} />
);

beforeEach(() => {
  vi.resetAllMocks();
  host.available = true;
});

it('measures only the session summary and keeps shared text out of the node, cover and Open action', async () => {
  const summary = '练习\n总轮次 0';
  content.mockResolvedValue({ ok: true, value: summary });
  read.mockResolvedValue(JSON.stringify({ inputText: '甲🌱乙', topicText: '私有题目' }));
  const node = await enrichQuickLookNode(session, options);
  expect(read).not.toHaveBeenCalled();
  const open = vi.fn();
  const { rerender } = render(preview(session, open));
  expect(screen.queryByText('37 B')).not.toBeInTheDocument();
  rerender(preview(node, open));
  expect(await screen.findByText('正文 3 个字符')).toBeVisible();
  expect(read).toHaveBeenCalledExactlyOnceWith('essay.draft.essay_session_a');
  expect(screen.getByText('批改轮次').nextElementSibling).toHaveTextContent('0');
  expect(screen.getByText('会话摘要').nextElementSibling).toHaveTextContent(
    `${new TextEncoder().encode(summary).byteLength} B（不含共享草稿）`,
  );
  expect(screen.getByText('会话更新')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '打开' }));
  expect(open).toHaveBeenCalledExactlyOnceWith(node);
  expect(JSON.stringify([node, cover.mock.calls, document.body.innerHTML])).not.toMatch(/甲🌱乙|私有题目/);
});

it.each([
  [null, '暂无正文'],
  ['', '暂无正文'],
  ['{"inputText":"  "}', '暂无正文'],
  ['{"topicText":"题目"}', '暂无正文'],
  ['Legacy text', '正文 11 个字符'],
  ['{"inputText":42}', '暂时无法确认'],
  ['{"unrecognized":true}', '暂时无法确认'],
  ['{"inputText":', '暂时无法确认'],
])('keeps graded rounds separate from the draft snapshot %#', async (raw, expected) => {
  read.mockResolvedValue(raw);
  render(preview({ ...session, metadata: { totalRounds: 2 } }));
  expect(await screen.findByText(expected)).toBeVisible();
  expect(screen.getByText('批改轮次').nextElementSibling).toHaveTextContent('2');
});

it('keeps failed reads distinct from an empty draft and never infers summary bytes from the list', async () => {
  read.mockRejectedValue(new Error('offline'));
  content.mockRejectedValue(new Error('offline'));
  render(preview(await enrichQuickLookNode(session, options)));
  expect(await screen.findByText('暂时无法确认')).toBeVisible();
  expect(screen.queryByText('会话摘要')).not.toBeInTheDocument();
  expect(screen.getByRole('dialog')).not.toHaveTextContent(/37 B|暂无正文|未保存/);
});

it('does not mistake browser-only storage for the shared draft', async () => {
  host.available = false;
  render(preview(session));
  expect(await screen.findByText('暂时无法确认')).toBeVisible();
  expect(read).not.toHaveBeenCalled();
});

it('discards late reads when rapidly switching between sessions with the same name', async () => {
  let finish!: (value: string) => void;
  read.mockResolvedValueOnce('one')
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce('one more');
  const { rerender } = render(preview(session));
  expect(await screen.findByText('正文 3 个字符')).toBeVisible();
  rerender(preview({ ...session, id: 'essay_session_b', sourceId: 'essay_session_b' }));
  expect(screen.getByRole('status')).toHaveTextContent('读取中');
  await waitFor(() => expect(read).toHaveBeenNthCalledWith(2, 'essay.draft.essay_session_b'));
  rerender(preview(session));
  expect(await screen.findByText('正文 8 个字符')).toBeVisible();
  await act(async () => finish('late'));
  expect(screen.getByRole('status')).toHaveTextContent('正文 8 个字符');
});

it('reads again on reopening a session even if its title and summary did not change', async () => {
  read.mockResolvedValueOnce(null).mockResolvedValueOnce('New sentence.');
  const first = render(preview(session));
  expect(await screen.findByText('暂无正文')).toBeVisible();
  first.unmount();
  render(preview(session));
  expect(await screen.findByText('正文 13 个字符')).toBeVisible();
});

it('keeps index snippets and individual essays independent of shared drafts', async () => {
  const match = { ...session, metadata: { matchSource: 'index', snippet: '检索摘录' } };
  const { rerender } = render(preview(await enrichQuickLookNode(match, options)));
  expect(screen.getByText('检索摘录')).toBeVisible();
  expect(content).not.toHaveBeenCalled();
  expect(screen.queryByText('共享草稿')).not.toBeInTheDocument();
  expect(screen.getByText('会话更新')).toBeVisible();
  rerender(preview({ ...session, id: 'essay_1', sourceId: 'essay_1' }));
  expect(screen.getByText('大小').nextElementSibling).toHaveTextContent('37 B');
  expect(read).not.toHaveBeenCalled();
});
