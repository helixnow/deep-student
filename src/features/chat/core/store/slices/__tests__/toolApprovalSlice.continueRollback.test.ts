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

  it('toolApprovalSlice clears and rolls back terminalError, error variant, and errored content/thinking blocks while preserving tool errors', async () => {
    let observedDuringContinue: {
      terminalError: unknown;
      variantStatus: unknown;
      variantError: unknown;
      contentBlock: any;
      thinkingBlock: any;
      toolBlock: any;
    } | null = null;

    let state: Record<string, any> = {
      sessionId: 'sess_err',
      sessionStatus: 'idle',
      pendingBlockingInteraction: null,
      pendingApprovalRequest: null,
      inputValue: '',
      inputValueDirty: false,
      messageOrder: ['msg_err'],
      messageMap: new Map([
        [
          'msg_err',
          {
            id: 'msg_err',
            role: 'assistant',
            blockIds: ['blk_tool', 'blk_think', 'blk_content'],
            activeVariantId: 'var_err',
            variants: [{ id: 'var_err', status: 'error', error: 'socket closed' }],
            _meta: { terminalError: 'upstream TCP reset' },
          },
        ],
      ]),
      blocks: new Map([
        ['blk_tool', { id: 'blk_tool', type: 'mcp_tool', status: 'error', error: 'tool failed earlier' }],
        ['blk_think', { id: 'blk_think', type: 'thinking', status: 'error', error: 'thinking interrupted', content: 'step 1' }],
        ['blk_content', { id: 'blk_content', type: 'content', status: 'error', error: 'upstream TCP reset', content: 'partial' }],
      ]),
      _continueMessageCallback: vi.fn().mockImplementation(async () => {
        const msg = state.messageMap.get('msg_err');
        observedDuringContinue = {
          terminalError: msg._meta?.terminalError,
          variantStatus: msg.variants[0].status,
          variantError: msg.variants[0].error,
          contentBlock: state.blocks.get('blk_content'),
          thinkingBlock: state.blocks.get('blk_think'),
          toolBlock: state.blocks.get('blk_tool'),
        };
        throw new Error('continue failed');
      }),
      sendMessage: vi.fn(),
    };

    const set = (patch: Record<string, unknown>) => {
      state = { ...state, ...patch };
    };
    const get = () => state as never;

    const slice = createToolApprovalSlice(set as never, get);
    await expect(slice.continueMessage('msg_err', 'var_err')).rejects.toThrow('continue failed');

    expect(observedDuringContinue).toEqual({
      terminalError: undefined,
      variantStatus: 'success',
      variantError: undefined,
      contentBlock: { id: 'blk_content', type: 'content', status: 'success', content: 'partial' },
      thinkingBlock: { id: 'blk_think', type: 'thinking', status: 'success', content: 'step 1' },
      toolBlock: { id: 'blk_tool', type: 'mcp_tool', status: 'error', error: 'tool failed earlier' },
    });

    const restoredMsg = state.messageMap.get('msg_err');
    expect(restoredMsg._meta?.terminalError).toBe('upstream TCP reset');
    expect(restoredMsg.variants[0]).toEqual({ id: 'var_err', status: 'error', error: 'socket closed' });
    expect(state.blocks.get('blk_content')).toEqual({
      id: 'blk_content',
      type: 'content',
      status: 'error',
      error: 'upstream TCP reset',
      content: 'partial',
    });
    expect(state.blocks.get('blk_think')).toEqual({
      id: 'blk_think',
      type: 'thinking',
      status: 'error',
      error: 'thinking interrupted',
      content: 'step 1',
    });
    expect(state.blocks.get('blk_tool')).toEqual({
      id: 'blk_tool',
      type: 'mcp_tool',
      status: 'error',
      error: 'tool failed earlier',
    });
  });

  it('messageOperations.continueMessage clears and rolls back terminalError, error variant, and errored content blocks on failure', async () => {
    let observedBeforeInvoke: {
      terminalError: unknown;
      variantStatus: unknown;
      contentStatus: unknown;
      contentError: unknown;
      toolStatus: unknown;
    } | null = null;

    let state: Record<string, any> = {
      sessionStatus: 'idle',
      chatParams: { modelId: 'gpt-5', selectedMcpServers: [] },
      messageMap: new Map([
        [
          'msg_3',
          {
            id: 'msg_3',
            role: 'assistant',
            blockIds: ['blk_tool_3', 'blk_content_3'],
            activeVariantId: 'var_3',
            variants: [{ id: 'var_3', status: 'error', error: 'stream dropped' }],
            _meta: { terminalError: 'ECONNRESET' },
          },
        ],
      ]),
      blocks: new Map([
        ['blk_tool_3', { id: 'blk_tool_3', type: 'mcp_tool', status: 'error', error: 'recovered tool err' }],
        ['blk_content_3', { id: 'blk_content_3', type: 'content', status: 'error', error: 'ECONNRESET', content: 'half answer' }],
      ]),
    };

    const storeApi = {
      getState: () => state,
      setState: (patch: Record<string, unknown>) => {
        state = { ...state, ...patch };
      },
    };

    invokeMock.mockImplementationOnce(async () => {
      const msg = state.messageMap.get('msg_3');
      observedBeforeInvoke = {
        terminalError: msg._meta?.terminalError,
        variantStatus: msg.variants[0].status,
        contentStatus: state.blocks.get('blk_content_3')?.status,
        contentError: state.blocks.get('blk_content_3')?.error,
        toolStatus: state.blocks.get('blk_tool_3')?.status,
      };
      throw new Error('backend continue failed');
    });

    const host = {
      sessionId: 'sess_3',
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

    await expect(adapterContinueMessage(host as never, 'msg_3', 'var_3')).rejects.toThrow('backend continue failed');

    expect(observedBeforeInvoke).toEqual({
      terminalError: undefined,
      variantStatus: 'success',
      contentStatus: 'success',
      contentError: undefined,
      toolStatus: 'error',
    });

    const restored = state.messageMap.get('msg_3');
    expect(restored._meta?.terminalError).toBe('ECONNRESET');
    expect(restored.variants[0]).toEqual({ id: 'var_3', status: 'error', error: 'stream dropped' });
    expect(state.blocks.get('blk_content_3')).toEqual({
      id: 'blk_content_3',
      type: 'content',
      status: 'error',
      error: 'ECONNRESET',
      content: 'half answer',
    });
    expect(state.blocks.get('blk_tool_3')?.status).toBe('error');
  });
});
