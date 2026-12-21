import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dstu } from '@/dstu';
import { SpaceMountPickerDialog } from '../components/SpaceMountPickerDialog';
import { useStudySpaceStore } from '../store/studySpaceStore';
import { STUDY_SPACE_IPC_COMMANDS } from '../types';

const { invoke, notify } = vi.hoisted(() => ({ invoke: vi.fn(), notify: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/dstu', () => ({ dstu: { list: vi.fn(async () => ({ ok: true, value: [] })) } }));

describe('Space mount picker submission', () => {
  beforeEach(() => {
    invoke.mockReset();
    notify.mockReset();
    useStudySpaceStore.getState().resetForTests();
    useStudySpaceStore.getState().upsertGroupInState({
      id: 'grp_target', name: 'Target', rootFolderId: 'fld_target', defaultSkillIds: [],
      pinnedResourceIds: [], sortOrder: 0, persistStatus: 'active', createdAt: '2026-11-11', updatedAt: '2026-11-11',
    });
  });

  it('keeps the current note and retries loading spaces after a failed group lookup', async () => {
    useStudySpaceStore.getState().resetForTests();
    invoke.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([{
      id: 'group', name: 'Biology', rootFolderId: 'folder', persistStatus: 'active',
    }]).mockResolvedValue([]);
    render(<SpaceMountPickerDialog open onOpenChange={vi.fn()}
      item={{ itemId: 'note', itemType: 'note', title: 'Osmosis' }} />);
    const retry = await screen.findByText('common:retry');
    expect(screen.queryByText('learningHub:spaceMount.noSpacesAvailable')).toBeNull();
    fireEvent.click(retry);
    await screen.findByText('Biology');
    expect(screen.getByText('Osmosis')).toBeInTheDocument();
  });

  it('keeps a mounted note disabled through a failed refresh and unlocks it after an empty retry', async () => {
    const store = useStudySpaceStore.getState();
    const group = store.groupsById.grp_target;
    const item = { itemId: 'note_reading', itemType: 'note', title: 'Required reading' };
    invoke.mockResolvedValueOnce([]).mockResolvedValueOnce([{
      ...item, spaceId: group.id, targetFolderId: group.rootFolderId,
      id: 'mnt_reading', createdAt: '2026-11-11',
    }]);
    await store.hydrateFromGroups([group]);
    render(<SpaceMountPickerDialog open onOpenChange={vi.fn()} item={item} />);
    const confirm = await screen.findByRole('button', { name: 'chatV2:studySpace.mounts.add' });
    expect(confirm).toBeDisabled();

    invoke.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('offline'));
    await act(async () => { await store.refreshStudySpace(group.id); });
    expect(screen.getByText('learningHub:spaceMount.alreadyMounted')).toBeInTheDocument();
    expect(confirm).toBeDisabled();

    invoke.mockResolvedValueOnce(null).mockResolvedValueOnce([]);
    await act(async () => { await store.refreshStudySpace(group.id); });
    expect(screen.queryByText('learningHub:spaceMount.alreadyMounted')).toBeNull();
    expect(confirm).toBeEnabled();
  });

  it('shows retry instead of an empty folder when reading a directory fails', async () => {
    vi.mocked(dstu.list).mockRejectedValueOnce(new Error('offline'));
    render(<SpaceMountPickerDialog open onOpenChange={vi.fn()} targetSpace={{
      spaceId: 'grp_target', name: 'Target', rootFolderId: 'fld_target', mountedResourceIds: [],
    }} />);
    const retry = await screen.findByText('common:retry');
    expect(screen.queryByText('chatV2:studySpace.mounts.empty')).toBeNull();
    fireEvent.click(retry);
    await screen.findByText('chatV2:studySpace.mounts.empty');
    expect(dstu.list).toHaveBeenLastCalledWith('/');
  });

  it('formats a structured ancestor/cycle error without closing or reporting success', async () => {
    invoke.mockRejectedValue({ code: 'VALIDATION_ERROR', message: 'Cannot mount an ancestor inside its descendant' });
    const onOpenChange = vi.fn();
    render(<SpaceMountPickerDialog open onOpenChange={onOpenChange} item={{ itemId: 'fld_ancestor', itemType: 'folder', title: 'Ancestor' }} />);
    fireEvent.click(await screen.findByRole('button', { name: 'chatV2:studySpace.mounts.add' }));
    await waitFor(() => expect(notify).toHaveBeenCalledWith('error', 'Cannot mount an ancestor inside its descendant'));
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(useStudySpaceStore.getState().mountsBySpaceId.grp_target).toEqual([]);
  });

  it('submits only one mount for rapid repeated confirmation', async () => {
    let resolve!: (value: unknown) => void;
    invoke.mockImplementation(() => new Promise((done) => { resolve = done; }));
    const onOpenChange = vi.fn();
    render(<SpaceMountPickerDialog open onOpenChange={onOpenChange} item={{ itemId: 'note_once', itemType: 'note', title: 'Once' }} />);
    const confirm = await screen.findByRole('button', { name: 'chatV2:studySpace.mounts.add' });
    act(() => { confirm.click(); confirm.click(); });
    expect(invoke).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledWith(STUDY_SPACE_IPC_COMMANDS.addMount, { input: { spaceId: 'grp_target', targetFolderId: 'fld_target', itemType: 'note', itemId: 'note_once' } });
    await act(async () => resolve({ id: 'mnt_once', spaceId: 'grp_target', targetFolderId: 'fld_target', itemType: 'note', itemId: 'note_once', createdAt: '2026-11-11' }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('never leaks raw internal folder or entity IDs (fld_*, grp_*, note_*) in the picker UI (DEFECT-7)', async () => {
    useStudySpaceStore.getState().upsertGroupInState({
      id: 'grp_meta',
      name: '线性代数',
      description: '矩阵与特征值冲刺',
      rootFolderId: 'fld_linear_algebra_999',
      defaultSkillIds: [],
      pinnedResourceIds: [],
      sortOrder: 1,
      persistStatus: 'active',
      createdAt: '2026-11-11',
      updatedAt: '2026-11-11',
    });
    useStudySpaceStore.getState().upsertGroupInState({
      id: 'grp_blank',
      name: '   ',
      rootFolderId: 'fld_blank_888',
      defaultSkillIds: [],
      pinnedResourceIds: [],
      sortOrder: 2,
      persistStatus: 'active',
      createdAt: '2026-11-11',
      updatedAt: '2026-11-11',
    });

    render(
      <SpaceMountPickerDialog
        open
        onOpenChange={vi.fn()}
        item={{ itemId: 'note_secret_id', itemType: 'note', title: '   ' }}
      />,
    );

    await screen.findByText('线性代数');
    expect(screen.getByText('矩阵与特征值冲刺')).toBeInTheDocument();
    expect(screen.getByText('learningHub:spaceMount.untitledSpace')).toBeInTheDocument();
    expect(screen.getByText('learningHub:spaceMount.untitledItem')).toBeInTheDocument();
    expect(screen.queryByText(/fld_/)).toBeNull();
    expect(screen.queryByText(/grp_/)).toBeNull();
    expect(screen.queryByText(/note_secret_id/)).toBeNull();
  });
});
