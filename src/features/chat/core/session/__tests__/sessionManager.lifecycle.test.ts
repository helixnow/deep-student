import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AttachmentMeta } from '../../types';

const mocks = vi.hoisted(() => ({
  createChatStore: vi.fn(),
  forceImmediateSave: vi.fn(),
  autoSaveCleanup: vi.fn(),
  flushAndCleanupSession: vi.fn(),
  clearProcessedEventIds: vi.fn(),
  clearBridgeState: vi.fn(),
  clearEventContext: vi.fn(),
  clearVariantTimers: vi.fn(),
  adapterGet: vi.fn(),
  adapterDestroy: vi.fn(),
  clearSessionSkills: vi.fn(),
  invalidateFrozenSessionSystemPrefix: vi.fn(),
}));

vi.mock('../../store/createChatStore', () => ({
  createChatStore: mocks.createChatStore,
}));

vi.mock('../../middleware/autoSave', () => ({
  autoSave: {
    forceImmediateSave: mocks.forceImmediateSave,
    cleanup: mocks.autoSaveCleanup,
  },
}));

vi.mock('../../middleware/chunkBuffer', () => ({
  chunkBuffer: {
    flushAndCleanupSession: mocks.flushAndCleanupSession,
    flushSession: vi.fn(),
  },
}));

vi.mock('../../middleware/eventBridge', () => ({
  clearProcessedEventIds: mocks.clearProcessedEventIds,
  clearBridgeState: mocks.clearBridgeState,
  clearEventContext: mocks.clearEventContext,
}));

vi.mock('../../store/variantActions', () => ({
  clearVariantDebounceTimersForSession: mocks.clearVariantTimers,
}));

vi.mock('../../../adapters/AdapterManager', () => ({
  adapterManager: {
    get: mocks.adapterGet,
    destroy: mocks.adapterDestroy,
  },
}));

vi.mock('../../../debug/sessionSwitchPerf', () => ({
  sessionSwitchPerf: { mark: vi.fn() },
}));

vi.mock('../../../skills/progressiveDisclosure', () => ({
  clearSessionSkills: mocks.clearSessionSkills,
}));

vi.mock('../../../adapters/tauri/sendOptions', () => ({
  invalidateFrozenSessionSystemPrefix: mocks.invalidateFrozenSessionSystemPrefix,
}));

import { SessionManagerImpl } from '../sessionManager';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createStore(sessionId: string) {
  const subscribers = new Set<(state: any) => void>();
  const state = {
    sessionId,
    sessionStatus: 'idle',
    attachments: [] as AttachmentMeta[],
    queuedMessages: [],
    unsentDrafts: [],
    pendingBlockingInteraction: null,
    activeBlockIds: new Set<string>(),
    blocks: new Map(),
    setSessionClosing: vi.fn(),
    abortStream: vi.fn().mockResolvedValue(undefined),
    saveSession: vi.fn().mockResolvedValue(undefined),
    loadSession: vi.fn().mockResolvedValue(undefined),
  };
  return {
    getState: () => state,
    subscribe: (listener: (nextState: typeof state) => void) => {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
  } as any;
}

describe('SessionManager lifecycle races', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createChatStore.mockImplementation((sessionId: string) => createStore(sessionId));
    mocks.forceImmediateSave.mockResolvedValue(undefined);
    mocks.adapterGet.mockReturnValue({ refCount: 0, generation: 1 });
    mocks.adapterDestroy.mockResolvedValue(undefined);
  });

  it('never selects the current session or a session with an active adapter lease for LRU eviction', async () => {
    const manager = new SessionManagerImpl();
    manager.getOrCreate('current');
    manager.getOrCreate('leased');
    manager.getOrCreate('idle');
    manager.setCurrentSessionId('current');
    mocks.adapterGet.mockImplementation((sessionId: string) =>
      sessionId === 'leased'
        ? { refCount: 1, generation: 1 }
        : { refCount: 0, generation: 1 }
    );

    manager.setMaxSessions(2);
    await vi.waitFor(() => expect(manager.has('idle')).toBe(false));

    expect(manager.has('current')).toBe(true);
    expect(manager.has('leased')).toBe(true);
    expect(mocks.forceImmediateSave).toHaveBeenCalledOnce();
    expect(mocks.forceImmediateSave.mock.calls[0][0].sessionId).toBe('idle');
  });

  it('keeps a conversation cached while its draft attachment is still uploading', async () => {
    const manager = new SessionManagerImpl();
    const uploading = manager.getOrCreate('uploading');
    manager.getOrCreate('idle');
    uploading.getState().attachments.push({
      id: 'pending-file',
      name: 'notes.txt',
      type: 'document',
      mimeType: 'text/plain',
      size: 16,
      status: 'uploading',
    });

    manager.setMaxSessions(1);
    await vi.waitFor(() => expect(manager.has('idle')).toBe(false));
    expect(manager.peek('uploading')).toBe(uploading);
  });

  it.each(['preparing', 'steering', 'unsaved'])('keeps a %s turn in memory while evicting an idle session', async phase => {
    const manager = new SessionManagerImpl();
    const active = manager.getOrCreate('active');
    const state = active.getState();
    const draft = {
      id: 'q', status: 'pending' as const, content: 'only copy', createdAt: 1,
      attachments: [], contextRefs: [],
    };
    if (phase === 'preparing') state.preparingQueuedMessage = draft;
    if (phase === 'steering') state.queuedMessages = [{ ...draft, status: 'steering' }];
    if (phase === 'unsaved') {
      state.unsentDrafts = [{ ...draft, status: 'draft' }];
      state.queueDraftSaveFailed = true;
    }
    manager.getOrCreate('idle');
    manager.setMaxSessions(1);
    await vi.waitFor(() => expect(manager.has('idle')).toBe(false));
    expect(manager.peek('active')).toBe(active);
    state.preparingQueuedMessage = null;
    state.queuedMessages = [];
    state.queueDraftSaveFailed = false;
    manager.setMaxSessions(0);
    await vi.waitFor(() => expect(manager.has('active')).toBe(false));
  });

  it('soft-exceeds capacity while newly rendered stores have no adapter entry yet', async () => {
    const manager = new SessionManagerImpl();
    mocks.adapterGet.mockReturnValue(undefined);
    manager.setMaxSessions(1);

    const first = manager.getOrCreate('render-first');
    const second = manager.getOrCreate('render-second');

    expect(manager.peek('render-first')).toBe(first);
    expect(manager.peek('render-second')).toBe(second);
    expect(mocks.forceImmediateSave).not.toHaveBeenCalled();

    // A later creation provides another trim opportunity after the first cache
    // has matured and has no active holder.
    mocks.adapterGet.mockImplementation((sessionId: string) =>
      sessionId === 'render-first' ? { refCount: 0, generation: 1 } : undefined
    );
    manager.getOrCreate('render-third');
    await vi.waitFor(() => expect(manager.has('render-first')).toBe(false));
    expect(manager.has('render-second')).toBe(true);
  });

  it.each(['input', 'references', 'attachment'])('keeps unsaved %s after a failed LRU save and retries on the next trim', async kind => {
    const manager = new SessionManagerImpl();
    const store = manager.getOrCreate('draft');
    const state = store.getState();
    if (kind === 'input') {
      state.inputValue = 'Unsent question';
      state.inputValueDirty = true;
    } else {
      state.pendingContextRefs = [{ resourceId: 'res_notes', hash: 'notes', typeId: 'file' }];
      state.pendingContextRefsDirty = true;
    }
    if (kind === 'attachment') {
      state.attachments.push({
        id: 'draft-file', resourceId: 'res_notes', type: 'document', name: 'notes.pdf',
        mimeType: 'application/pdf', size: 16, status: 'ready', previewUrl: 'blob:notes',
      });
    }
    const { inputValue, pendingContextRefs, attachments } = state;
    const save = deferred();
    mocks.forceImmediateSave.mockReturnValueOnce(save.promise);

    manager.setMaxSessions(0);
    save.reject(new Error('storage temporarily unavailable'));
    await expect(save.promise).rejects.toThrow('storage temporarily unavailable');

    expect(manager.peek('draft')).toBe(store);
    expect(store.getState().inputValue).toBe(inputValue);
    expect(store.getState().pendingContextRefs).toBe(pendingContextRefs);
    expect(store.getState().attachments).toBe(attachments);
    if (kind === 'attachment') expect(attachments[0].previewUrl).toBe('blob:notes');
    expect(mocks.adapterDestroy).not.toHaveBeenCalled();
    expect(mocks.autoSaveCleanup).not.toHaveBeenCalled();
    manager.setMaxSessions(0);
    await vi.waitFor(() => expect(manager.has('draft')).toBe(false));
    expect(mocks.forceImmediateSave).toHaveBeenCalledTimes(2);
    expect(mocks.adapterDestroy).toHaveBeenCalledExactlyOnceWith('draft', 1);
  });

  it('still trims an unedited conversation if its final save fails', async () => {
    const manager = new SessionManagerImpl();
    manager.getOrCreate('clean');
    mocks.forceImmediateSave.mockRejectedValueOnce(new Error('storage temporarily unavailable'));
    manager.setMaxSessions(0);
    await vi.waitFor(() => expect(manager.has('clean')).toBe(false));
  });

  it('does not spin on persistent save failures or keep a draft after explicit destruction', async () => {
    const manager = new SessionManagerImpl();
    const state = manager.getOrCreate('draft').getState();
    state.inputValue = 'Unsent question';
    state.inputValueDirty = true;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const save = deferred();
      mocks.forceImmediateSave.mockReturnValueOnce(save.promise);
      manager.setMaxSessions(0);
      save.reject(new Error('offline'));
      await expect(save.promise).rejects.toThrow('offline');
      expect(manager.has('draft')).toBe(true);
      expect(mocks.forceImmediateSave).toHaveBeenCalledTimes(attempt);
    }
    expect(mocks.invalidateFrozenSessionSystemPrefix).not.toHaveBeenCalled();
    mocks.forceImmediateSave.mockRejectedValueOnce(new Error('offline'));
    await manager.destroy('draft');
    expect(mocks.invalidateFrozenSessionSystemPrefix).toHaveBeenCalledExactlyOnceWith('draft');
    expect(manager.has('draft')).toBe(false);
    expect(mocks.adapterDestroy).toHaveBeenCalledExactlyOnceWith('draft', 1);
  });

  it('retains references added during a failed save even if the store was initially clean', async () => {
    const manager = new SessionManagerImpl();
    const store = manager.getOrCreate('late');
    const save = deferred();
    mocks.forceImmediateSave.mockReturnValueOnce(save.promise);
    manager.setMaxSessions(0);
    store.getState().pendingContextRefs = [{ resourceId: 'res_late', hash: 'notes', typeId: 'file' }];
    store.getState().pendingContextRefsDirty = true;
    save.reject(new Error('offline'));
    await expect(save.promise).rejects.toThrow('offline');
    expect(manager.peek('late')).toBe(store);
    expect(mocks.adapterDestroy).not.toHaveBeenCalled();
  });

  it('does not let a failed old save cancel a new eviction after reopening the draft', async () => {
    const manager = new SessionManagerImpl();
    const store = manager.getOrCreate('reopened');
    store.getState().pendingContextRefsDirty = true;
    const first = deferred();
    const second = deferred();
    mocks.forceImmediateSave.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    manager.setMaxSessions(0);
    expect(manager.getOrCreate('reopened')).toBe(store);
    manager.setMaxSessions(0);
    first.reject(new Error('first save failed'));
    await expect(first.promise).rejects.toThrow('first save failed');
    expect(manager.peek('reopened')).toBe(store);
    expect(mocks.adapterDestroy).not.toHaveBeenCalled();

    second.resolve();
    await vi.waitFor(() => expect(manager.has('reopened')).toBe(false));
    expect(mocks.adapterDestroy).toHaveBeenCalledExactlyOnceWith('reopened', 1);
  });

  it('cancels final eviction when the session becomes current while save is pending', async () => {
    const manager = new SessionManagerImpl();
    const save = deferred();
    mocks.forceImmediateSave.mockReturnValueOnce(save.promise);
    manager.getOrCreate('promoted');

    manager.setMaxSessions(0);
    manager.setCurrentSessionId('promoted');
    save.resolve();
    await save.promise;
    await Promise.resolve();

    expect(manager.has('promoted')).toBe(true);
    expect(mocks.adapterDestroy).not.toHaveBeenCalled();
  });

  it('cancels final eviction when an adapter lease is acquired while save is pending', async () => {
    const manager = new SessionManagerImpl();
    const save = deferred();
    mocks.forceImmediateSave.mockReturnValueOnce(save.promise);
    manager.getOrCreate('mounted-late');

    manager.setMaxSessions(0);
    mocks.adapterGet.mockReturnValue({ refCount: 1, generation: 1 });
    save.resolve();
    await save.promise;
    await Promise.resolve();

    expect(manager.has('mounted-late')).toBe(true);
    expect(mocks.adapterDestroy).not.toHaveBeenCalled();
  });

  it('does not finalize an eviction against a replacement adapter generation', async () => {
    const manager = new SessionManagerImpl();
    const save = deferred();
    mocks.forceImmediateSave.mockReturnValueOnce(save.promise);
    manager.getOrCreate('adapter-replaced');

    manager.setMaxSessions(0);
    mocks.adapterGet.mockReturnValue({ refCount: 0, generation: 2 });
    save.resolve();
    await save.promise;
    await Promise.resolve();

    expect(manager.has('adapter-replaced')).toBe(true);
    expect(mocks.adapterDestroy).not.toHaveBeenCalled();
  });

  it('cancels final eviction when the session starts streaming during save', async () => {
    const manager = new SessionManagerImpl();
    const save = deferred();
    mocks.forceImmediateSave.mockReturnValueOnce(save.promise);
    const store = manager.getOrCreate('streaming-late');

    manager.setMaxSessions(0);
    store.getState().sessionStatus = 'streaming';
    save.resolve();
    await save.promise;
    await Promise.resolve();

    expect(manager.has('streaming-late')).toBe(true);
    expect(mocks.adapterDestroy).not.toHaveBeenCalled();
  });

  it('uses a per-attempt token so an old save cannot finalize a newer eviction', async () => {
    const manager = new SessionManagerImpl();
    const firstSave = deferred();
    const secondSave = deferred();
    mocks.forceImmediateSave
      .mockReturnValueOnce(firstSave.promise)
      .mockReturnValueOnce(secondSave.promise);
    const events: string[] = [];
    manager.subscribe((event) => events.push(`${event.type}:${event.sessionId}`));
    manager.setMaxSessions(1);

    manager.getOrCreate('same');
    manager.getOrCreate('other');
    manager.getOrCreate('same');
    manager.touch('other');
    manager.getOrCreate('third');

    expect(
      mocks.forceImmediateSave.mock.calls.filter(([state]) => state.sessionId === 'same')
    ).toHaveLength(2);
    firstSave.resolve();
    await firstSave.promise;
    await Promise.resolve();
    expect(manager.has('same')).toBe(true);
    expect(events).not.toContain('session-evicted:same');

    secondSave.resolve();
    await secondSave.promise;
    await vi.waitFor(() => expect(manager.has('same')).toBe(false));
    expect(events).toContain('session-evicted:same');
    expect(mocks.adapterDestroy).toHaveBeenCalledWith('same', 1);
  });

  it('parks the queue before abort can return to idle, even when a reopen cancels destruction', async () => {
    const manager = new SessionManagerImpl();
    const store = manager.getOrCreate('closing');
    const abort = deferred();
    const state = store.getState();
    state.sessionStatus = 'streaming';
    vi.mocked(state.abortStream).mockImplementation(async () => {
      expect(state.setSessionClosing).toHaveBeenCalledExactlyOnceWith(true);
      state.sessionStatus = 'idle';
      await abort.promise;
    });

    const closing = manager.destroy('closing');
    expect(manager.destroy('closing')).toBe(closing);
    expect(manager.getOrCreate('closing')).toBe(store);
    abort.resolve();
    await closing;
    expect(state.abortStream).toHaveBeenCalledOnce();
    expect(state.setSessionClosing).toHaveBeenLastCalledWith(false);
    expect(mocks.adapterDestroy).not.toHaveBeenCalled();
    expect(manager.peek('closing')).toBe(store);
  });

  it('cancels destroy during its save phase when the same session is reopened', async () => {
    const manager = new SessionManagerImpl();
    const save = deferred();
    mocks.forceImmediateSave.mockReturnValueOnce(save.promise);
    const original = manager.getOrCreate('reopen');

    const destruction = manager.destroy('reopen');
    expect(mocks.forceImmediateSave).toHaveBeenCalledOnce();
    expect(manager.getOrCreate('reopen')).toBe(original);

    save.resolve();
    await destruction;
    expect(manager.peek('reopen')).toBe(original);
    expect(mocks.adapterDestroy).not.toHaveBeenCalled();
    expect(mocks.autoSaveCleanup).not.toHaveBeenCalled();
  });

  it('starts a new destroy when a reopened session closes before the cancelled save settles', async () => {
    const manager = new SessionManagerImpl();
    const firstSave = deferred();
    mocks.forceImmediateSave
      .mockReturnValueOnce(firstSave.promise)
      // autoSave serializes saves for the same session; model that contract here.
      .mockReturnValueOnce(firstSave.promise.then(() => undefined));
    const store = manager.getOrCreate('rapid-reclose');

    const cancelledDestroy = manager.destroy('rapid-reclose');
    expect(manager.getOrCreate('rapid-reclose')).toBe(store);
    const finalDestroy = manager.destroy('rapid-reclose');
    expect(finalDestroy).not.toBe(cancelledDestroy);

    firstSave.resolve();
    await Promise.all([cancelledDestroy, finalDestroy]);
    expect(manager.has('rapid-reclose')).toBe(false);
    expect(mocks.adapterDestroy).toHaveBeenCalledWith('rapid-reclose', 1);
  });

  it('does not let old adapter cleanup completion delete a reopened store generation', async () => {
    const manager = new SessionManagerImpl();
    const cleanup = deferred();
    mocks.adapterDestroy.mockReturnValueOnce(cleanup.promise);
    const original = manager.getOrCreate('replace');

    const destruction = manager.destroy('replace');
    await vi.waitFor(() => expect(mocks.adapterDestroy).toHaveBeenCalledWith('replace', 1));
    expect(manager.peek('replace')).toBeUndefined();

    const replacement = manager.getOrCreate('replace');
    expect(replacement).not.toBe(original);
    cleanup.resolve();
    await destruction;

    expect(manager.peek('replace')).toBe(replacement);
  });
});
