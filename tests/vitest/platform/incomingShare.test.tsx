import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IncomingShare } from '../../../mobile/src/shell/android-native';
import { createRoot, type Root } from 'react-dom/client';
import { mountIncomingShares, ShareDialog } from '../../../mobile/src/shell/incoming-share';

const api = vi.hoisted(() => ({
  finish: vi.fn(), stage: vi.fn(), create: vi.fn(), remove: vi.fn(),
  listen: vi.fn(), retry: vi.fn(),
  get: vi.fn(), getContent: vi.fn(), update: vi.fn(),
}));
vi.mock('../../../mobile/src/shell/android-native', () => ({
  finishIncomingShare: api.finish, stageIncomingFile: api.stage,
  listenAndroidShares: api.listen, retryIncomingShare: api.retry,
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

vi.mock('react-dom/client', async load => {
  const client = await load<typeof import('react-dom/client')>();
  return { ...client, createRoot: vi.fn(client.createRoot) };
});
vi.mock('../../../mobile/src/shell/opfs', () => ({ opfsExists: async () => false }));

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

describe('incoming share delivery', () => {
  type Receiver = (item: IncomingShare) => void;
  const pending = { id: share.id, receivedAt: share.receivedAt, error: 'unreadable', canRetry: true };
  const older = { id: 'older', receivedAt: share.receivedAt - 1, text: 'Restored item' };
  const remove = vi.fn(async () => {});
  let receive: Receiver;
  let unmount: (() => void) | undefined;
  function renderQueue() {
    act(() => { mountIncomingShares(); });
    const create = vi.mocked(createRoot);
    const root = create.mock.results.at(-1)!.value as Root;
    const container = create.mock.calls.at(-1)![0];
    unmount = () => {
      act(() => { root.unmount(); });
      if (container instanceof Element) container.remove();
      unmount = undefined;
    };
    return { unmount };
  }

  beforeEach(() => {
    vi.resetAllMocks();
    api.listen.mockImplementation(async (send: Receiver) => {
      receive = send;
      return { remove };
    });
    api.finish.mockResolvedValue(undefined);
  });

  afterEach(() => {
    unmount?.();
    localStorage.removeItem(progressKey);
  });

  it('offers a new subscription after startup fails and releases a late subscription on unmount', async () => {
    let resolve!: (handle: { remove: typeof remove }) => void;
    api.listen.mockRejectedValueOnce(new Error('Cannot recover shares'))
      .mockImplementationOnce((send: Receiver) => {
        receive = send;
        return new Promise(done => { resolve = done; });
      });
    const view = renderQueue();
    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot recover shares');
    fireEvent.click(screen.getByRole('button', { name: 'actions.retry' }));
    expect(api.listen).toHaveBeenCalledTimes(2);
    view.unmount();
    await act(async () => {
      receive(older);
      resolve({ remove });
    });
    expect(remove).toHaveBeenCalledTimes(1);
    expect(api.finish).not.toHaveBeenCalled();
  });

  it('keeps early events on failure, reconnects on resume and ignores callbacks from the old listener', async () => {
    let stale!: Receiver;
    api.listen.mockImplementationOnce(async (send: Receiver) => {
      stale = send;
      send(share);
      throw new Error('Recovery interrupted');
    });
    const view = renderQueue();
    await screen.findByTitle('lab.txt');
    click('close');
    expect(await screen.findByRole('alert')).toHaveTextContent('Recovery interrupted');
    click('close');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(api.listen).toHaveBeenCalledTimes(1);

    const hidden = vi.spyOn(document, 'hidden', 'get');
    try {
      hidden.mockReturnValue(true);
      fireEvent(document, new Event('visibilitychange'));
      expect(api.listen).toHaveBeenCalledTimes(1);
      hidden.mockReturnValue(false);
      await act(async () => { fireEvent(document, new Event('visibilitychange')); });
      expect(api.listen).toHaveBeenCalledTimes(2);
    } finally {
      hidden.mockRestore();
    }
    await act(async () => { stale(share); receive(older); });
    expect(screen.queryByTitle('lab.txt')).not.toBeInTheDocument();
    await screen.findByText(older.text);
    expect(api.finish).toHaveBeenCalledExactlyOnceWith(share.id);
    view.unmount();
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('keeps the active import mounted while earlier shares arrive and advances once', async () => {
    let release!: () => void;
    api.stage.mockImplementationOnce(() => new Promise(done => {
      release = () => done({ uploadId: 'upload', size: 15 });
    }));
    api.create.mockResolvedValue({ ok: true, value: { id: 'file_saved', name: 'lab.txt', type: 'file' } });
    renderQueue();
    await act(async () => { receive(share); });
    click('library');
    expect(api.stage).toHaveBeenCalledTimes(1);
    await act(async () => { receive(older); receive(share); });
    expect(screen.getByRole('button', { name: 'incomingShare.library' })).toBeDisabled();
    expect(screen.queryByText(older.text)).not.toBeInTheDocument();
    await act(async () => { release(); });
    expect(await screen.findByText(older.text)).toBeInTheDocument();
    expect(api.finish).toHaveBeenCalledExactlyOnceWith(share.id);
    click('close');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(api.finish.mock.calls).toEqual([[share.id], [older.id]]);
    expect(api.create).toHaveBeenCalledTimes(1);
  });

  it('merges restored and live duplicates, preferring readable files to a stale retry notice', async () => {
    api.listen.mockImplementationOnce(async (send: Receiver) => {
      send(pending);
      send(older);
      send(share);
      send(pending);
      return { remove };
    });
    renderQueue();
    await screen.findByText(older.text);
    click('close');
    expect(await screen.findByTitle('lab.txt')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    click('close');
    await waitFor(() => expect(api.finish.mock.calls).toEqual([[older.id], [share.id]]));
    expect(screen.queryByText('incomingShare.unreadable')).not.toBeInTheDocument();
  });

  it('does not drop a damaged share from the queue when its dismissal is not acknowledged', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      api.finish.mockRejectedValueOnce(new Error('No receipt'));
      renderQueue();
      const malformed = { ...share, files: { length: 1 } as unknown as never[] };
      await act(async () => { receive(malformed); });
      await screen.findByRole('alert');
      click('close');
      expect(await screen.findByText('No receipt')).toHaveAttribute('role', 'alert');
      click('close');
      await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
      expect(api.finish.mock.calls).toEqual([[share.id], [share.id]]);
    } finally {
      log.mockRestore();
    }
  });

  it('handles a live import before startup settles and ignores its later replay', async () => {
    let ready!: () => void;
    let release!: () => void;
    api.listen.mockImplementationOnce((send: Receiver) => new Promise(done => {
      receive = send;
      ready = () => done({ remove });
    }));
    api.stage.mockImplementationOnce(() => new Promise(done => {
      release = () => done({ uploadId: 'u', size: 15 });
    }));
    api.create.mockResolvedValue({ ok: true, value: { id: 'saved', name: 'lab.txt', type: 'file' } });
    renderQueue();
    await act(async () => { receive(share); });
    click('library');
    await act(async () => { receive(older); });
    expect(screen.getByRole('button', { name: 'incomingShare.library' })).toBeDisabled();
    await act(async () => { release(); });
    expect(await screen.findByText(older.text)).toBeInTheDocument();
    await act(async () => { receive(share); ready(); });
    click('close');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.finish.mock.calls).toEqual([[share.id], [older.id]]);
  });

  it('sets a saved import aside without deleting it and retries the receipt on return', async () => {
    const saved = { id: 'saved', name: 'lab.txt', type: 'file', metadata: { createdForShare: true } };
    api.stage.mockResolvedValue({ uploadId: 'u', size: 15 });
    api.create.mockResolvedValue({ ok: true, value: saved });
    api.get.mockResolvedValue({ ok: true, value: saved });
    api.finish.mockRejectedValueOnce(new Error('Try again'));
    renderQueue();
    await act(async () => { receive(share); });
    click('library');
    await screen.findByText('Try again');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'actions.later' }));
      fireEvent.keyDown(document, { key: 'Escape' });
    });
    await act(async () => { receive(share); receive(older); });
    expect(screen.queryByTitle('lab.txt')).not.toBeInTheDocument();
    expect(api.finish).toHaveBeenCalledExactlyOnceWith(share.id);
    expect(JSON.parse(localStorage.getItem(progressKey)!).attached).toEqual(['saved']);
    click('close');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    fireEvent(document, new Event('visibilitychange'));
    await screen.findByTitle('lab.txt');
    click('library');
    await waitFor(() => expect(api.finish.mock.calls).toEqual([[share.id], [older.id], [share.id]]));
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.remove).not.toHaveBeenCalled();
    expect(localStorage.getItem(progressKey)).toBeNull();
  });

  it('uses one receipt for a simultaneous close and Escape and can defer a damaged share', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      api.finish.mockRejectedValue(new Error('No receipt'));
      await act(async () => { renderQueue(); });
      const malformed = { ...share, files: { length: 1 } as unknown as never[] };
      await act(async () => { receive(malformed); receive(older); });
      await act(async () => {
        click('close');
        fireEvent.keyDown(document, { key: 'Escape' });
      });
      expect(api.finish).toHaveBeenCalledExactlyOnceWith(share.id);
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'actions.later' }));
        fireEvent.keyDown(document, { key: 'Escape' });
      });
      expect(await screen.findByText(older.text)).toBeInTheDocument();
      expect(api.finish).toHaveBeenCalledTimes(1);
    } finally {
      log.mockRestore();
    }
  });

  it('keeps the clicked share when an older event arrives before the screen updates', async () => {
    let ready!: () => void;
    let release!: () => void;
    api.listen.mockImplementationOnce((send: Receiver) => new Promise(done => {
      receive = send;
      ready = () => done({ remove });
    }));
    api.stage.mockImplementationOnce(() => new Promise(done => {
      release = () => done({ uploadId: 'u', size: 15 });
    }));
    api.create.mockResolvedValue({ ok: true, value: { id: 'saved', name: 'lab.txt', type: 'file' } });
    renderQueue();
    await act(async () => { receive(share); });
    await act(async () => { receive(older); click('library'); });
    expect(api.stage).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'incomingShare.library' })).toBeDisabled();
    expect(screen.getByTitle('lab.txt')).toBeInTheDocument();
    await act(async () => { release(); ready(); });
    expect(await screen.findByText(older.text)).toBeInTheDocument();
  });

  it('still retries a short read when no readable duplicate exists', async () => {
    api.retry.mockResolvedValue(share);
    renderQueue();
    await act(async () => { receive(pending); receive(pending); });
    fireEvent.click(await screen.findByRole('button', { name: 'actions.retry' }));
    expect(api.retry).toHaveBeenCalledExactlyOnceWith(share.id);
    expect(await screen.findByTitle('lab.txt')).toBeInTheDocument();
    expect(api.finish).not.toHaveBeenCalled();
  });
});
