import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { STUDY_SPACE_IPC_COMMANDS as ipc } from '@/shared/study-space/types';
import { synthesizeDefaultProfile } from '@/shared/study-space/studySpaceApi';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import { SpaceMountPickerDialog } from '../SpaceMountPickerDialog';

const { invoke, notify, list } = vi.hoisted(() => ({
  invoke: vi.fn(), notify: vi.fn(), list: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));
vi.mock('@/dstu', () => ({ dstu: { list } }));
vi.mock('react-i18next', async (original) => ({
  ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));

const store = useStudySpaceStore.getState;
const groups = ['Algebra', 'Biology'].map((name, sortOrder) => ({
  id: name, name, rootFolderId: 'fld_' + name, persistStatus: 'active' as const,
  defaultSkillIds: [], pinnedResourceIds: [], sortOrder, createdAt: '2026-12-01', updatedAt: '2026-12-01',
}));
const item = { itemId: 'note_one', itemType: 'note', title: 'Notes' };
const confirm = () => screen.getByRole('button', { name: 'chatV2:studySpace.mounts.add' });
const biology = () => screen.getByRole('button', { name: /^Biology/ });

describe('SpaceMountPickerDialog selection and re-entry', () => {
  beforeEach(() => {
    store().resetForTests();
    notify.mockReset();
    list.mockReset();
    invoke.mockReset().mockImplementation(async (cmd, args) =>
      cmd === ipc.addMount ? { id: 'mount', ...args.input } : [],
    );
  });

  it('keeps a keyboard selection through late metadata, a failed write and a retry', async () => {
    let finish!: (data: unknown) => void;
    invoke.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const reading = store().hydrateFromGroups(groups);
    const close = vi.fn();
    render(<SpaceMountPickerDialog open item={item} onOpenChange={close} />);
    const option = await screen.findByRole('button', { name: 'Biology' });
    option.focus();
    await userEvent.setup().keyboard('{Enter}');
    expect(confirm()).toBeDisabled();
    await act(async () => {
      finish(groups.map((group) => ({ ...synthesizeDefaultProfile(group), examDate: '2027-01-01' })));
      await reading;
    });
    expect(biology()).toHaveFocus();
    expect(biology()).toHaveAttribute('aria-pressed', 'true');
    invoke.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(confirm());
    await waitFor(() => expect(notify).toHaveBeenCalledWith('error', 'offline'));
    expect(close).not.toHaveBeenCalled();
    fireEvent.click(confirm());
    await waitFor(() => expect(close).toHaveBeenCalledWith(false));
    const writes = invoke.mock.calls.filter(([cmd]) => cmd === ipc.addMount);
    expect(writes).toHaveLength(2);
    for (const [, { input }] of writes) {
      expect(input).toMatchObject({ spaceId: 'Biology', targetFolderId: 'fld_Biology', itemId: item.itemId });
    }
  });

  it('requires a new choice if the selected destination disappears, and resets on reopen', async () => {
    await store().hydrateFromGroups(groups);
    const props = { item, onOpenChange: vi.fn() };
    const view = render(<SpaceMountPickerDialog open {...props} />);
    fireEvent.click(await screen.findByText('Biology'));
    await act(async () => { await store().hydrateFromGroups([groups[0]]); });
    expect(confirm()).toBeDisabled();
    fireEvent.click(screen.getByText('Algebra'));
    expect(confirm()).toBeEnabled();
    await act(async () => { await store().hydrateFromGroups(groups); });
    fireEvent.click(biology());
    fireEvent.click(screen.getByText('common:cancel'));
    expect(props.onOpenChange).toHaveBeenCalledWith(false);
    view.rerender(<SpaceMountPickerDialog open={false} {...props} />);
    view.rerender(<SpaceMountPickerDialog open {...props} />);
    await waitFor(() => expect(biology()).toHaveAttribute('aria-pressed', 'false'));
    expect(invoke.mock.calls.some(([cmd]) => cmd === ipc.addMount)).toBe(false);
  });

  it('ignores an earlier mount completion after switching items', async () => {
    await store().hydrateFromGroups(groups);
    const props = { open: true, onOpenChange: vi.fn(), onMounted: vi.fn() };
    const view = render(<SpaceMountPickerDialog {...props} item={item} />);
    let finish!: (data: unknown) => void;
    invoke.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    fireEvent.click(await screen.findByText('Biology'));
    fireEvent.click(confirm());
    const input = invoke.mock.calls.at(-1)?.[1].input;
    view.rerender(<SpaceMountPickerDialog {...props} item={{ ...item, itemId: 'note_two' }} />);
    await act(async () => { finish({ ...input, id: 'mount' }); });
    expect(props.onOpenChange).not.toHaveBeenCalled();
    expect(props.onMounted).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(store().getStudySpace('Biology')?.mountedResourceIds).toEqual(['note_one']);
    expect(confirm()).toBeEnabled();
    expect(biology()).toHaveAttribute('aria-pressed', 'false');
  });

  it('shows the human folder trail and mounts the chosen revision by ID from the keyboard', async () => {
    await store().hydrateFromGroups(groups);
    const folder = { id: 'fld_class', type: 'folder', name: '高等数学乙班' };
    const chapter = { id: 'fld_chapter', type: 'folder', name: '积分复习' };
    const files = ['01', '02'].map((version) => ({
      id: 'file_' + version, type: 'textbook', name: `大学数学期末总复习不定积分专题讲义_v${version}.pdf`,
    }));
    const rootCopy = { ...files[1], id: 'file_root_copy' };
    list.mockImplementation(async (_path, options) => ({
      ok: true,
      value: options?.folderId === folder.id ? [chapter]
        : options?.folderId === chapter.id ? files : [folder, rootCopy],
    }));
    const user = userEvent.setup();
    const close = vi.fn();
    render(<SpaceMountPickerDialog open targetSpace={store().getStudySpace('Biology')} onOpenChange={close} />);
    await user.click(await screen.findByRole('button', { name: folder.name }));
    await user.click(await screen.findByRole('button', { name: chapter.name }));
    const second = await screen.findByRole('button', { name: files[1].name });
    expect(screen.getByRole('status')).toHaveTextContent('高等数学乙班 / 积分复习');
    expect(screen.getByRole('button', { name: 'common:back' })).toHaveFocus();
    expect(screen.getByRole('button', { name: files[0].name })).toHaveTextContent('_v01.pdf');
    expect(list).toHaveBeenLastCalledWith('/fld_chapter', { folderId: chapter.id });
    expect(invoke.mock.calls.some(([cmd]) => cmd === ipc.addMount)).toBe(false);
    invoke.mockResolvedValueOnce({ id: 'file_02', status: 'active' });
    second.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(close).toHaveBeenCalledWith(false));
    expect(invoke).toHaveBeenCalledWith('vfs_get_file', { fileId: 'file_02' });
    expect(invoke.mock.calls.filter(([cmd]) => cmd === ipc.addMount)).toEqual([
      [ipc.addMount, { input: { spaceId: 'Biology', targetFolderId: 'fld_Biology', itemType: 'file', itemId: 'file_02' } }],
    ]);
  });

  it.each([
    [null, 'learningHub:error.resourceNotFound'],
    [{ status: 'deleted' }, 'learningHub:error.resourceNotFound'],
    [new Error('offline'), 'learningHub:error.loadFailedRetry'],
  ] as const)('keeps the selection for a retry when checking a file returns %o', async (source, message) => {
    await store().hydrateFromGroups(groups);
    const close = vi.fn();
    const pdf = { itemId: 'file_lab', itemType: 'textbook', title: '实验讲义.pdf' };
    render(<SpaceMountPickerDialog open item={pdf} onOpenChange={close} />);
    fireEvent.click(biology());
    invoke.mockImplementationOnce(async () => {
      if (source instanceof Error) throw source;
      return source;
    });
    fireEvent.click(confirm());
    await waitFor(() => expect(notify).toHaveBeenCalledWith('error', message));
    expect(invoke).toHaveBeenCalledWith('vfs_get_file', { fileId: pdf.itemId });
    expect(invoke.mock.calls.some(([cmd]) => cmd === ipc.addMount)).toBe(false);
    expect(close).not.toHaveBeenCalled();
    expect(biology()).toHaveAttribute('aria-pressed', 'true');

    invoke.mockResolvedValueOnce({ id: pdf.itemId, status: 'active' });
    fireEvent.click(confirm());
    await waitFor(() => expect(close).toHaveBeenCalledWith(false));
    expect(invoke).toHaveBeenCalledWith(ipc.addMount, {
      input: { spaceId: 'Biology', targetFolderId: 'fld_Biology', itemType: 'file', itemId: pdf.itemId },
    });
  });

  it('does not write to the previous space root after a delayed file check', async () => {
    await store().hydrateFromGroups(groups);
    const pdf = { itemId: 'file_lab', itemType: 'textbook', title: '实验讲义.pdf' };
    const close = vi.fn();
    render(<SpaceMountPickerDialog open item={pdf} onOpenChange={close} />);
    fireEvent.click(biology());
    let finish!: (value: unknown) => void;
    invoke.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    fireEvent.click(confirm());
    expect(invoke).toHaveBeenLastCalledWith('vfs_get_file', { fileId: pdf.itemId });
    act(() => store().upsertGroupInState({ ...groups[1], rootFolderId: 'fld_new' }));
    await act(async () => finish({ id: pdf.itemId, status: 'active' }));
    expect(invoke.mock.calls.some(([cmd]) => cmd === ipc.addMount)).toBe(false);
    expect(notify).toHaveBeenCalledWith('error', 'learningHub:spaceMount.chooseAnotherSpace');
    expect(close).not.toHaveBeenCalled();
  });

  it('retries the current directory but resets to root when switching target spaces', async () => {
    await store().hydrateFromGroups(groups);
    const folder = { id: 'fld_1', type: 'folder', name: 'Folder' };
    const child = { id: 'note_child', type: 'note', name: 'Child' };
    list.mockResolvedValue({ ok: true, value: [folder] })
      .mockResolvedValueOnce({ ok: true, value: [folder] })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ok: true, value: [child] });
    const props = { open: true, onOpenChange: vi.fn() };
    const view = render(<SpaceMountPickerDialog {...props} targetSpace={store().getStudySpace('Algebra')} />);
    fireEvent.click(await screen.findByText('Folder'));
    fireEvent.click(await screen.findByText('common:retry'));
    await screen.findByText('Child');
    expect(list).toHaveBeenLastCalledWith('/fld_1', { folderId: 'fld_1' });
    view.rerender(<SpaceMountPickerDialog {...props} targetSpace={store().getStudySpace('Biology')} />);
    await screen.findByText('Folder');
    expect(list).toHaveBeenCalledTimes(4);
    expect(list).toHaveBeenLastCalledWith('/');
    expect(screen.queryByText('common:back')).toBeNull();
  });
});
