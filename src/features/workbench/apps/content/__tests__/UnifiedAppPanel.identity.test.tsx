import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DstuNode } from '@/dstu/types';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
}));

vi.mock('@/dstu', () => ({
  dstu: { get: mocks.get },
}));

vi.mock('@/shared/result', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/shared/result')>();
  return { ...actual, reportError: vi.fn() };
});

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string) => key === 'error.resourceTypeMismatch' ? '资源类型不匹配' : key,
  }),
}));

vi.mock('@/features/learning-hub/apps/views/NoteContentView', () => ({
  __esModule: true,
  default: ({ node }: { node: DstuNode }) => <div data-testid="note-view">{node.name}</div>,
}));

vi.mock('@/features/learning-hub/apps/views/TextbookContentView', () => ({
  __esModule: true,
  default: ({ node }: { node: DstuNode }) => <div data-testid="textbook-view">{node.name}</div>,
}));

vi.mock('@/features/learning-hub/apps/views/FileContentView', () => ({
  __esModule: true,
  default: ({ node }: { node: DstuNode }) => <div data-testid="file-view">{node.name}</div>,
}));

import UnifiedAppPanel from '@/features/learning-hub/apps/UnifiedAppPanel';

function node(overrides: Partial<DstuNode> = {}): DstuNode {
  return {
    id: 'note_1',
    sourceId: 'note_1',
    path: '/folder/note_1',
    name: 'Note one',
    type: 'note',
    size: 10,
    createdAt: 1,
    updatedAt: 2,
    previewType: 'markdown',
    metadata: {},
    ...overrides,
  };
}

describe('UnifiedAppPanel workbench identity', () => {
  beforeEach(() => {
    mocks.get.mockReset();
  });

  afterEach(() => cleanup());

  it('strictType 拒绝在错误应用壳中渲染另一资源类型', async () => {
    mocks.get.mockResolvedValue({ ok: true, value: node() });

    render(
      <UnifiedAppPanel
        type="translation"
        resourceId="note_1"
        dstuPath="/folder/note_1"
        strictType
      />,
    );

    expect(await screen.findByRole('alert')).toHaveTextContent('资源类型不匹配');
    expect(screen.queryByTestId('note-view')).toBeNull();
  });

  it('strictType 拒绝 folder 等非内容节点', async () => {
    mocks.get.mockResolvedValue({
      ok: true,
      value: node({ id: 'folder_1', sourceId: 'folder_1', type: 'folder', name: 'Folder' }),
    });

    render(
      <UnifiedAppPanel
        type="note"
        resourceId="folder_1"
        dstuPath="/folder_1"
        strictType
      />,
    );

    expect(await screen.findByRole('alert')).toHaveTextContent('资源类型不匹配');
    expect(screen.queryByTestId('note-view')).toBeNull();
  });

  it('discards stale loads and reloads the active resource only on explicit request', async () => {
    let resolveOld!: (result: unknown) => void;
    mocks.get
      .mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve; }))
      .mockResolvedValueOnce({ ok: true, value: node({ id: 'note_2', name: 'Current' }) })
      .mockResolvedValueOnce({ ok: true, value: node({ id: 'note_2', name: 'Reloaded' }) });
    const onTitleChange = vi.fn();
    const panel = (resourceId: string, reloadNonce = 0) => (
      <UnifiedAppPanel type="note" resourceId={resourceId} dstuPath="/same" reloadNonce={reloadNonce}
        onTitleChange={onTitleChange} />
    );
    const { rerender } = render(panel('note_1'));
    rerender(panel('note_2'));
    const current = await screen.findByText('Current');
    await act(async () => resolveOld({ ok: true, value: node() }));
    expect(screen.getByText('Current')).toBe(current);
    expect(onTitleChange).toHaveBeenCalledTimes(1);
    rerender(panel('note_2', 1));
    expect(await screen.findByText('Reloaded')).not.toBe(current);
    expect(mocks.get.mock.calls).toEqual([['/note_1'], ['/note_2'], ['/note_2']]);
  });

  it('retries a missing resource locally and ignores a stale title during a move', async () => {
    let resolveRetry!: (result: unknown) => void;
    mocks.get.mockResolvedValueOnce({ ok: true, value: null })
      .mockReturnValueOnce(new Promise(resolve => { resolveRetry = resolve; }));
    const onTitleChange = vi.fn();
    const panel = (title: string) => (
      <UnifiedAppPanel type="note" resourceId="note_1" dstuPath={`/folder/${title}`} title={title}
        onTitleChange={onTitleChange} />
    );
    const { rerender } = render(panel('Old'));
    fireEvent.click(await screen.findByRole('button', { name: 'common:reload' }));
    rerender(panel('Renamed'));
    await act(async () => resolveRetry({ ok: true, value: node() }));
    expect(await screen.findByTestId('note-view')).toBeTruthy();
    expect(onTitleChange).not.toHaveBeenCalled();
    expect(mocks.get).toHaveBeenCalledTimes(2);
  });

  it('strictType 允许 type="file" 加载 node.type="textbook" 的 PDF 附件并挂载 TextbookContentView', async () => {
    mocks.get.mockResolvedValue({
      ok: true,
      value: node({
        id: 'att_pdf1',
        sourceId: 'att_pdf1',
        path: '/att_pdf1',
        name: 'attention.pdf',
        type: 'textbook',
        previewType: 'pdf',
      }),
    });

    render(
      <UnifiedAppPanel
        type="file"
        resourceId="att_pdf1"
        dstuPath="/att_pdf1"
        strictType
      />,
    );

    expect(await screen.findByTestId('textbook-view')).toHaveTextContent('attention.pdf');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByTestId('file-view')).toBeNull();
  });

  it('strictType 对 type="file" 仍拒绝 note/folder 等非文件兼容类型', async () => {
    mocks.get.mockResolvedValue({
      ok: true,
      value: node({ id: 'note_9', sourceId: 'note_9', type: 'note', name: 'Not a file' }),
    });

    render(
      <UnifiedAppPanel
        type="file"
        resourceId="note_9"
        dstuPath="/note_9"
        strictType
      />,
    );

    expect(await screen.findByRole('alert')).toHaveTextContent('资源类型不匹配');
    expect(screen.queryByTestId('note-view')).toBeNull();
  });
});
