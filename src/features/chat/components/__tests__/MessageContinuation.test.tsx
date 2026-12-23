import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import i18n from '@/i18n';
import { ContainerSizeProvider } from '@/hooks/useBreakpoint';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { ChatV2TauriAdapter } from '../../adapters/TauriAdapter';
import type { TauriAdapterHost } from '../../adapters/tauri/adapterHost';
import { createChatStore } from '../../core/store/createChatStore';
import { EVENT_BRIDGE_GAP_TIMEOUT_MS } from '../../core/constants';
import { autoSave, streamingBlockSaver } from '../../core/middleware/autoSave';
import { chunkBuffer } from '../../core/middleware/chunkBuffer';
import { resetBridgeState } from '../../core/middleware/eventBridge';
import '../../plugins/blocks/content';
import '../../plugins/events/content';
import { MessageItem } from '../MessageItem';

// The shared component-test translator always resolves Chinese strings.
vi.mock('react-i18next', async original => ({
  ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: i18n.t, i18n }),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/components/ui/ProviderIcon', () => ({ ProviderIcon: () => null }));
vi.mock('../message/MemoryKernelAttributionPill', () => ({ MemoryKernelAttributionPill: () => null }));

const sessionId = 'sess_resume_ui';
const messageId = 'msg_resume_ui';

afterEach(() => {
  vi.resetAllMocks();
  chunkBuffer.flushAndCleanupSession(sessionId);
  autoSave.cleanup(sessionId);
  streamingBlockSaver.cleanup(sessionId);
  resetBridgeState(sessionId);
});

function openReply() {
  const store = createChatStore(sessionId);
  const state = store.getState;
  state().restoreFromBackend({
    session: { id: sessionId, mode: 'chat', persistStatus: 'active', createdAt: '2026-01-01', updatedAt: '2026-01-01' },
    messages: [{ id: messageId, sessionId, role: 'assistant', timestamp: 2, blockIds: [] }],
    blocks: [],
  });
  store.setState({ sessionStatus: 'streaming', currentStreamingMessageId: messageId });
  const adapter = new ChatV2TauriAdapter(sessionId, state(), store) as unknown as TauriAdapterHost;
  const lifecycle = { sessionId, messageId, timestamp: Date.now(), streamGeneration: 1 };
  const block = { type: 'content', blockId: 'tail', messageId } as const;
  adapter.handleSessionEvent({ ...lifecycle, eventType: 'stream_start' });
  return { state, adapter, block, lifecycle, store };
}

function startReply() {
  const { state, adapter, block, lifecycle } = openReply();
  adapter.handleBlockEvent({ ...block, phase: 'start', sequenceId: 0 });
  adapter.handleBlockEvent({ ...block, phase: 'chunk', sequenceId: 1, chunk: 'A' });
  return { state, adapter, block, lifecycle };
}

it('rejects stale packets before they can reserve the next token sequence', () => {
  const { state, adapter, block, lifecycle, store } = openReply();
  const old = 'previous';
  const message = { ...state().messageMap.get(messageId)!, id: old, blockIds: ['original'] };
  store.setState({
    messageMap: new Map(state().messageMap).set(old, message),
    blocks: new Map(state().blocks).set('original', { id: 'original', messageId: old, type: 'content', status: 'success', content: 'old' }),
  });
  adapter.handleBlockEvent({ ...block, phase: 'start', sequenceId: 12 });
  adapter.handleBlockEvent({ ...block, sessionId: 'other', phase: 'chunk', sequenceId: 13, chunk: 'wrong session' });
  adapter.handleBlockEvent({ ...block, messageId: 'outside_history_window', blockId: 'orphan', phase: 'start', sequenceId: 13 });
  adapter.handleBlockEvent({ ...block, messageId: old, blockId: 'late', phase: 'start', sequenceId: 13 });
  adapter.handleBlockEvent({ type: 'content', blockId: 'original', phase: 'chunk', sequenceId: 13, chunk: 'wrong owner' });
  adapter.handleBlockEvent({ ...block, phase: 'chunk', sequenceId: 13, chunk: 'new' });
  expect(state().blocks.get('tail')?.content).toBe('new');
  expect(state().messageMap.has('outside_history_window')).toBe(false);
  adapter.handleSessionEvent({ ...lifecycle, eventType: 'stream_complete', lastBlockSequenceId: 13 });
  adapter.forceSettlePendingStreamCompletion();
  expect(state().blocks.get('original')?.content).toBe('old');
  expect(state().messageMap.get(old)?.blockIds).toEqual(['original']);
});

it('drops an old variant generation before it can consume the current sequence', () => {
  const { state, adapter, block, lifecycle } = openReply();
  state().handleVariantStart({ type: 'variant_start', modelId: 'a', variantId: 'a', messageId });
  const data = { ...block, variantId: 'a', streamGeneration: lifecycle.streamGeneration };
  adapter.handleBlockEvent({ ...data, phase: 'start', sequenceId: 0 });
  adapter.handleBlockEvent({ ...data, phase: 'chunk', streamGeneration: 0, sequenceId: 1, chunk: 'old' });
  adapter.handleBlockEvent({ ...data, phase: 'chunk', sequenceId: 1, chunk: 'new' });
  expect(state().blocks.get('tail')?.content).toBe('new');
  adapter.handleSessionEvent({ ...lifecycle, eventType: 'stream_complete', lastBlockSequenceId: 1 });
  adapter.forceSettlePendingStreamCompletion();
});

it.each([false, true])('keeps late starts in wire order while streaming and after completion (parallel=%s)', parallel => {
  const { state, adapter, block, lifecycle } = openReply();
  if (parallel) {
    for (const id of ['a', 'b']) state().handleVariantStart({ type: 'variant_start', modelId: id, variantId: id, messageId });
  }
  const send = (id: string, sequenceId: number, variantId?: string) => {
    const data = { ...block, blockId: id, variantId };
    adapter.handleBlockEvent({ ...data, phase: 'start', sequenceId });
    adapter.handleBlockEvent({ ...data, phase: 'chunk', sequenceId: sequenceId + 1, chunk: id });
    adapter.handleBlockEvent({ ...data, phase: 'end', sequenceId: sequenceId + 2 });
  };
  send('second', 15, parallel ? 'a' : undefined);
  if (parallel) send('other', 18, 'b');
  send('first', 12, parallel ? 'a' : undefined);
  const verifyOrder = () => {
    const message = state().messageMap.get(messageId)!;
    if (parallel) {
      expect(message.variants?.find(v => v.id === 'a')?.blockIds).toEqual(['first', 'second']);
      expect(message.variants?.find(v => v.id === 'b')?.blockIds).toEqual(['other']);
    } else {
      expect(message.blockIds).toEqual(['first', 'second']);
    }
  };
  verifyOrder();
  adapter.handleSessionEvent({ ...lifecycle, eventType: 'stream_complete', lastBlockSequenceId: parallel ? 20 : 17 });
  adapter.forceSettlePendingStreamCompletion();
  verifyOrder();
});

it('restores an earlier cancelled block in its saved position without activating it', async () => {
  const { state, adapter, lifecycle } = startReply();
  vi.mocked(invoke).mockImplementation(async command => {
    if (command === 'chat_v2_load_messages_page') return {
      messages: [{ id: messageId, sessionId, role: 'assistant', timestamp: 2, blockIds: ['first', 'tail'] }],
      blocks: [
        { id: 'first', messageId, type: 'content', status: 'success', content: 'before' },
        { id: 'tail', messageId, type: 'content', status: 'success', content: 'A' },
      ],
    };
  });
  adapter.handleSessionEvent({ ...lifecycle, eventType: 'stream_cancelled' });
  await waitFor(() => expect(state().messageMap.get(messageId)?.blockIds).toEqual(['first', 'tail']));
  expect(state().activeBlockIds.size).toBe(0);
  expect(state().sessionStatus).toBe('idle');
});

it.each(['cancelled', 'error'] as const)(
  'recovers a missing %s variant end even when both answers arrived in full', async status => {
    const { state, adapter, block, lifecycle } = openReply();
    for (const [index, id] of ['a', 'b'].entries()) {
      state().handleVariantStart({ type: 'variant_start', modelId: id, variantId: id, messageId });
      const data = { ...block, blockId: id, variantId: id };
      adapter.handleBlockEvent({ ...data, phase: 'start', sequenceId: 3 * index });
      adapter.handleBlockEvent({ ...data, phase: 'chunk', sequenceId: 3 * index + 1, chunk: id });
      adapter.handleBlockEvent({ ...data, phase: 'end', sequenceId: 3 * index + 2 });
    }
    const variants = state().messageMap.get(messageId)!.variants!.map(v => ({
      ...v, status: v.id === 'a' ? 'success' : status, blockIds: [v.id],
      error: v.id === 'b' && status === 'error' ? 'network failure' : undefined,
    }));
    vi.mocked(invoke).mockImplementation(async command => {
      if (command === 'chat_v2_load_messages_page') return {
        messages: [{ id: messageId, sessionId, role: 'assistant', timestamp: 2, variants, blockIds: ['a', 'b'] }],
        blocks: variants.map(v => ({
          id: v.id, messageId, type: 'content', content: v.id,
          status: v.status === 'error' ? 'error' : 'success', error: v.error,
        })),
      };
    });
    adapter.handleSessionEvent({ ...lifecycle, eventType: 'stream_complete', lastBlockSequenceId: 7 });
    adapter.forceSettlePendingStreamCompletion();
    await waitFor(() => expect(state().messageMap.get(messageId)?.variants?.map(v => v.status)).toEqual(['success', status]));
    expect(state().blocks.get('a')).toMatchObject({ content: 'a', status: 'success' });
    expect(state().blocks.get('a')?.aborted).not.toBe(true);
    expect(Boolean(state().blocks.get('b')?.aborted)).toBe(status === 'cancelled');
    if (status === 'error') expect(state().messageMap.get(messageId)?.variants?.[1].error).toBe('network failure');
  },
);

it.each(['stream_cancelled', 'stream_complete', 'stream_error'] as const)(
  'recovers missing parallel blocks on %s without moving them into the shared reply', async eventType => {
    const { state, adapter, block, lifecycle } = openReply();
    for (const id of ['a', 'b']) state().handleVariantStart({ type: 'variant_start', modelId: id, variantId: id, messageId });
    const data = { ...block, variantId: 'a' };
    adapter.handleBlockEvent({ ...data, phase: 'start', sequenceId: 0 });
    adapter.handleBlockEvent({ ...data, phase: 'chunk', sequenceId: 1, chunk: 'A' });
    adapter.handleBlockEvent({ ...data, phase: 'chunk', sequenceId: 3, chunk: 'C' });
    const status = eventType === 'stream_cancelled' ? 'cancelled' : eventType === 'stream_error' ? 'error' : 'success';
    const variants = state().messageMap.get(messageId)!.variants!.map(v => ({
      ...v, status, blockIds: v.id === 'a' ? ['first', 'tail'] : [],
    }));
    vi.mocked(invoke).mockImplementation(async command => {
      if (command === 'chat_v2_load_messages_page') return {
        messages: [{ id: messageId, sessionId, role: 'assistant', timestamp: 2, variants, blockIds: ['first', 'tail'] }],
        blocks: [
          { id: 'first', messageId, type: 'content', status: 'success', content: 'before' },
          { id: 'tail', messageId, type: 'content', status: 'success', content: 'ABC' },
        ],
      };
    });
    adapter.handleSessionEvent({ ...lifecycle, eventType, lastBlockSequenceId: 3 });
    if (eventType === 'stream_complete') adapter.forceSettlePendingStreamCompletion();
    await waitFor(() => expect(state().blocks.get('tail')?.content).toBe('ABC'));
    const msg = state().messageMap.get(messageId)!;
    expect(msg.blockIds).toEqual([]);
    expect(msg.variants?.map(v => v.blockIds)).toEqual([['first', 'tail'], []]);
    expect(state().activeBlockIds.size).toBe(0);
    expect(Boolean(state().blocks.get('tail')?.aborted)).toBe(status === 'cancelled');
  },
);

it.each(['stream_error', 'stream_cancelled'] as const)('preserves the buffered tail on %s even with a sequence gap', eventType => {
  const { state, adapter, block, lifecycle } = startReply();
  adapter.handleBlockEvent({ ...block, phase: 'chunk', sequenceId: 2, chunk: 'B' });
  adapter.handleBlockEvent({ ...block, phase: 'chunk', sequenceId: 4, chunk: 'D' });
  expect(state().blocks.get('tail')?.content).toBe('A');
  adapter.handleSessionEvent({ ...lifecycle, eventType, error: eventType === 'stream_error' ? 'offline' : undefined });
  expect(state().blocks.get('tail')?.content).toBe('ABD');
  expect(state().sessionStatus).toBe('idle');
});

it.each([
  ['stream_error', false],
  ['stream_complete', false],
  ['stream_cancelled', false],
  ['stream_error', true],
  ['stream_complete', true],
  ['stream_cancelled', true],
] as const)('recovers missing text on %s (gap already timed out: %s)', async (eventType, timedOut) => {
  const { state, adapter, block, lifecycle } = startReply();
  vi.mocked(invoke).mockImplementation(async command => {
    if (command === 'chat_v2_load_messages_page') return {
      messages: [{ id: messageId, sessionId, role: 'assistant', timestamp: 2, blockIds: ['tail'],
        ...(eventType === 'stream_cancelled' ? { _meta: { stoppedByUser: true } } : {}) }],
      blocks: [{ id: 'tail', messageId, type: 'content', status: 'success', content: 'ABC' }],
    };
  });
  if (timedOut) vi.useFakeTimers();
  try {
    adapter.handleBlockEvent({ ...block, phase: 'chunk', sequenceId: 3, chunk: 'C' });
    if (timedOut) vi.advanceTimersByTime(EVENT_BRIDGE_GAP_TIMEOUT_MS);
  } finally {
    if (timedOut) vi.useRealTimers();
  }
  adapter.handleSessionEvent({ ...lifecycle, eventType, lastBlockSequenceId: 3, error: eventType === 'stream_error' ? 'offline' : undefined });
  if (eventType === 'stream_complete') adapter.forceSettlePendingStreamCompletion();
  expect(state().blocks.get('tail')?.content).toBe('AC');
  await waitFor(() => expect(state().blocks.get('tail')?.content).toBe('ABC'));
  if (eventType === 'stream_cancelled') expect(state().blocks.get('tail')?.aborted).toBe(true);
  expect(state().sessionStatus).toBe('idle');
});

it.each([360, 430, 844, 1024])('continues the card with the tool limit through the live adapter at %dpx', async width => {
  const english = width === 430 || width === 1024;
  await i18n.changeLanguage(english ? 'en-US' : 'zh-CN');
  const label = english ? 'Continue' : '继续执行';
  const store = createChatStore(sessionId);
  const state = store.getState;
  state().restoreFromBackend({
    session: { id: sessionId, mode: 'chat', persistStatus: 'active', createdAt: '2026-01-01', updatedAt: '2026-01-01' },
    messages: [{
      id: messageId, sessionId, role: 'assistant', timestamp: 2, blockIds: ['two'], activeVariantId: 'b',
      variants: [
        { id: 'a', modelId: 'Alpha', createdAt: 1, status: 'success', blockIds: ['one', 'limit'] },
        { id: 'b', modelId: 'Beta', createdAt: 2, status: 'cancelled', blockIds: ['two'] },
      ],
    }],
    blocks: [
      { id: 'one', messageId, type: 'content', status: 'success', content: '第一路 First answer' },
      { id: 'limit', messageId, type: 'tool_limit', status: 'success', content: 'limit' },
      { id: 'two', messageId, type: 'content', status: 'success', content: '第二路 Stopped answer' },
    ],
  });
  state().updateBlock('two', { aborted: true });
  const adapter = new ChatV2TauriAdapter(sessionId, state(), store) as unknown as TauriAdapterHost;
  adapter.ensureModelMetadataReady = vi.fn(async () => {});
  adapter.buildSendOptions = vi.fn(async () => ({ modelId: 'Alpha' }));
  adapter.applyRuntimeModelSelection = vi.fn().mockResolvedValue({});
  state().setContinueMessageCallback((...args) => adapter.continueMessage(...args));
  const requests: Array<{ streamRequestId?: string }> = [];
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === 'chat_v2_continue_message') {
      requests.push(args as { streamRequestId?: string });
      if (requests.length === 1) throw new Error('offline');
      return messageId;
    }
  });
  render(<ContainerSizeProvider width={width}>
    <MessageItem store={store} messageId={messageId} isLatest />
  </ContainerSizeProvider>);
  const user = userEvent.setup();
  const button = () => screen.getByRole('button', { name: label });
  button().focus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(showGlobalNotification).toHaveBeenCalledTimes(1));
  expect(state().sessionStatus).toBe('idle');
  expect(state().getActiveVariant(messageId)).toMatchObject({ id: 'b', status: 'cancelled' });
  expect(state().blocks.get('two')?.aborted).toBe(true);
  if (width < 768) await user.pointer({ keys: '[TouchA]', target: button() });
  else await user.click(button());
  const request = { sessionId, messageId, variantId: 'a', streamRequestId: expect.any(String), options: { modelId: 'Alpha' } };
  await waitFor(() => expect(requests).toEqual([request, request]));
  expect(requests[1].streamRequestId).not.toBe(requests[0].streamRequestId);
  act(() => {
    adapter.handleSessionEvent({ sessionId, messageId, eventType: 'stream_start', timestamp: Date.now(), streamGeneration: 1 });
    adapter.handleBlockEvent({ type: 'content', phase: 'start', messageId, blockId: 'tail' });
    adapter.handleBlockEvent({ type: 'content', phase: 'chunk', blockId: 'tail', chunk: '继续' });
    expect(state().blocks.get('tail')?.content).toBe('继续');
    adapter.handleBlockEvent({ type: 'content', phase: 'chunk', blockId: 'tail', chunk: ' Continued here' });
    expect(state().blocks.get('tail')?.content).toBe('继续');
    adapter.handleBlockEvent({ type: 'content', phase: 'end', blockId: 'tail' });
    adapter.handleSessionEvent({ sessionId, messageId, eventType: 'stream_complete', timestamp: Date.now(), streamGeneration: 1 });
    adapter.forceSettlePendingStreamCompletion();
  });
  expect(state().getActiveVariant(messageId)).toMatchObject({ id: 'b', status: 'cancelled', blockIds: ['two'] });
  expect(state().blocks.get('two')?.aborted).toBe(true);
  expect(state().getVariants(messageId)[0].blockIds).toEqual(['one', 'limit', 'tail']);
  expect(await screen.findByText(/Continued here/)).toBeVisible();
  expect(screen.queryByRole('button', { name: label })).toBeNull();
});
