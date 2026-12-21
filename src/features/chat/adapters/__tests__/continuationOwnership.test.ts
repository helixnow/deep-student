import { afterEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { normalizeStreamTerminalError } from '../tauri/errors';
import { ChatV2TauriAdapter } from '../TauriAdapter';
import type { TauriAdapterHost } from '../tauri/adapterHost';
import { resumeBrowserTakeoverContinuation, __resetBrowserHandbackTrackingForTest } from '../tauri/messageOperations';
import { createChatStore } from '../../core/store/createChatStore';
import { autoSave, streamingBlockSaver } from '../../core/middleware/autoSave';
import { chunkBuffer } from '../../core/middleware/chunkBuffer';
import { resetBridgeState } from '../../core/middleware/eventBridge';
import { clearAllVariantDebounceTimers } from '../../core/store/variantActions';
import '../../plugins/events/content';
import '../../plugins/events/toolLimit';
import '../../plugins/events/toolCall';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));

const sessionId = 'sess_resume';
const messageId = 'msg_resume';
const ipc = vi.mocked(invoke);

function setup() {
  const store = createChatStore(sessionId);
  const state = store.getState;
  state().restoreFromBackend({
    session: { id: sessionId, mode: 'chat', persistStatus: 'active', createdAt: '2026-01-02', updatedAt: '2026-01-02' },
    messages: [
      { id: 'question', sessionId, role: 'user', timestamp: 1, blockIds: ['q'] },
      {
        id: messageId, sessionId, role: 'assistant', timestamp: 2, blockIds: ['b', 'shared'],
        _meta: { stoppedByUser: true, terminalError: 'B-only' }, activeVariantId: 'B',
        variants: [
          { id: 'A', modelId: 'alpha', status: 'error', error: 'old', blockIds: ['a', 'tool', 'shared'], createdAt: 1 },
          { id: 'B', modelId: 'beta', status: 'cancelled', blockIds: ['b', 'shared'], createdAt: 2 },
          { id: 'C', modelId: 'gamma', status: 'success', blockIds: ['c'], createdAt: 3 },
        ],
      },
    ],
    blocks: [
      { id: 'q', type: 'content', messageId: 'question', content: 'Q', status: 'success' },
      { id: 'a', messageId, type: 'content', content: 'partial', status: 'error', error: 'old' },
      { id: 'tool', messageId, type: 'mcp_tool', status: 'error', error: 'tool failure' },
      { id: 'shared', messageId, type: 'thinking', status: 'error', error: 'shared failure' },
      { id: 'b', messageId, type: 'content', content: 'stopped', status: 'success' },
      { id: 'c', messageId, type: 'content', content: 'ok', status: 'success' },
    ],
  });
  state().updateBlock('b', { aborted: true });
  store.setState({ chatParams: { ...state().chatParams, selectedMcpServers: ['local'] } });
  const adapter = new ChatV2TauriAdapter(sessionId, state(), store) as unknown as TauriAdapterHost;
  adapter.ensureModelMetadataReady = vi.fn(async () => {});
  adapter.buildSendOptions = vi.fn(async () => ({ modelId: 'alpha' }));
  adapter.applyRuntimeModelSelection = vi.fn().mockResolvedValue({});
  vi.spyOn(adapter, 'applyOriginalReplaySkillState');
  state().setContinueMessageCallback((...args) => adapter.continueMessage(...args));
  state().setAbortCallback(() => adapter.executeAbort());
  state().setCancelVariantCallback(id => adapter.executeCancelVariant(id));
  ipc.mockClear().mockResolvedValue(messageId);
  const variant = (id: string) => state().getVariants(messageId).find(v => v.id === id)!;
  const event = (eventType: 'stream_start' | 'stream_complete' | 'stream_cancelled' | 'stream_error', streamGeneration = 1) =>
    adapter.handleSessionEvent({ sessionId, messageId, eventType, streamGeneration, timestamp: Date.now(), error: 'interrupted' });
  const content = (id: string) => {
    adapter.handleBlockEvent({ type: 'content', phase: 'start', messageId, blockId: id });
    adapter.handleBlockEvent({ type: 'content', phase: 'chunk', blockId: id, chunk: 'tail' });
    adapter.handleBlockEvent({ type: 'content', phase: 'end', blockId: id });
  };
  return { state, store, adapter, variant, event, content };
}

afterEach(() => {
  ipc.mockReset();
  __resetBrowserHandbackTrackingForTest();
  chunkBuffer.flushAndCleanupSession(sessionId);
  resetBridgeState(sessionId);
  clearAllVariantDebounceTimers();
  autoSave.cleanup(sessionId);
  streamingBlockSaver.cleanup(sessionId);
});

describe('continuation ownership', () => {
  it.each([true, false])('only replays early untagged events after admission (accepted=%s)', async accepted => {
    const { state, event, content, adapter, variant } = setup();
    const old = variant('B');
    ipc.mockImplementationOnce(async () => {
      event('stream_start');
      content('early');
      event('stream_complete');
      expect(state().blocks.has('early')).toBe(false);
      if (!accepted) throw new Error('busy');
      return messageId;
    });
    const pending = state().continueMessage(messageId, 'B');
    if (accepted) {
      await pending;
      adapter.forceSettlePendingStreamCompletion();
      expect(state().blocks.get('early')?.content).toBe('tail');
      expect(variant('B').status).toBe('success');
    } else {
      await expect(pending).rejects.toThrow('busy');
      expect(variant('B')).toEqual(old);
      expect(state().blocks.has('early')).toBe(false);
    }
    expect(state().sessionStatus).toBe('idle');
  });

  it('preserves success and drains a late block when Stop races the quiet window', async () => {
    const { state, event, content, adapter, variant } = setup();
    await state().continueMessage(messageId, 'B');
    event('stream_start');
    event('stream_complete');
    await state().abortStream();
    content('last');
    adapter.forceSettlePendingStreamCompletion();
    expect(ipc).not.toHaveBeenCalledWith('chat_v2_cancel_stream', expect.anything());
    expect(state().lastStreamOutcome).toBe('success');
    expect(variant('B').blockIds).toContain('last');
    expect(state().getMessage(messageId)?._meta?.stoppedByUser).not.toBe(true);
  });

  it('clears active blocks immediately and restores only unfinished ones when Stop fails', async () => {
    const { state, adapter, event } = setup();
    await state().continueMessage(messageId, 'B');
    event('stream_start');
    for (const blockId of ['running', 'done']) {
      adapter.handleBlockEvent({ type: 'content', phase: 'start', messageId, blockId });
    }
    expect(state().activeBlockIds.size).toBe(2);
    let reject!: (err: Error) => void;
    ipc.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; })).mockResolvedValueOnce(true);
    const stopping = state().abortStream();
    expect(state().sessionStatus).toBe('aborting');
    expect(state().activeBlockIds.size).toBe(0);
    state().updateBlockStatus('done', 'success');
    adapter.handleBlockEvent({ type: 'content', phase: 'start', messageId, blockId: 'late' });
    state().updateBlockStatus('late', 'running');
    expect(state().activeBlockIds.size).toBe(0);
    reject(new Error('offline'));
    await stopping;
    expect(state().canAbort()).toBe(true);
    expect([...state().activeBlockIds]).toEqual(['running', 'late']);
  });

  it('stops an unsent retry locally before it can rewind history', async () => {
    const { state, adapter } = setup();
    const before = state().getMessage(messageId);
    let release!: () => void;
    adapter.ensureModelMetadataReady = () => new Promise(resolve => { release = resolve; });
    state().setRetryCallback((...args) => adapter.executeRetry(...args));
    const retry = state().retryMessage(messageId);
    await state().abortStream();
    release();
    await retry;
    expect(state().getMessage(messageId)).toEqual(before);
    expect(state().lastStreamOutcome).toBe('cancelled');
    expect(state().sessionStatus).toBe('idle');
    expect(ipc).not.toHaveBeenCalled();
  });

  it.each(['store', 'adapter'])('resumes only private A blocks through %s and appends untagged content after switching', async entry => {
    const { state, adapter, variant, event, content } = setup();
    const b = variant('B');
    const shared = state().blocks.get('shared');
    await (entry === 'store' ? state() : adapter).continueMessage(messageId, 'A');
    expect(variant('B')).toEqual(b);
    expect(state().blocks.get('b')?.aborted).toBe(true);
    expect(state().blocks.get('shared')).toEqual(shared);
    expect(state().blocks.get('tool')?.error).toBe('tool failure');
    expect(state().blocks.get('a')).toMatchObject({ status: 'success', content: 'partial' });
    expect(adapter.applyOriginalReplaySkillState).toHaveBeenCalledWith(messageId, expect.anything(), ['local'], 'A');
    event('stream_start');
    expect(variant('A').status).toBe('streaming');
    await state().switchVariant(messageId, 'C');
    content('new');
    event('stream_complete');
    adapter.forceSettlePendingStreamCompletion();
    expect(state().getActiveVariant(messageId)?.id).toBe('C');
    expect(variant('A').blockIds).toEqual(['a', 'tool', 'shared', 'new']);
    expect(variant('A').status).toBe('success');
    expect(state().blocks.get('new')?.content).toBe('tail');
    expect(variant('B')).toEqual(b);
    expect(variant('C').blockIds).toEqual(['c']);
    expect(state().getMessage(messageId)?._meta?.terminalError).toBe('B-only');
    expect(state().getMessage(messageId)?._meta?.stoppedByUser).toBe(true);
  });

  it('pins an implicit choice before async setup and refuses a competing continue', async () => {
    const { state, adapter } = setup();
    let release!: () => void;
    adapter.ensureModelMetadataReady = () => new Promise(resolve => { release = resolve; });
    const first = state().continueMessage(messageId);
    await state().switchVariant(messageId, 'C');
    expect(state().sessionStatus).toBe('streaming');
    await expect(state().continueMessage(messageId, 'A')).rejects.toThrow();
    release();
    await first;
    expect(ipc).toHaveBeenCalledTimes(1);
    expect(ipc).toHaveBeenCalledWith('chat_v2_continue_message', expect.objectContaining({ variantId: 'B' }));
  });

  it('does not clear or restart an unrelated stream on late IPC rejection', async () => {
    const { state, store, adapter } = setup();
    let reject!: (error: Error) => void;
    ipc.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    const first = state().continueMessage(messageId, 'A');
    await vi.waitFor(() => expect(ipc).toHaveBeenCalledTimes(1));
    state().completeStream('cancelled');
    store.setState({ currentStreamingMessageId: 'other', sessionStatus: 'streaming' });
    adapter.beginStreamExpectation('other');
    state().createBlockWithId('other', 'content', 'live');
    state().updateBlockStatus('live', 'running');
    reject(new Error('late'));
    await expect(first).rejects.toThrow('late');
    expect(state().currentStreamingMessageId).toBe('other');
    expect(state().sessionStatus).toBe('streaming');
    expect(state().blocks.get('live')?.status).toBe('running');
  });

  it('restores matching tool limit and prior error on rejection without restoring other edits', async () => {
    const { state, adapter, variant } = setup();
    const before = variant('A');
    const limit = { kind: 'tool_limit' as const, blockId: 'a', content: 'limit', onContinue: null };
    state().setBlockingInteraction(limit);
    ipc.mockImplementationOnce(async () => {
      expect(state().pendingBlockingInteraction).toBeNull();
      state().updateMessageMeta(messageId, { terminalError: 'newer' });
      state().updateBlock('b', { content: 'newer text' });
      throw new Error('offline');
    });
    await expect(state().continueMessage(messageId, 'A')).rejects.toThrow('offline');
    expect(state().pendingBlockingInteraction).toEqual(limit);
    expect(state().getMessage(messageId)?._meta?.terminalError).toBe('newer');
    expect(variant('A')).toEqual(before);
    expect(state().blocks.get('a')?.error).toBe('old');
    expect(state().blocks.get('b')?.content).toBe('newer text');
    expect(adapter.streamExpectation).toBeNull();
  });

  it('keeps a real tool-limit request tied to its emitting variant when clicked after switching', async () => {
    const { state, store, adapter } = setup();
    store.setState({ sessionStatus: 'streaming', currentStreamingMessageId: messageId });
    adapter.handleBlockEvent({ type: 'variant_start', phase: 'start', variantId: 'D', modelId: 'delta', messageId });
    adapter.handleBlockEvent({ type: 'tool_limit', phase: 'start', variantId: 'D', messageId, blockId: 'limit' });
    adapter.handleBlockEvent({ type: 'tool_limit', phase: 'end', variantId: 'D', blockId: 'limit', result: { content: 'limit' } });
    state().completeStream('success');
    expect(state().getVariants(messageId).find(v => v.id === 'D')?.blockIds).toContain('limit');
    const interaction = state().pendingBlockingInteraction;
    if (interaction?.kind !== 'tool_limit') throw new Error('expected tool limit');
    await state().switchVariant(messageId, 'C');
    await interaction.onContinue?.();
    expect(ipc).toHaveBeenCalledWith('chat_v2_continue_message', expect.objectContaining({ variantId: 'D' }));
  });

  it('stops locally while preparing, restores the old version and does not cancel a later attempt', async () => {
    const { state, variant, adapter, event } = setup();
    const prior = variant('A');
    let release!: () => void;
    vi.mocked(adapter.ensureModelMetadataReady).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const first = state().continueMessage(messageId, 'A');
    await state().abortStream();
    expect(variant('A')).toEqual(prior);
    expect(state().blocks.get('a')?.error).toBe('old');
    expect(ipc).not.toHaveBeenCalled();
    await state().continueMessage(messageId, 'A');
    event('stream_start', 2);
    release();
    await first;
    expect(state().sessionStatus).toBe('streaming');
    expect(ipc).toHaveBeenCalledTimes(1);
  });

  it('uses session Stop for a single continued card, ignores stale cancellation and the previous IPC reply', async () => {
    const { state, variant, adapter, event, content } = setup();
    await state().continueMessage(messageId, 'A');
    event('stream_start');
    content('tail');
    let confirm!: () => void;
    ipc.mockImplementationOnce(() => new Promise<void>(resolve => { confirm = resolve; }));
    const stopped = state().cancelVariant('A');
    const streamRequestId = state().continuation?.streamRequestId;
    expect(streamRequestId).toBeTruthy();
    expect(ipc).toHaveBeenCalledWith('chat_v2_continue_message', expect.objectContaining({ streamRequestId }));
    expect(ipc).toHaveBeenCalledWith('chat_v2_cancel_stream', { sessionId, messageId, streamRequestId, streamGeneration: 1 });
    event('stream_cancelled');
    expect(variant('A').status).toBe('cancelled');
    expect(state().blocks.get('a')?.error).toBe('old');
    await state().continueMessage(messageId, 'B');
    event('stream_start', 2);
    event('stream_error', 1);
    confirm();
    await stopped;
    expect(variant('B').status).toBe('streaming');
    expect(state().sessionStatus).toBe('streaming');
    expect(adapter.streamExpectation?.streamGeneration).toBe(2);
    expect(state().blocks.get('a')?.error).toBe('old');
  });

  it('restores tool output on a refused browser handback without touching another tool error', async () => {
    const { state, adapter } = setup();
    const output = { waiting_user: true, handoff_id: 'H', waiting_user_reason: { kind: 'browser_takeover' } };
    state().updateBlock('tool', { toolOutput: output });
    const before = state().blocks.get('tool');
    ipc.mockImplementationOnce(async () => {
      expect(state().blocks.get('tool')?.toolOutput).toMatchObject({ waiting_user: false, handback_resumed: true });
      throw new Error('offline');
    });
    await expect(resumeBrowserTakeoverContinuation({
      handoffId: 'H', browserSessionId: 'browser', chatSessionId: sessionId, messageId, variantId: 'A',
      blockId: 'tool', toolCallId: 'call', tabId: null, origin: null, title: null, snapshot: 'local fixture',
    }, adapter)).rejects.toThrow('offline');
    expect(state().blocks.get('tool')).toEqual(before);
  });

  it.each(['success', 'error'] as const)('does not reopen a handed-back %s tool after a later stream failure', async status => {
    const { state, adapter, event } = setup();
    const output = { waiting_user: true, handoff_id: 'H', waiting_user_reason: { kind: 'browser_takeover' } };
    state().updateBlock('tool', { status, toolOutput: output });
    await resumeBrowserTakeoverContinuation({
      handoffId: 'H', browserSessionId: 'browser', chatSessionId: sessionId, messageId, variantId: 'A',
      blockId: 'tool', toolCallId: 'call', tabId: null, origin: null, title: null, snapshot: 'local fixture',
    }, adapter);
    event('stream_start');
    event('stream_error');
    expect(state().blocks.get('tool')).toMatchObject({
      status: 'success', toolOutput: { waiting_user: false, handback_resumed: true },
    });
    expect(state().blocks.get('a')?.error).toBe('old');
  });

  it('does not report success when the continuation callback has already been detached', async () => {
    const { state, variant } = setup();
    state().setContinueMessageCallback(null);
    const before = variant('A');
    await expect(state().continueMessage(messageId, 'A')).rejects.toThrow();
    expect(variant('A')).toBe(before);
    expect(ipc).not.toHaveBeenCalled();
  });

  it('does not retarget a different message or revive a removed version on a mismatched response', async () => {
    const { state } = setup();
    const other = state().getMessage('question');
    ipc.mockResolvedValueOnce('question');
    await expect(state().continueMessage(messageId, 'A')).rejects.toThrow();
    expect(state().getMessage('question')).toBe(other);
    expect(state().currentStreamingMessageId).toBeNull();
    expect(state().blocks.get('a')?.error).toBe('old');
    await expect(state().continueMessage(messageId, 'deleted')).rejects.toThrow();
    expect(ipc).toHaveBeenCalledTimes(1);
  });

  it('restores the prefix but leaves the new failure and keeps a sibling tool limit untouched', async () => {
    const { state, variant, event, content } = setup();
    const limit = { kind: 'tool_limit' as const, blockId: 'b', content: 'B-only', onContinue: null };
    state().setBlockingInteraction(limit);
    await state().continueMessage(messageId, 'A');
    event('stream_start');
    content('new');
    event('stream_error');
    expect(variant('A')).toMatchObject({ status: 'error', error: normalizeStreamTerminalError('interrupted') });
    expect(state().blocks.get('a')?.error).toBe('old');
    expect(state().blocks.get('new')?.content).toBe('tail');
    expect(state().pendingBlockingInteraction).toEqual(limit);
    expect(state().getMessage(messageId)?._meta?.terminalError).toBe('B-only');
  });

  it('rejects late blocks belonging to another message, prior prefix or sibling before routing', async () => {
    const { state, adapter, event, variant } = setup();
    const b = state().blocks.get('b');
    const question = state().blocks.get('q');
    await state().continueMessage(messageId, 'A');
    event('stream_start');
    for (const [mid, id, vid] of [['question', 'foreign', ''], [messageId, 'q', ''], [messageId, 'b', ''], [messageId, 'stale', 'B']]) {
      adapter.handleBlockEvent({ type: 'content', phase: 'start', messageId: mid, blockId: id, variantId: vid || undefined });
      adapter.handleBlockEvent({ type: 'content', phase: 'chunk', blockId: id, variantId: vid || undefined, chunk: 'stale' });
      adapter.handleBlockEvent({ type: 'content', phase: 'end', blockId: id, variantId: vid || undefined });
    }
    expect(state().blocks.get('q')).toEqual(question);
    expect(state().blocks.get('b')).toEqual(b);
    expect(state().blocks.has('foreign')).toBe(false);
    expect(state().blocks.has('stale')).toBe(false);
    expect(variant('A').blockIds).toEqual(['a', 'tool', 'shared']);
  });

  it.each(['q', 'b'])('does not replace a preparing tool %s from a different answer with a reused call id', async id => {
    const { state, adapter, event, variant } = setup();
    state().updateBlock(id, { isPreparing: true, toolCallId: 'same' });
    const previous = state().blocks.get(id);
    await state().continueMessage(messageId, 'A');
    event('stream_start');
    adapter.handleBlockEvent({ type: 'tool_call', phase: 'start', messageId, blockId: 'actual',
      payload: { toolName: 'lookup', toolInput: {}, toolCallId: 'same' } });
    adapter.handleBlockEvent({ type: 'tool_call', phase: 'end', blockId: 'actual', result: { result: { ok: true } } });
    event('stream_complete');
    adapter.forceSettlePendingStreamCompletion();
    expect(state().blocks.get(id)).toEqual(previous);
    expect(variant('A').blockIds).toContain('actual');
    expect(state().blocks.get('actual')?.messageId).toBe(messageId);
  });

  it('does not attach a peer continuation broadcast to a historical reply in an idle window', () => {
    const { state, content, event } = setup();
    const previous = state().getMessage(messageId);
    event('stream_start');
    content('other-window');
    event('stream_complete');
    expect(state().sessionStatus).toBe('idle');
    expect(state().getMessage(messageId)).toEqual(previous);
    expect(state().blocks.has('other-window')).toBe(false);
  });

  it('rolls back an unsent request if its adapter is torn down during metadata loading', async () => {
    const { state, adapter, variant } = setup();
    const before = variant('A');
    adapter.ensureModelMetadataReady = async () => { adapter.setupGeneration++; };
    await state().continueMessage(messageId, 'A');
    expect(ipc).not.toHaveBeenCalled();
    expect(state().sessionStatus).toBe('idle');
    expect(variant('A')).toEqual(before);
    expect(state().blocks.get('a')?.error).toBe('old');
  });

  it('does not dispatch after the target is deleted from another window during setup', async () => {
    const { state, adapter, variant } = setup();
    adapter.ensureModelMetadataReady = async () => { state().handleVariantDeleted(messageId, 'A', 'B'); };
    await expect(state().continueMessage(messageId, 'A')).rejects.toThrow();
    expect(ipc).not.toHaveBeenCalled();
    expect(variant('A')).toBeUndefined();
    expect(variant('B').status).toBe('cancelled');
    expect(state().blocks.has('a')).toBe(false);
    expect(state().sessionStatus).toBe('idle');
  });

  it('preserves an unrelated approval and historical tool failure while the new tool runs', async () => {
    const { state, event, adapter, variant } = setup();
    state().updateBlock('tool', { aborted: true });
    const prior = state().blocks.get('tool');
    const approval = { kind: 'tool_approval' as const, toolCallId: 'sibling', toolName: 'lookup', arguments: {},
      sensitivity: 'low' as const, description: 'read', timeoutSeconds: 10 };
    state().setBlockingInteraction(approval);
    await state().continueMessage(messageId, 'A');
    event('stream_start');
    const payload = { toolName: 'lookup', toolInput: { query: 'sample' }, toolCallId: 'run' };
    adapter.handleBlockEvent({ type: 'tool_call_preparing', phase: 'start', messageId, blockId: 'placeholder', payload });
    adapter.handleBlockEvent({ type: 'tool_call', phase: 'start', messageId, blockId: 'real', payload });
    adapter.handleBlockEvent({ type: 'tool_call', phase: 'end', blockId: 'real', result: { result: { ok: true } } });
    event('stream_complete');
    adapter.forceSettlePendingStreamCompletion();
    expect(variant('A').blockIds).toEqual(['a', 'tool', 'shared', 'real']);
    expect(state().blocks.has('placeholder')).toBe(false);
    expect(state().blocks.get('tool')).toEqual(prior);
    expect(state().pendingBlockingInteraction).toEqual(approval);
  });

  it('does not accept an obsolete tool-limit callback after its owner disappears', async () => {
    const { state, store, adapter } = setup();
    store.setState({ sessionStatus: 'streaming', currentStreamingMessageId: messageId });
    adapter.handleBlockEvent({ type: 'variant_start', phase: 'start', messageId, variantId: 'D', modelId: 'delta' });
    adapter.handleBlockEvent({ type: 'tool_limit', phase: 'start', variantId: 'D', messageId, blockId: 'obsolete' });
    state().completeStream('success');
    const interaction = state().pendingBlockingInteraction;
    if (interaction?.kind !== 'tool_limit') throw new Error('expected tool limit');
    state().handleVariantDeleted(messageId, 'D', 'B');
    await interaction.onContinue?.();
    expect(ipc).not.toHaveBeenCalled();
    expect(state().getActiveVariant(messageId)?.status).toBe('cancelled');
  });

  it('releases a superseded continuation on a full restore so the next stream can start', async () => {
    const { state, adapter } = setup();
    await state().continueMessage(messageId, 'A');
    state().restoreFromBackend({
      session: { id: sessionId, mode: 'chat', persistStatus: 'active', createdAt: '2026-01-02', updatedAt: '2026-01-02' },
      messages: [], blocks: [],
    });
    expect(state().sessionStatus).toBe('idle');
    adapter.clearStreamExpectation();
    adapter.handleSessionEvent({ eventType: 'stream_start', sessionId, messageId: 'next', timestamp: Date.now(), streamGeneration: 2 });
    expect(state().currentStreamingMessageId).toBe('next');
    adapter.handleBlockEvent({ type: 'content', phase: 'start', blockId: 'next-body', messageId: 'next' });
    expect(state().getMessage('next')?.blockIds).toEqual(['next-body']);
  });
});
