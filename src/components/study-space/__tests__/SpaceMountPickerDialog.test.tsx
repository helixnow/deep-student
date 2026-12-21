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
    expect(list).toHaveBeenLastCalledWith('/fld_1');
    view.rerender(<SpaceMountPickerDialog {...props} targetSpace={store().getStudySpace('Biology')} />);
    await screen.findByText('Folder');
    expect(list).toHaveBeenLastCalledWith('/');
    expect(screen.queryByText('common:back')).toBeNull();
  });
});
