import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useRecentStore } from '@/shared/recentStore';
import { VfsErrorCode } from '@/shared/result';
import { MobileNoteActions } from '../MobileNoteActions';

const api = vi.hoisted(() => ({ create: vi.fn(), get: vi.fn(), notify: vi.fn() }));
vi.mock('@/dstu', () => ({ createEmpty: api.create, dstu: { get: api.get } }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: api.notify }));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key }),
}));

const note = { id: 'note_a', name: 'Class', type: 'note' as const, path: '/old/note_a' };

describe('mobile note shortcuts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useRecentStore.getState().clearRecent();
  });

  it('creates one note and routes it to the full editor without a chat source', async () => {
    const dispatch = vi.spyOn(window, 'dispatchEvent');
    api.create.mockResolvedValueOnce({ ok: true, value: note });
    render(<MobileNoteActions />);
    expect(screen.queryByText('mobileToolbar.resumeNote')).toBeNull();
    const create = screen.getByText('mobileToolbar.quickNote');
    fireEvent.click(create);
    fireEvent.click(create);
    await screen.findByText('mobileToolbar.resumeNote');
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.create).toHaveBeenCalledWith({ type: 'note' });
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'DSTU_OPEN_NOTE', detail: { noteId: note.id } }));
    dispatch.mockRestore();
  });

  it('resolves a moved note by id, skipping other recent resource types', async () => {
    useRecentStore.getState().addRecent(note);
    useRecentStore.getState().addRecent({ ...note, type: 'folder', id: 'dir_a' });
    api.get.mockResolvedValueOnce({ ok: true, value: { ...note, path: '/new/note_a' } });
    render(<MobileNoteActions />);
    fireEvent.click(screen.getByText('mobileToolbar.resumeNote'));
    await waitFor(() => expect(useRecentStore.getState().items[0]?.path).toBe('/new/note_a'));
    expect(api.get).toHaveBeenCalledWith('/note_a');
    expect(api.create).not.toHaveBeenCalled();
  });

  it('keeps recent notes on transient failure and skips a confirmed missing note', async () => {
    useRecentStore.getState().addRecent(note);
    api.get.mockResolvedValueOnce({ ok: false, error: { code: VfsErrorCode.NETWORK } })
      .mockResolvedValueOnce({ ok: false, error: { code: VfsErrorCode.NOT_FOUND } });
    render(<MobileNoteActions />);
    fireEvent.click(screen.getByText('mobileToolbar.resumeNote'));
    await waitFor(() => expect(api.notify).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByText('mobileToolbar.resumeNote'));
    await waitFor(() => expect(screen.queryByText('mobileToolbar.resumeNote')).toBeNull());
    expect(api.create).not.toHaveBeenCalled();
  });
});
