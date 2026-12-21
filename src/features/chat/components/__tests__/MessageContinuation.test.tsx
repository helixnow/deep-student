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
    adapter.handleBlockEvent({ type: 'content', phase: 'chunk', blockId: 'tail', chunk: '继续 Continued here' });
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
