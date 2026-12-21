import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ShareDialog } from '../../../mobile/src/shell/incoming-share';

const api = vi.hoisted(() => ({
  finish: vi.fn(), stage: vi.fn(), create: vi.fn(), remove: vi.fn(),
  get: vi.fn(), getContent: vi.fn(), update: vi.fn(),
}));
vi.mock('../../../mobile/src/shell/android-native', () => ({
  finishIncomingShare: api.finish, stageIncomingFile: api.stage,
  listenAndroidShares: vi.fn(), retryIncomingShare: vi.fn(),
}));
vi.mock('@/dstu', () => ({
  dstu: { get: api.get, getContent: api.getContent, update: api.update, delete: api.remove },
}));
vi.mock('@/dstu/adapters/attachmentDstuAdapter', () => ({
  attachmentDstuAdapter: { createFromStagedUpload: api.create },
}));
vi.mock('@/dstu/adapters/notesDstuAdapter', () => ({ notesDstuAdapter: {} }));
vi.mock('@/shared/notes', () => ({ openOrCreateDailyNote: vi.fn() }));
vi.mock('@/shared/content', () => ({ isContentDirty: () => false }));
vi.mock('@/features/learning-hub/hooks/useVfsContextInject', () => ({ useVfsContextInject: () => ({}) }));
vi.mock('@/features/chat/core/session/sessionManager', () => ({ sessionManager: {} }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }),
  initReactI18next: { type: '3rdParty', init: vi.fn() },
}));

const share = {
  id: '56748dc2-deeb-4a2a-b342-b2336acd71b6', receivedAt: 1700000000000,
  files: [{ id: 'first', name: 'lab.txt', mime: 'text/plain' }],
};
const progressKey = 'dstu-incoming-share:' + share.id;
const open = () => render(<ShareDialog share={share} onRetry={vi.fn()} onDone={vi.fn()} />);
const click = (action: string) => fireEvent.click(screen.getByRole('button', { name: 'incomingShare.' + action }));

describe('incoming share recovery', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    api.remove.mockResolvedValue({ ok: true });
    api.finish.mockResolvedValue(undefined);
  });
  afterEach(() => {
    cleanup();
    localStorage.removeItem(progressKey);
  });

  it('discards only new, unattached files belonging to this share', async () => {
    const files = ['new', 'existing', 'legacy', 'attached'].map(id => ({ id, name: id, mime: 'text/plain' }));
    localStorage.setItem(progressKey, JSON.stringify({
      nodes: {
        new: { id: 'file_new', type: 'file', name: 'new', createdForShare: true },
        existing: { id: 'file_existing', createdForShare: false },
        legacy: { id: 'file_legacy' },
        attached: { id: 'file_attached', createdForShare: true },
        unrelated: { id: 'file_unrelated', createdForShare: true },
        daily: { id: 'note_daily' },
      },
      attached: ['file_attached'],
    }));
    api.get.mockResolvedValue({ ok: true, value: { id: 'file_new', type: 'file', name: 'new' } });
    render(<ShareDialog share={{ ...share, files }} onRetry={vi.fn()} onDone={vi.fn()} />);
    click('close');
    await waitFor(() => expect(api.finish).toHaveBeenCalledExactlyOnceWith(share.id));
    expect(api.remove).toHaveBeenCalledExactlyOnceWith('/file_new');
  });

  it('resumes a failed link repair without importing twice or replacing a later edit', async () => {
    const old = { id: 'file_old', name: 'lab.txt', type: 'file' };
    const created = { ...old, id: 'file_new', metadata: { createdForShare: true } };
    const note = { id: 'note_1', name: 'lab', type: 'note', updatedAt: 452 };
    localStorage.setItem(progressKey, JSON.stringify({
      nodes: { first: old, text: note }, inlinedForNoteId: note.id, attached: [],
    }));
    api.get.mockImplementation(async (path: string) => ({
      ok: true, value: path === '/file_old' ? null : path === '/file_new' ? created : note,
    }));
    api.stage.mockResolvedValue({ uploadId: 'up1', size: 15 });
    api.create.mockResolvedValue({ ok: true, value: created });
    const original = 'Class notes\n\n[lab.txt](vfs://file_old)';
    api.getContent.mockResolvedValue({ ok: true, value: original });
    api.update.mockResolvedValueOnce({ ok: false, error: { toUserMessage: () => 'Write failed' } });
    const first = open();
    click('newNoteAndOpen');
    await screen.findByText('Write failed');
    expect(api.finish).not.toHaveBeenCalled();
    first.unmount();

    const edit = '\nMy edit\n\n`[lab.txt](vfs://file_old)`\n\n~~~\n[lab.txt](vfs://file_old)\n~~~';
    api.getContent.mockResolvedValue({ ok: true, value: original + edit });
    api.update.mockResolvedValue({ ok: true, value: note });
    open();
    click('newNoteAndOpen');
    await waitFor(() => expect(api.finish).toHaveBeenCalledExactlyOnceWith(share.id));
    expect(api.update).toHaveBeenLastCalledWith('/note_1', 'Class notes\n\n[lab.txt](vfs://file_new)' + edit,
      'note', { expectedUpdatedAtMs: note.updatedAt });
    expect(api.stage).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(progressKey)).toBeNull();
  });

  it('leaves a saved library file intact when a failed native receipt is dismissed', async () => {
    const saved = { id: 'file_saved', type: 'file', name: 'lab.txt', metadata: { createdForShare: true } };
    api.stage.mockResolvedValue({ uploadId: 'up1', size: 15 });
    api.create.mockResolvedValue({ ok: true, value: saved });
    api.get.mockResolvedValue({ ok: true, value: saved });
    api.finish.mockRejectedValueOnce(new Error('No receipt'));
    const first = open();
    click('library');
    await screen.findByText('No receipt');
    first.unmount();
    open();
    click('close');
    await waitFor(() => expect(api.finish).toHaveBeenCalledTimes(2));
    expect(api.remove).not.toHaveBeenCalled();
    expect(localStorage.getItem(progressKey)).toBeNull();
  });
});
