import { describe, expect, it, vi, beforeEach } from 'vitest';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));
vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));
vi.mock('../../../../adapters/errors/adapterErrorChannel', () => ({
  reportAdapterError: vi.fn(),
}));
vi.mock('../../../middleware/eventBridge', () => ({
  resetBridgeState: vi.fn(),
}));

import { createToolApprovalSlice } from '../toolApprovalSlice';
import { continueMessage as adapterContinueMessage } from '../../../../adapters/tauri/messageOperations';

describe('toolApprovalSlice & messageOperations continueMessage rollback and race safety', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rolls back cleared stoppedByUser, variant status, and block.aborted when continueCallback throws', async () => {
    let state: Record<string, any> = {
      sessionId: 'sess_1',
      sessionStatus: 'idle',
      pendingBlockingInteraction: null,
      pendingApprovalRequest: null,
      inputValue: 'draft text',
      inputValueDirty: true,
      messageOrder: ['msg_1'],
      messageMap: new Map([
        [
          'msg_1',
          {
            id: 'msg_1',
            role: 'assistant',
            blockIds: ['blk_1'],
            activeVariantId: 'var_1',
            variants: [{ id: 'var_1', status: 'cancelled' }],
            _meta: { stoppedByUser: true },
          },
        ],
      ]),
      blocks: new Map([['blk_1', { id: 'blk_1', type: 'text', aborted: true }]]),
      _continueMessageCallback: vi.fn().mockRejectedValue(new Error('network failure')),
      sendMessage: vi.fn(),
    };

    const set = (patch: Record<string, unknown>) => {
      state = { ...state, ...patch };
    };
    const get = () => state as never;

    const slice = createToolApprovalSlice(set as never, get);
    await expect(slice.continueMessage('msg_1', 'var_1')).rejects.toThrow('network failure');

    const msg = state.messageMap.get('msg_1');
    expect(msg._meta?.stoppedByUser).toBe(true);
    expect(msg.variants[0].status).toBe('cancelled');
    expect(state.blocks.get('blk_1')?.aborted).toBe(true);
  });

  it('messageOperations.continueMessage re-reads latest store state after async import and rolls back on invoke failure', async () => {
    let state: Record<string, any> = {
      sessionStatus: 'idle',
      chatParams: { modelId: 'gpt-5', selectedMcpServers: [] },
      messageMap: new Map([
        [
          'msg_2',
          {
            id: 'msg_2',
            role: 'assistant',
            blockIds: ['blk_2'],
            _meta: { stoppedByUser: true },
          },
        ],
      ]),
      blocks: new Map([['blk_2', { id: 'blk_2', type: 'text', aborted: true }]]),
    };

    const storeApi = {
      getState: () => state,
      setState: (patch: Record<string, unknown>) => {
        state = { ...state, ...patch };
      },
    };

    // Simulate a concurrent store update arriving while invoke/import executes
    invokeMock.mockImplementationOnce(async () => {
      const nextMsgs = new Map(state.messageMap);
      nextMsgs.set('msg_concurrent', { id: 'msg_concurrent', role: 'user', blockIds: [] });
      state = { ...state, messageMap: nextMsgs };
      throw new Error('backend continue failed');
    });

    const host = {
      sessionId: 'sess_2',
      storeApi,
      store: {
        setCurrentStreamingMessage: vi.fn(),
        completeStream: vi.fn(),
      },
      getCurrentState: () => state,
      beginStreamExpectation: vi.fn(),
      clearStreamExpectation: vi.fn(),
      setStreamExpectationMessageId: vi.fn(),
      ensureModelMetadataReady: vi.fn(async () => {}),
      applyOriginalReplaySkillState: vi.fn((_id, opts) => opts),
      buildSendOptions: vi.fn(async () => ({})),
      applyRuntimeModelSelection: vi.fn(async () => {}),
      getErrorStoreApi: () => storeApi,
    };

    await expect(adapterContinueMessage(host as never, 'msg_2')).rejects.toThrow('backend continue failed');

    // Concurrent message was NOT clobbered and stoppedByUser/aborted were rolled back
    expect(state.messageMap.has('msg_concurrent')).toBe(true);
    expect(state.messageMap.get('msg_2')._meta?.stoppedByUser).toBe(true);
    expect(state.blocks.get('blk_2')?.aborted).toBe(true);
  });
});
