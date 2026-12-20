import { describe, expect, it, vi } from 'vitest';
import { createChatStore } from '../createChatStore';

const draft = {
  inputValue: 'private draft',
  inputValueDirty: true,
  attachments: [{
    id: 'draft', name: 'draft.png', type: 'image' as const,
    size: 20, mimeType: 'image/png', status: 'ready' as const,
  }],
  pendingContextRefs: [{ resourceId: 'draftRef', hash: 'abc', typeId: 'file' }],
  pendingContextRefsDirty: true,
};

describe('queued sends and message replay', () => {
  it('commits queued references only and keeps the independent composer untouched', async () => {
    const store = createChatStore('queue-draft');
    store.setState(draft);
    store.getState().enqueueMessage('queued text', [], [{ resourceId: 'queuedRef', hash: 'xyz', typeId: 'file' }]);
    await store.getState().maybeDequeue();
    const state = store.getState();
    state.cancelDequeueBreather();
    expect(state).toMatchObject(draft);
    const user = state.getMessage(state.messageOrder[0]);
    expect(user?.attachments).toEqual([]);
    expect(user?._meta?.contextSnapshot?.userRefs).toEqual([expect.objectContaining({ resourceId: 'queuedRef' })]);
  });

  it('uses original message references and releases all variants of the deleted suffix', async () => {
    const store = createChatStore('replay-draft');
    await store.getState().sendMessageWithIds('original', [], 'u', 'a');
    store.getState().completeStream('success');
    const answer = store.getState().getMessage('a')!;
    store.setState((s) => ({
      ...draft,
      messageMap: new Map(s.messageMap).set('a', {
        ...answer,
        variants: [{ id: 'other', blockIds: ['otherBlock'], modelId: 'b', status: 'success', createdAt: 1 }],
      }),
      blocks: new Map(s.blocks).set('otherBlock', {
        id: 'otherBlock', messageId: 'a', content: 'other version', type: 'content', status: 'success',
      }),
    }));
    const edit = vi.fn(async (..._args: unknown[]) => ({ success: true, newMessageId: 'new', deletedMessageIds: ['a'] }));
    store.getState().setEditAndResendCallback((...args) =>
      edit(...args, store.getState().messageOperationLock?.expectedFollowingIds));
    await store.getState().editAndResend('u', 'original');
    expect(edit).toHaveBeenCalledWith('u', 'original', undefined, ['a']);
    expect(store.getState()).toMatchObject(draft);
    expect(store.getState().blocks.has('otherBlock')).toBe(false);
    expect(store.getState().messageOrder).toEqual(['u', 'new']);
  });

  it('retains the original answer during a parallel retry and marks a rejected retry as failed', async () => {
    const store = createChatStore('parallel-versions');
    await store.getState().sendMessageWithIds('original', [], 'u', 'a');
    store.getState().completeStream('success');
    store.getState().setPendingParallelModelIds(['model-a', 'model-b']);
    store.getState().setRetryCallback(async () => ({ success: true, messageId: 'a', newVariantId: 'reserved' }));
    await store.getState().retryMessage('a');
    expect(store.getState().getMessage('a')?.variants?.map(v => v.id)).toEqual(['var_v1_a', 'reserved']);
    store.getState().completeStream('success');
    store.getState().setRetryCallback(async () => { throw new Error('offline'); });
    await expect(store.getState().retryMessage('a')).rejects.toThrow('offline');
    expect(store.getState().lastStreamOutcome).toBe('error');
    expect(store.getState().getMessage('a')?.variants?.map(v => v.id)).toEqual(['var_v1_a', 'reserved']);
  });
});
