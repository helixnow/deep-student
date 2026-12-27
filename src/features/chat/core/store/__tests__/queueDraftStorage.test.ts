import { describe, expect, it, vi } from 'vitest';
import { createChatStore } from '../createChatStore';
import { readUnsentDrafts } from '../queueDraftStorage';

const ref = { resourceId: 'res_0123456789', typeId: 'file', displayName: 'A.txt', hash: 'a'.repeat(64) };
const file = {
  id: 'att_a', resourceId: ref.resourceId, name: 'A.txt', mimeType: 'text/plain',
  type: 'document' as const, size: 21, previewUrl: 'blob:old', status: 'ready' as const,
};

describe('unsent drafts', () => {
  it.each(['untouched', 'placeholder', 'loaded placeholder', 'typed', 'recalled'])('preserves a cold draft decision on reload (%s)', mode => {
    const id = 'cold-draft-' + mode;
    const store = createChatStore(id);
    const state = store.getState();
    try {
      const cleared = mode === 'typed' || mode === 'recalled';
      if (mode === 'loaded placeholder') store.setState({ isDataLoaded: true });
      if (mode === 'typed') state.setInputValue('new draft');
      if (mode === 'recalled') {
        state.enqueueMessage('return me', [], []);
        state.recallToDraft(store.getState().queuedMessages[0].id);
        expect(store.getState().inputValue).toBe('return me');
      }
      if (mode !== 'untouched') state.setInputValue('');
      if (cleared) state.setInputValue('');
      expect(store.getState().inputValueDirty).toBe(cleared);
      state.restoreFromBackend({
        session: { id, mode: 'chat', persistStatus: 'active', createdAt: '2026-01-01', updatedAt: '2026-01-01' },
        messages: [], blocks: [],
        state: { inputValue: 'previous draft', updatedAt: '2026-01-01' },
      } as Parameters<typeof state.restoreFromBackend>[0]);
      expect(store.getState()).toMatchObject({
        inputValue: cleared ? '' : 'previous draft', inputValueDirty: cleared,
      });
    } finally {
      store.getState().disposeRuntimeTimers?.();
    }
  });


  it('excludes a failed attachment from a direct submission and restores its retry ref on preflight failure', async () => {
    const id = 'direct-excluded-file';
    const store = createChatStore(id);
    const failedRef = { ...ref, resourceId: 'res_abcdefghij', hash: 'b'.repeat(64) };
    const failed = { ...file, id: 'failed', resourceId: failedRef.resourceId, status: 'error' as const };
    store.setState({ attachments: [failed, file], pendingContextRefs: [failedRef, ref] });
    const sent = vi.fn(async () => { throw new Error('preflight failed'); });
    store.getState().setSendCallback(sent);
    const sending = store.getState().sendMessage('one file', [file]);
    const prepared = readUnsentDrafts(id);
    const remaining = store.getState().pendingContextRefs;
    await expect(sending).rejects.toThrow('preflight failed');
    expect(sent).toHaveBeenCalledWith('one file', [file], expect.any(String), expect.any(String), [ref]);
    expect(prepared[0].contextRefs).toEqual([ref]);
    expect(remaining).toEqual([failedRef]);
    expect(store.getState().pendingContextRefs).toEqual([failedRef, ref]);
    expect(store.getState().attachments).toEqual([failed, file]);
  });

  it('keeps a failed file out of queue delivery and its recovery copy without taking away retry', async () => {
    const id = 'queue-excluded-attachment';
    const store = createChatStore(id);
    const failedRef = { ...ref, resourceId: 'res_abcdefghij', hash: 'b'.repeat(64) };
    const failed = { ...file, id: 'failed', resourceId: failedRef.resourceId, status: 'error' as const };
    const note = { ...ref, resourceId: 'res_012345abcd', typeId: 'note' };
    store.setState({ attachments: [failed, file], pendingContextRefs: [failedRef, ref, note] });
    store.getState().enqueueMessage('ready files only', [file], [failedRef, ref, note]);
    expect(readUnsentDrafts(id)[0].contextRefs).toEqual([ref, note]);
    expect(store.getState().attachments).toEqual([failed]);
    expect(store.getState().pendingContextRefs).toEqual([failedRef]);
    const sendMessage = vi.fn();
    store.setState({ sendMessage });
    await store.getState().maybeDequeue();
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith('ready files only', [file], [ref, note]);
    store.getState().disposeRuntimeTimers?.();
  });

  it('keeps both the edited draft and the next queued files isolated on failed retry', async () => {
    const id = 'queue-retry-edit';
    const store = createChatStore(id);
    const next = { ...file, id: 'att_b', resourceId: 'res_0987654321', previewUrl: 'blob:second' };
    const nextRef = { ...ref, resourceId: next.resourceId, hash: 'b'.repeat(64) };
    const sendMessage = vi.fn().mockRejectedValueOnce(new Error('offline'));
    store.setState({ sendMessage });
    store.getState().enqueueMessage('first', [file], [ref]);
    store.getState().enqueueMessage('second', [next], [nextRef]);
    await store.getState().maybeDequeue();
    const firstId = store.getState().queuedMessages[0].id;
    store.getState().recallToDraft(firstId);
    store.getState().setInputValue('edited');
    expect(store.getState()).toMatchObject({ inputValue: 'edited', attachments: [file], pendingContextRefs: [ref] });
    expect(readUnsentDrafts(id)).toMatchObject([{ content: 'second', contextRefs: [nextRef] }]);
    store.getState().enqueueMessage('edited', store.getState().attachments, store.getState().pendingContextRefs);
    const reloaded = createChatStore(id);
    expect(reloaded.getState().queuedMessages).toEqual([]);
    expect(reloaded.getState().unsentDrafts.map(item => [item.content, item.contextRefs[0]?.resourceId]))
      .toEqual([['second', nextRef.resourceId], ['edited', ref.resourceId]]);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    store.getState().disposeRuntimeTimers?.();
    reloaded.getState().disposeRuntimeTimers?.();
  });

  it('owns a direct send until local commit and never restores it after a transport error', async () => {
    const id = 'direct-draft-prepare';
    const store = createChatStore(id);
    const sticky = { ...ref, resourceId: 'res_sticky', isSticky: true };
    store.setState({ attachments: [file], pendingContextRefs: [sticky, ref] });
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    store.getState().setSendCallback(async (content, files, userId, assistantId, refs) => {
      await pending;
      expect(refs).toEqual([sticky, ref]);
      await store.getState().sendMessageWithIds(content, files, userId, assistantId, refs);
      expect(readUnsentDrafts(id)).toEqual([]);
      throw new Error('offline after commit');
    });
    const sending = store.getState().sendMessage('first', [file]);
    expect(createChatStore(id).getState()).toMatchObject({
      queuedMessages: [], unsentDrafts: [{ content: 'first', contextRefs: [ref], attachments: [{ name: 'A.txt' }] }],
    });
    expect(store.getState()).toMatchObject({ attachments: [], pendingContextRefs: [sticky] });
    const next = { ...ref, resourceId: 'res_another' };
    store.getState().setInputValue('second');
    store.getState().addContextRef(next);
    release();
    await expect(sending).rejects.toThrow('offline after commit');
    expect(store.getState()).toMatchObject({
      inputValue: 'second', pendingContextRefs: [sticky, next], preparingQueuedMessage: null,
    });
    expect(readUnsentDrafts(id)).toEqual([]);
    store.getState().disposeRuntimeTimers?.();
  });

  it('orders file slots by the visible attachments even if the first upload finishes last', () => {
    const store = createChatStore('attachment-order');
    const second = { ...ref, resourceId: 'res_b', displayName: 'B.txt' };
    const note = { ...ref, resourceId: 'note', typeId: 'note' };
    store.setState({
      attachments: [{ ...file, resourceId: undefined }, { ...file, id: 'b', resourceId: 'res_b' }],
      pendingContextRefs: [second, note, ref],
    });
    store.getState().updateAttachment(file.id, { resourceId: ref.resourceId });
    expect(store.getState().pendingContextRefs).toEqual([ref, note, second]);
  });

  it('restores manual items in the same tab without ever queuing or steering them', async () => {
    const id = 'queue-reload';
    const store = createChatStore(id);
    store.getState().enqueueMessage('old', [file], [ref]);
    store.getState().enqueueMessage('second', [], []);
    const reloaded = createChatStore(id);
    const sendMessage = vi.fn();
    reloaded.setState({ sessionStatus: 'streaming', sendMessage });
    reloaded.setState({ sessionStatus: 'idle' });
    await reloaded.getState().maybeDequeue();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(reloaded.getState().queuedMessages).toEqual([]);
    expect(readUnsentDrafts('other')).toEqual([]);
    const [a, b] = reloaded.getState().unsentDrafts;
    expect(a).toMatchObject({ content: 'old', status: 'draft', contextRefs: [ref] });
    expect(a.attachments[0].previewUrl).toBeUndefined();
    reloaded.getState().removeQueued(b.id);
    expect(readUnsentDrafts(id).map(q => q.content)).toEqual(['old']);
    reloaded.getState().recallToDraft(a.id);
    expect(reloaded.getState()).toMatchObject({
      inputValue: 'old', pendingContextRefs: [ref], attachments: [{ name: 'A.txt' }],
    });
    expect(readUnsentDrafts(id)).toEqual([]);
  });

  it('retains a failed preflight separately and only consumes the original context', () => {
    const store = createChatStore('queue-failed-preflight');
    const next = { ...file, id: 'next', name: 'B.txt' };
    const nextRef = { ...ref, resourceId: 'res_0987654321' };
    store.setState({ inputValue: 'new', attachments: [file, next], pendingContextRefs: [ref, nextRef] });
    store.getState().retainUnsentDraft('previous', [file], [ref]);
    expect(store.getState()).toMatchObject({
      inputValue: 'new', attachments: [next], pendingContextRefs: [nextRef], queuedMessages: [],
      unsentDrafts: [{ content: 'previous', attachments: [file], contextRefs: [ref] }],
    });
    store.getState().removeQueued(store.getState().unsentDrafts[0].id);
    expect(readUnsentDrafts('queue-failed-preflight')).toEqual([]);
  });

  it('does not resurrect a deleted item when a larger new draft exceeds the quota', () => {
    const id = 'queue-over-quota';
    const store = createChatStore(id);
    store.getState().enqueueMessage('delete me', [file], [ref]);
    store.getState().enqueueMessage('keep me', [], []);
    // Node can supply a sessionStorage whose prototype differs from JSDOM's.
    const storage = sessionStorage;
    const writeWithLimit = vi.fn((key: string, value: string) => {
      if (value.includes('large new item')) throw new DOMException('Storage is full', 'QuotaExceededError');
      storage.setItem(key, value);
    });
    vi.stubGlobal('sessionStorage', {
      getItem: storage.getItem.bind(storage),
      removeItem: storage.removeItem.bind(storage),
      setItem: writeWithLimit,
    });
    try {
      store.getState().enqueueMessage('large new item', [], []);
      store.getState().removeQueued(store.getState().queuedMessages[0].id);
      expect(writeWithLimit).toHaveBeenCalledWith(expect.stringContaining(id), expect.stringContaining('large new item'));
      expect(store.getState().queueDraftSaveFailed).toBe(true);
      expect(store.getState().queuedMessages.map(item => item.content)).toEqual(['keep me', 'large new item']);
      expect(readUnsentDrafts(id).map(item => item.content)).toEqual(['keep me']);
    } finally {
      vi.unstubAllGlobals();
      store.getState().clearQueue();
    }
  });

  it('removes delivered items from the stored drafts', async () => {
    const store = createChatStore('queue-delivered');
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    store.setState({ sendMessage });
    store.getState().enqueueMessage('once', [], []);
    await store.getState().maybeDequeue();
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(readUnsentDrafts('queue-delivered')).toEqual([]);
    store.getState().disposeRuntimeTimers?.();
  });

  it.each([false, true])('keeps the preparing item only until local commit (file %s)', async withFile => {
    const id = 'queue-prepare-' + withFile;
    const store = createChatStore(id);
    let prepare!: () => void;
    let committed!: () => void;
    let fail!: () => void;
    const ready = new Promise<void>(resolve => { prepare = resolve; });
    const localCommit = new Promise<void>(resolve => { committed = resolve; });
    const finish = new Promise<void>(resolve => { fail = resolve; });
    const send = vi.fn(async (content, attachments, userId, assistantId, refs) => {
      await ready;
      await store.getState().sendMessageWithIds(content, attachments, userId, assistantId, refs);
      committed();
      await finish;
      throw new Error('offline after commit');
    });
    store.getState().setSendCallback(send);
    store.getState().enqueueMessage('preparing', withFile ? [file] : [], withFile ? [ref] : []);
    const sending = store.getState().maybeDequeue();
    store.getState().enqueueMessage('next', [], []);
    const recovered = createChatStore(id).getState();
    expect(recovered.queuedMessages).toEqual([]);
    expect(recovered.unsentDrafts.map(item => item.content)).toEqual(['preparing', 'next']);
    expect(recovered.unsentDrafts[0].attachments).toHaveLength(withFile ? 1 : 0);
    prepare();
    await localCommit;
    expect(store.getState().messageOrder).toHaveLength(2);
    expect(readUnsentDrafts(id).map(item => item.content)).toEqual(['next']);
    fail();
    await sending;
    expect(store.getState().queuedMessages).toEqual([]);
    expect(store.getState().unsentDrafts.map(item => item.content)).toEqual(['next']);
    expect(readUnsentDrafts(id).map(item => item.content)).toEqual(['next']);
    expect(send).toHaveBeenCalledTimes(1);
    store.getState().removeQueued(store.getState().unsentDrafts[0].id);
    store.getState().disposeRuntimeTimers?.();
  });
});
