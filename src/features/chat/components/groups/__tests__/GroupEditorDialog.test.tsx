import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import { STUDY_SPACE_IPC_COMMANDS as ipc } from '@/shared/study-space/types';
import { synthesizeDefaultProfile } from '@/shared/study-space/studySpaceApi';
import { useGroupManagement } from '../../../hooks/useGroupManagement';
import type { SessionGroup } from '../../../types/group';
import { GroupEditorDialog, GroupEditorPanel, groupEditorSubmitRef } from '../GroupEditorDialog';

const { invoke, notify } = vi.hoisted(() => ({ invoke: vi.fn(), notify: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));
vi.mock('@/features/learning-hub', () => ({ LearningHubSidebar: () => null }));
vi.mock('@/dstu', () => ({
  dstu: { list: async () => ({ ok: true, value: [] }), get: async () => ({ ok: false }) },
}));
vi.mock('@/utils/chatApi', () => ({ listAnkiLibraryCards: async () => ({ decks: [] }) }));
vi.mock('react-i18next', async (original) => ({
  ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));

const makeGroup = (id: string): SessionGroup => ({
  id, name: id, rootFolderId: 'fld_' + id, persistStatus: 'active', defaultSkillIds: [],
  pinnedResourceIds: [], sortOrder: 0, createdAt: '2026-12-01', updatedAt: '2026-12-01',
});
const group = makeGroup('Physics');
const plan = {
  ...synthesizeDefaultProfile(group), dailyBudgetMinutes: 105, examDate: '2027-06-04',
  targetRetention: 0.92, defaultDeckId: 'Mechanics', memoryScope: 'space_isolated' as const,
};
const name = () => screen.getByPlaceholderText('page.groupNamePlaceholder');
const goals = () => fireEvent.click(screen.getByRole('radio', { name: 'studySpace.tabs.goals' }));
const budget = () => screen.getByLabelText('studySpace.fields.dailyBudget');
const save = () => fireEvent.click(screen.getByRole('button', { name: 'common:save' }));
const writes = () => invoke.mock.calls.filter(([cmd]) => cmd === ipc.upsertProfile)
  .map(([, payload]) => JSON.parse(JSON.stringify(payload.input)));

function CreateEditor({ close }: { close: () => void }) {
  const { createGroup } = useGroupManagement();
  return <GroupEditorPanel mode="create" onSubmit={createGroup} onClose={close} embeddedInDialog />;
}

describe('GroupEditorPanel plan persistence', () => {
  beforeEach(() => {
    useStudySpaceStore.getState().resetForTests();
    notify.mockReset();
    invoke.mockReset().mockImplementation(async (cmd, args) => {
      if (cmd === ipc.getProfile) return plan;
      if (cmd === ipc.upsertProfile) return { ...plan, ...JSON.parse(JSON.stringify(args.input)) };
      if (cmd === 'chat_v2_create_group') return group;
      return [];
    });
  });

  it('retries only the plan on the committed group, including mobile double submit and edited budget', async () => {
    const close = vi.fn();
    let attempts = 0;
    invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'chat_v2_create_group') return group;
      if (cmd === ipc.upsertProfile) {
        if (++attempts === 1) throw new Error('offline');
        return { ...plan, ...args.input };
      }
      return [];
    });
    render(<CreateEditor close={close} />);
    fireEvent.change(name(), { target: { value: group.name } });
    goals();
    fireEvent.click(screen.getByText('90m'));
    act(() => { groupEditorSubmitRef.current?.(); groupEditorSubmitRef.current?.(); });
    await waitFor(() => expect(writes().length).toBeGreaterThan(0));
    expect(writes()).toHaveLength(1);
    expect(close).not.toHaveBeenCalled();
    expect(await screen.findByRole('alert')).toHaveTextContent('studySpace.planSaveFailed');
    fireEvent.click(screen.getByText('120m'));
    fireEvent.click(screen.getByRole('button', { name: 'common:retry' }));
    await waitFor(() => expect(close).toHaveBeenCalledWith({ force: true }));
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'chat_v2_create_group')).toHaveLength(1);
    expect(writes()).toMatchObject([
      { spaceId: group.id, rootFolderId: group.rootFolderId, dailyBudgetMinutes: 90 },
      { spaceId: group.id, rootFolderId: group.rootFolderId, dailyBudgetMinutes: 120 },
    ]);
    expect(useStudySpaceStore.getState().getStudySpace(group.id)?.dailyBudgetMinutes).toBe(120);
  });

  it('preserves an unread plan when only the group name is changed', async () => {
    const submit = vi.fn(async () => group);
    const close = vi.fn();
    invoke.mockImplementation(async (cmd) => {
      if (cmd === ipc.getProfile) throw new Error('offline');
      if (cmd === ipc.upsertProfile) return plan;
      return [];
    });
    render(<GroupEditorPanel mode="edit" initial={group} onSubmit={submit} onClose={close} embeddedInDialog />);
    await act(async () => {});
    fireEvent.change(name(), { target: { value: 'Quantum' } });
    goals();
    fireEvent.focus(budget());
    fireEvent.blur(budget());
    save();
    await waitFor(() => expect(close).toHaveBeenCalledWith({ force: true }));
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ name: 'Quantum' }));
    expect(writes()).toEqual([]);
  });

  it('sends only intentional changes, including explicit clears, and reads the merged result back', async () => {
    const close = vi.fn();
    const view = render(<GroupEditorPanel mode="edit" initial={group} onSubmit={async () => group}
      onClose={close} embeddedInDialog />);
    goals();
    await waitFor(() => expect(budget()).toHaveValue(105));
    expect(screen.getByRole('radio', { name: '90%' })).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(screen.getByText('studySpace.fields.examDateClear'));
    fireEvent.change(screen.getByLabelText('studySpace.fields.defaultDeck'), { target: { value: '' } });
    fireEvent.change(budget(), { target: { value: '125' } });
    save();
    await waitFor(() => expect(close).toHaveBeenCalled());
    expect(writes()).toEqual([{
      spaceId: group.id, rootFolderId: group.rootFolderId, dailyBudgetMinutes: 125,
      examDate: null, defaultDeckId: null,
    }]);
    const saved = useStudySpaceStore.getState().getStudySpace(group.id);
    expect(saved).toMatchObject({ dailyBudgetMinutes: 125, targetRetention: 0.92, memoryScope: 'space_isolated' });
    view.unmount();
    useStudySpaceStore.getState().resetForTests();
    invoke.mockImplementation(async (cmd) => cmd === ipc.getProfile ? saved : []);
    render(<GroupEditorPanel mode="edit" initial={group} onSubmit={vi.fn()} onClose={close} embeddedInDialog />);
    goals();
    await waitFor(() => expect(budget()).toHaveValue(125));
    expect(screen.getByLabelText('studySpace.fields.examDate')).toHaveValue('');
    expect(screen.getByLabelText('studySpace.fields.defaultDeck')).toHaveValue('');
  });

  it('does not reset edits on a refreshed group object or let a previous submit close another editor', async () => {
    const close = vi.fn();
    let finish!: (saved: SessionGroup) => void;
    const submit = vi.fn(() => new Promise<SessionGroup>((resolve) => { finish = resolve; }));
    const props = { onSubmit: submit, onClose: close, embeddedInDialog: true, mode: 'edit' as const };
    const view = render(<GroupEditorPanel {...props} initial={group} />);
    goals();
    await waitFor(() => expect(budget()).toHaveValue(105));
    fireEvent.click(screen.getByText('90m'));
    view.rerender(<GroupEditorPanel {...props} initial={{ ...group }} />);
    expect(budget()).toHaveValue(90);
    save();
    const next = makeGroup('Chemistry');
    invoke.mockImplementation(async (cmd, args) => {
      if (cmd === ipc.getProfile) return { ...synthesizeDefaultProfile(next), dailyBudgetMinutes: 60 };
      if (cmd === ipc.upsertProfile) return { ...plan, ...args.input };
      return [];
    });
    view.rerender(<GroupEditorPanel {...props} initial={next} />);
    expect(name()).toHaveValue('Chemistry');
    goals();
    await waitFor(() => expect(budget()).toHaveValue(60));
    await act(async () => { finish(group); });
    expect(close).not.toHaveBeenCalled();
    expect(budget()).toHaveValue(60);
    expect(writes()).toEqual([{ spaceId: group.id, rootFolderId: group.rootFolderId, dailyBudgetMinutes: 90 }]);
  });

  it('starts fresh on a fast dialog reopen after cancelling recovery', async () => {
    const props = { mode: 'create' as const, onSubmit: vi.fn(async () => group), onOpenChange: vi.fn() };
    invoke.mockImplementation(async (cmd) => {
      if (cmd === ipc.upsertProfile) throw new Error('offline');
      return [];
    });
    const view = render(<GroupEditorDialog open {...props} />);
    fireEvent.change(await screen.findByPlaceholderText('page.groupNamePlaceholder'), { target: { value: group.name } });
    fireEvent.click(screen.getByRole('button', { name: 'common:create' }));
    await screen.findByRole('alert');
    expect(name()).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'common:cancel' }));
    expect(props.onOpenChange).toHaveBeenCalledWith(false);
    view.rerender(<GroupEditorDialog open={false} {...props} />);
    view.rerender(<GroupEditorDialog open {...props} />);
    await waitFor(() => expect(name()).toHaveValue(''));
    expect(name()).toBeEnabled();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(props.onSubmit).toHaveBeenCalledTimes(1);
  });

  it('retries an edited budget using the latest root and leaves other fields untouched on a failed read', async () => {
    const submit = vi.fn(async () => group);
    const close = vi.fn();
    let attempt = 0;
    invoke.mockImplementation(async (cmd, args) => {
      if (cmd === ipc.getProfile) throw new Error('offline');
      if (cmd === ipc.upsertProfile) {
        if (++attempt === 1) throw new Error('offline');
        return { ...plan, ...JSON.parse(JSON.stringify(args.input)) };
      }
      return [];
    });
    render(<GroupEditorPanel mode="edit" initial={group} onSubmit={submit} onClose={close} embeddedInDialog />);
    goals();
    fireEvent.click(screen.getByText('90m'));
    save();
    await screen.findByRole('alert');
    act(() => {
      useStudySpaceStore.getState().upsertGroupInState({ ...group, rootFolderId: 'fld_moved' });
    });
    fireEvent.click(screen.getByRole('button', { name: 'common:retry' }));
    await waitFor(() => expect(close).toHaveBeenCalled());
    expect(submit).toHaveBeenCalledTimes(1);
    expect(writes()).toEqual([
      { spaceId: group.id, rootFolderId: group.rootFolderId, dailyBudgetMinutes: 90 },
      { spaceId: group.id, rootFolderId: 'fld_moved', dailyBudgetMinutes: 90 },
    ]);
    expect(useStudySpaceStore.getState().getStudySpace(group.id)).toMatchObject({
      dailyBudgetMinutes: 90, examDate: plan.examDate, defaultDeckId: plan.defaultDeckId,
    });
  });
});
