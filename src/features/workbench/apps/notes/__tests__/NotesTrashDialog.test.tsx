import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DstuNode } from '@/dstu';

const { listTrash, restoreItem, permanentlyDelete, emptyTrash, notifyMock } = vi.hoisted(() => ({
  listTrash: vi.fn(),
  restoreItem: vi.fn(),
  permanentlyDelete: vi.fn(),
  emptyTrash: vi.fn(),
  notifyMock: vi.fn(),
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: notifyMock,
}));

vi.mock('@/dstu', () => ({
  trashApi: {
    listTrash,
    restoreItem,
    permanentlyDelete,
    emptyTrash,
  },
}));

import { NotesTrashDialog } from '../NotesTrashDialog';

function node(overrides: Partial<DstuNode> = {}): DstuNode {
  return {
    id: 'note_1',
    sourceId: 'note_1',
    path: '/_trash/note_1',
    name: 'Draft note',
    type: 'note',
    createdAt: 1_000,
    updatedAt: 3_000,
    ...overrides,
  };
}

function renderDialog(
  overrides: Partial<React.ComponentProps<typeof NotesTrashDialog>> = {},
) {
  const onOpenChange = vi.fn();
  const onChanged = vi.fn();
  const result = render(
    <NotesTrashDialog
      open
      onOpenChange={onOpenChange}
      onChanged={onChanged}
      {...overrides}
    />,
  );
  return { onOpenChange, onChanged, ...result };
}

describe('NotesTrashDialog', () => {
  beforeEach(() => {
    listTrash.mockReset();
    restoreItem.mockReset();
    permanentlyDelete.mockReset();
    emptyTrash.mockReset();
    notifyMock.mockReset();
    listTrash.mockResolvedValue({ ok: true, value: [] });
    restoreItem.mockResolvedValue({ ok: true, value: undefined });
    permanentlyDelete.mockResolvedValue({ ok: true, value: undefined });
    emptyTrash.mockResolvedValue({ ok: true, value: 0 });
  });

  it('loads note + mindmap + folder items sorted by deleted time desc', async () => {
    listTrash.mockResolvedValueOnce({
      ok: true,
      value: [
        node({ id: 'note_old', name: 'Old', updatedAt: 100 }),
        node({
          id: 'mindmap_new',
          sourceId: 'mindmap_new',
          path: '/_trash/mindmap_new',
          name: 'Map',
          type: 'mindmap',
          updatedAt: 500,
        }),
        node({
          id: 'fld_mid',
          sourceId: 'fld_mid',
          path: '/_trash/fld_mid',
          name: 'Folder',
          type: 'folder',
          updatedAt: 300,
        }),
        node({
          id: 'essay_skip',
          sourceId: 'essay_skip',
          path: '/_trash/essay_skip',
          name: 'Essay',
          type: 'essay',
          updatedAt: 900,
        }),
      ],
    });

    renderDialog();

    const panel = await screen.findByRole('region', { name: /回收站|Trash/i });
    await waitFor(() =>
      expect(listTrash).toHaveBeenCalledWith(100, 0, ['note', 'mindmap', 'folder']),
    );

    const names = within(panel).getAllByText(/Old|Map|Folder|Essay/).map((el) => el.textContent);
    expect(names).toEqual(['Map', 'Folder', 'Old']);
  });

  it('restores an item and notifies the host', async () => {
    listTrash.mockResolvedValueOnce({
      ok: true,
      value: [node()],
    });
    const { onChanged } = renderDialog();

    const restore = await screen.findByRole('button', { name: /恢复 Draft note|Restore Draft note/i });
    fireEvent.click(restore);

    await waitFor(() => expect(restoreItem).toHaveBeenCalledWith('note_1', 'note'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(screen.queryByText('Draft note')).toBeNull();
  });

  it('selects/previews without restoring when clicking a trashed title or pressing Enter on row (S1-14)', async () => {
    listTrash.mockResolvedValueOnce({
      ok: true,
      value: [node({ name: 'S114_保留恢复笔记', metadata: { contentPreview: 'Deleted preview body' } })],
    });
    const { onChanged } = renderDialog();

    // Title itself exposes an interactive button role so clicking/targeting it selects & previews
    // rather than falling through to the "恢复 <name>" button.
    const titleButton = await screen.findByRole('button', { name: 'S114_保留恢复笔记', exact: true });
    expect(titleButton).toHaveAttribute('aria-pressed', 'false');

    const titleText = within(titleButton).getByText('S114_保留恢复笔记');
    fireEvent.click(titleText);
    expect(restoreItem).not.toHaveBeenCalled();
    expect(titleButton).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('ntd-selected-preview')).toHaveTextContent('Deleted preview body');

    const row = titleButton.closest('[data-trash-row]') as HTMLElement;
    expect(row).toHaveAttribute('data-selected', 'true');

    fireEvent.keyDown(row, { key: 'Enter' });
    expect(restoreItem).not.toHaveBeenCalled();
    expect(row).not.toHaveAttribute('data-selected', 'true');

    // Only clicking the explicit "恢复" button performs restore.
    const restoreButton = screen.getByRole('button', {
      name: /恢复 S114_保留恢复笔记|Restore S114_保留恢复笔记/i,
    });
    fireEvent.click(restoreButton);
    await waitFor(() => expect(restoreItem).toHaveBeenCalledWith('note_1', 'note'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('permanently deletes after confirm', async () => {
    listTrash.mockResolvedValueOnce({
      ok: true,
      value: [node()],
    });
    const { onChanged } = renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: /彻底删除 Draft note|Delete Draft note permanently/i }));
    const confirm = await screen.findByRole('group', { name: /彻底删除|Delete permanently/i });
    fireEvent.click(within(confirm).getByRole('button', { name: /彻底删除|Delete permanently/i }));

    await waitFor(() => expect(permanentlyDelete).toHaveBeenCalledWith('note_1', 'note'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('empties the trash after confirm and shows count', async () => {
    listTrash.mockResolvedValueOnce({
      ok: true,
      value: [
        node(),
        node({
          id: 'mindmap_2',
          sourceId: 'mindmap_2',
          path: '/_trash/mindmap_2',
          name: 'Map',
          type: 'mindmap',
          updatedAt: 4_000,
        }),
      ],
    });
    const { onChanged } = renderDialog();

    const emptyBtn = await screen.findByRole('button', { name: /清空回收站（2）|Empty trash \(2\)/i });
    fireEvent.click(emptyBtn);
    const confirm = await screen.findByRole('group', { name: /清空回收站|Empty trash/i });
    expect(confirm).toHaveTextContent(/2/);
    fireEvent.click(within(confirm).getByRole('button', { name: /^清空$|^Empty$/i }));

    await waitFor(() => expect(emptyTrash).toHaveBeenCalledWith(['note', 'mindmap', 'folder']));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(await screen.findByText(/回收站为空|Trash is empty/i)).toBeInTheDocument();
  });

  // 非模态面板设计（见组件注释）：role="region"、无 Tab 焦点陷阱，Escape 关闭
  it('renders as a non-modal region and closes on Escape', async () => {
    listTrash.mockResolvedValueOnce({ ok: true, value: [node()] });
    const { onOpenChange } = renderDialog();

    const panel = await screen.findByRole('region', { name: /回收站|Trash/i });
    await waitFor(() => expect(listTrash).toHaveBeenCalled());
    expect(within(panel).getAllByRole('button').length).toBeGreaterThan(1);

    fireEvent.keyDown(document, { key: 'Escape', bubbles: true });
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it('shows empty state when trash has no workspace items', async () => {
    listTrash.mockResolvedValueOnce({ ok: true, value: [] });
    renderDialog();
    expect(await screen.findByText(/回收站为空|Trash is empty/i)).toBeInTheDocument();
  });

  it('does not render when closed', () => {
    render(
      <NotesTrashDialog open={false} onOpenChange={vi.fn()} />,
    );
    expect(screen.queryByRole('region')).toBeNull();
    expect(listTrash).not.toHaveBeenCalled();
  });

  it('surfaces load errors with retry', async () => {
    listTrash
      .mockResolvedValueOnce({
        ok: false,
        error: { toUserMessage: () => 'boom' },
      })
      .mockResolvedValueOnce({ ok: true, value: [] });

    renderDialog();
    expect(await screen.findByText('boom')).toBeInTheDocument();
    // 头部刷新按钮与错误条内的重试按钮同名，限定在错误提示内点击
    const errorBar = screen.getByRole('alert');
    fireEvent.click(within(errorBar).getByRole('button', { name: /重试|Retry/i }));
    await waitFor(() => expect(listTrash).toHaveBeenCalledTimes(2));
  });

  it('prevents duplicate restoreItem calls on rapid clicks, keeps row on failure, and guards capture-phase Escape within 80ms post-IME window', async () => {
    let resolveRestore!: (res: { ok: boolean; value?: undefined; error?: { toUserMessage: () => string } }) => void;
    restoreItem.mockImplementationOnce(
      () => new Promise((resolve) => { resolveRestore = resolve; }),
    );
    listTrash.mockResolvedValueOnce({ ok: true, value: [node({ name: 'Guarded Note' })] });

    let fakeNow = 5_000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);
    const { onOpenChange } = renderDialog();

    const restoreBtn = await screen.findByRole('button', { name: /恢复 Guarded Note|Restore Guarded Note/i });
    fireEvent.click(restoreBtn);
    fireEvent.click(restoreBtn);
    expect(restoreItem).toHaveBeenCalledTimes(1);
    expect(restoreBtn).toBeDisabled();
    // Honest receipt: row remains visible while restore is still in flight
    expect(screen.getByText('Guarded Note')).toBeInTheDocument();

    resolveRestore({ ok: false, error: { toUserMessage: () => '恢复冲突' } });
    await waitFor(() => expect(notifyMock).toHaveBeenCalledWith('error', '恢复冲突'));
    expect(screen.getByText('Guarded Note')).toBeInTheDocument();
    await waitFor(() => expect(restoreBtn).not.toBeDisabled());

    // Capture-phase Escape within 80ms after compositionend does NOT dismiss dialog
    const panel = screen.getByRole('region', { name: /回收站|Trash/i });
    fireEvent.compositionStart(panel);
    fireEvent.compositionEnd(panel);
    fakeNow = 5_040;
    fireEvent.keyDown(panel, { key: 'Escape', bubbles: true });
    expect(onOpenChange).not.toHaveBeenCalled();

    fakeNow = 5_150;
    fireEvent.keyDown(panel, { key: 'Escape', bubbles: true });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    nowSpy.mockRestore();
  });
});
