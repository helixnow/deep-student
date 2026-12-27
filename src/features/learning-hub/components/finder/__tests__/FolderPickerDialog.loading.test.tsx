import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { FinderMoveFolderDialog } from '../../../sidebar/FinderMoveFolderDialog';
import { FolderPickerDialog } from '../FolderPickerDialog';

const getFolderTree = vi.hoisted(() => vi.fn());
vi.mock('@/dstu', () => ({ folderApi: { getFolderTree } }));

afterEach(() => {
  cleanup();
  getFolderTree.mockReset();
});

const tree = (id: string) => ({ ok: true, value: [{ folder: { id, title: id }, children: [] }] });
const failure = { ok: false, error: { toUserMessage: () => '暂时无法读取目录' } };

function reopenPicker(inline: boolean) {
  const onConfirm = vi.fn();
  const picker = (open: boolean) => (
    <FolderPickerDialog inline={inline} open={open} onOpenChange={vi.fn()} onConfirm={onConfirm} confirmLabel="确认目录" />
  );
  const { rerender } = render(picker(true));
  rerender(picker(false));
  rerender(picker(true));
  return onConfirm;
}

it.each([
  { inline: false, previous: tree('旧目录') },
  { inline: true, previous: failure },
])('keeps the selected folder visible and confirmable after a previous load settles (inline=$inline)', async ({ inline, previous }) => {
  let finish!: () => void;
  getFolderTree.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve(previous); }))
    .mockResolvedValueOnce(tree('新目录'));

  const onConfirm = reopenPicker(inline);
  fireEvent.click(await screen.findByRole('treeitem', { name: '新目录' }));
  await act(async () => finish());

  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByText('旧目录')).toBeNull();
  expect(screen.getByRole('treeitem', { name: '新目录' })).toHaveAttribute('aria-selected', 'true');
  fireEvent.click(screen.getByRole('button', { name: '确认目录' }));
  expect(onConfirm).toHaveBeenCalledExactlyOnceWith('新目录');
});

it('does not enable a stale destination during reload and lets the current failure retry', async () => {
  let finishOld!: () => void;
  let finishCurrent!: () => void;
  getFolderTree.mockReturnValueOnce(new Promise(resolve => { finishOld = () => resolve(tree('旧目录')); }))
    .mockReturnValueOnce(new Promise(resolve => { finishCurrent = () => resolve(failure); }))
    .mockResolvedValueOnce(tree('恢复的目录'));

  const onConfirm = reopenPicker(false);
  await act(async () => finishOld());
  const confirm = screen.getByRole('button', { name: '确认目录' });
  expect(confirm).toBeDisabled();
  expect(screen.queryByRole('tree')).toBeNull();
  await act(async () => finishCurrent());
  expect(screen.getByRole('alert')).toHaveTextContent('暂时无法读取目录');
  expect(confirm).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  fireEvent.click(await screen.findByRole('treeitem', { name: '恢复的目录' }));
  fireEvent.click(confirm);
  expect(onConfirm).toHaveBeenCalledExactlyOnceWith('恢复的目录');
});

it('keeps the picker’s first-level expansion and the move dialog’s full expansion', async () => {
  const branch = {
    folder: { id: 'root', title: '课程' },
    children: [
      { folder: { id: 'chapter', title: '章节' }, children: tree('练习').value },
      ...tree('__system__').value,
      ...tree('__archive__').value,
    ],
  };
  getFolderTree.mockResolvedValue({ ok: true, value: [branch] });
  const props = { open: true, onConfirm: vi.fn(), onOpenChange: vi.fn() };
  const view = render(<FolderPickerDialog {...props} />);
  await screen.findByText('章节');
  expect(screen.getByText('课程').closest('[role="treeitem"]')).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByText('章节').closest('[role="treeitem"]')).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByText('__system__')).toBeNull();
  expect(screen.getByText('__archive__')).toBeInTheDocument();
  view.unmount();

  render(<FinderMoveFolderDialog {...props} />);
  await waitFor(() => expect(screen.getByRole('button', { name: '练习' })).toBeVisible());
  expect(screen.queryByText('__system__')).toBeNull();
  expect(screen.queryByText('__archive__')).toBeNull();
});
