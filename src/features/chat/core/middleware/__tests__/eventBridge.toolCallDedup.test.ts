/**
 * 工具调用时间线重复行回归测试
 *
 * 现象：同一 tool_call_id 在时间线出现两行——一行停在「准备中/执行中」（计时不停），
 * 另一行「已完成」，直到 stream_complete 才清理。
 *
 * 根因：eventBridge 的乱序缓冲回放 / gap 超时冲刷在同一份旧 store 快照上连续
 * 处理多个事件；同批内先创建的 preparing 占位块对 tool_call start 不可见，
 * start 另建执行块，占位块成为孤儿。另：handler 对同一 toolCallId 不幂等。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoreApi } from 'zustand';
import { createChatStore } from '../../store/createChatStore';
import type { ChatStore } from '../../types';
import type { Block } from '../../types/block';
import {
  clearBridgeState,
  clearEventContext,
  clearProcessedEventIds,
  flushOrphanTerminals,
  flushPendingBackendEvents,
  handleBackendEventWithSequence,
  registerBridgeStoreResolver,
  resetBridgeState,
  type BackendEvent,
} from '../eventBridge';
// 自注册 tool_call / tool_call_preparing / image_gen / retrieval / generative_ui handler
import '../../../plugins/events/toolCall';
import '../../../plugins/events/retrieval';
import '../../../plugins/events/generativeUI';

const MSG = 'msg_tool_dedup';

function blocksFor(store: StoreApi<ChatStore>, toolCallId: string): Block[] {
  return Array.from(store.getState().blocks.values()).filter((b) => b.toolCallId === toolCallId);
}

function preparingStart(seq: number, blockId: string, toolCallId: string, toolName = 'builtin-note_read'): BackendEvent {
  return {
    sequenceId: seq,
    type: 'tool_call_preparing',
    phase: 'start',
    messageId: MSG,
    blockId,
    payload: { toolCallId, toolName, status: 'preparing' },
  };
}

function preparingChunk(seq: number, blockId: string, chunk: string): BackendEvent {
  return { sequenceId: seq, type: 'tool_call_preparing', phase: 'chunk', blockId, chunk };
}

function toolStart(seq: number, blockId: string, toolCallId: string, toolName = 'builtin-note_read'): BackendEvent {
  return {
    sequenceId: seq,
    type: 'tool_call',
    phase: 'start',
    messageId: MSG,
    blockId,
    payload: { toolName, toolInput: { note_id: 'n1' }, toolCallId },
  };
}

function toolEnd(seq: number, blockId: string): BackendEvent {
  return {
    sequenceId: seq,
    type: 'tool_call',
    phase: 'end',
    blockId,
    result: { result: { ok: true }, durationMs: 1 },
  };
}

describe('eventBridge tool call dedup (one timeline row per tool_call_id)', () => {
  let sessionId: string;
  let store: StoreApi<ChatStore>;
  let unregister: () => void;
  let counter = 0;

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    sessionId = `sess_tool_dedup_${++counter}`;
    store = createChatStore(sessionId);
    store.setState({ currentStreamingMessageId: MSG } as Partial<ChatStore>);
    resetBridgeState(sessionId);
    unregister = registerBridgeStoreResolver(sessionId, () => store.getState());
  });

  afterEach(() => {
    unregister();
    clearProcessedEventIds(sessionId);
    clearEventContext(sessionId);
    clearBridgeState(sessionId);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('promotes the preparing block when preparing+start are replayed from the reorder buffer', () => {
    // seq0 打开流；seq1 迟到 → seq2..5 进入乱序缓冲；seq1 到达时整批回放
    handleBackendEventWithSequence(store.getState(), preparingStart(0, 'blk_prep_a', 'call_a', 'builtin-resource_list'));
    handleBackendEventWithSequence(store.getState(), preparingStart(2, 'blk_prep_x', 'call_x'));
    handleBackendEventWithSequence(store.getState(), preparingChunk(3, 'blk_prep_x', '{"note_id":'));
    handleBackendEventWithSequence(store.getState(), toolStart(4, 'blk_exec_x', 'call_x'));
    handleBackendEventWithSequence(store.getState(), toolEnd(5, 'blk_exec_x'));
    handleBackendEventWithSequence(store.getState(), preparingChunk(1, 'blk_prep_a', '{}'));

    const rows = blocksFor(store, 'call_x');
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe('blk_exec_x');
    expect(rows[0].isPreparing).toBe(false);
    expect(rows[0].status).toBe('success');
    const message = store.getState().messageMap.get(MSG)!;
    expect(message.blockIds.filter((id) => id === 'blk_prep_x')).toHaveLength(0);
    expect(message.blockIds.filter((id) => id === 'blk_exec_x')).toHaveLength(1);
  });

  it('promotes the preparing block when the gap timer flushes with a timer-time snapshot', () => {
    vi.useFakeTimers();
    handleBackendEventWithSequence(store.getState(), preparingStart(0, 'blk_prep_a', 'call_a', 'builtin-resource_list'));
    // seq1 永远丢失：后续事件全部缓冲，gap 定时器以「此刻」快照冲刷
    handleBackendEventWithSequence(store.getState(), preparingStart(2, 'blk_prep_x', 'call_x'));
    handleBackendEventWithSequence(store.getState(), toolStart(3, 'blk_exec_x', 'call_x'));
    handleBackendEventWithSequence(store.getState(), toolEnd(4, 'blk_exec_x'));
    vi.advanceTimersByTime(5000);

    const rows = blocksFor(store, 'call_x');
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe('blk_exec_x');
    expect(rows[0].isPreparing).toBe(false);
    expect(rows[0].status).toBe('success');
  });

  it('keeps a single placeholder when tool_call_preparing is delivered twice for one tool_call_id', () => {
    handleBackendEventWithSequence(store.getState(), preparingStart(0, 'blk_prep_1', 'call_x'));
    handleBackendEventWithSequence(store.getState(), preparingStart(1, 'blk_prep_2', 'call_x'));
    // 第二次 preparing 的 block_id 生效：后续预览 chunk 仍落在同一个占位块
    handleBackendEventWithSequence(store.getState(), preparingChunk(2, 'blk_prep_2', '{"a":1}'));

    let rows = blocksFor(store, 'call_x');
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe('blk_prep_2');
    expect(rows[0].content).toBe('{"a":1}');

    handleBackendEventWithSequence(store.getState(), toolStart(3, 'blk_exec_x', 'call_x'));
    handleBackendEventWithSequence(store.getState(), toolEnd(4, 'blk_exec_x'));

    rows = blocksFor(store, 'call_x');
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe('blk_exec_x');
    expect(rows[0].status).toBe('success');
    expect(store.getState().messageMap.get(MSG)!.blockIds).toEqual(['blk_exec_x']);
  });

  it('tool_call start removes leftover duplicate preparing blocks of the same tool_call_id', () => {
    const now = Date.now();
    const prep = (id: string): Block => ({
      id,
      type: 'mcp_tool',
      status: 'running',
      messageId: MSG,
      toolName: 'builtin-resource_list',
      toolCallId: 'call_dup',
      isPreparing: true,
      startedAt: now,
    });
    store.setState((s) => {
      const blocks = new Map(s.blocks);
      blocks.set('blk_p1', prep('blk_p1'));
      blocks.set('blk_p2', prep('blk_p2'));
      const messageMap = new Map(s.messageMap);
      messageMap.set(MSG, {
        id: MSG,
        role: 'assistant',
        blockIds: ['blk_p1', 'blk_p2'],
        timestamp: now,
      } as never);
      return { blocks, messageMap } as Partial<ChatStore>;
    });

    handleBackendEventWithSequence(store.getState(), toolStart(0, 'blk_exec', 'call_dup', 'builtin-resource_list'));
    handleBackendEventWithSequence(store.getState(), toolEnd(1, 'blk_exec'));

    const rows = blocksFor(store, 'call_dup');
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe('blk_exec');
    expect(rows[0].status).toBe('success');
    expect(store.getState().messageMap.get(MSG)!.blockIds).toEqual(['blk_exec']);
  });

  it('custom block starts (rag, generative_ui, image_gen) clean up matching tool_call_preparing block by toolCallId', () => {
    handleBackendEventWithSequence(
      store.getState(),
      preparingStart(0, 'blk_prep_rag', 'call_rag', 'rag_search'),
    );
    expect(store.getState().blocks.get('blk_prep_rag')?.isPreparing).toBe(true);

    handleBackendEventWithSequence(store.getState(), {
      type: 'rag',
      phase: 'start',
      messageId: MSG,
      blockId: 'blk_rag_exec',
      sequenceId: 1,
      payload: { toolCallId: 'call_rag', query: 'eigenvalue' },
    });
    expect(store.getState().blocks.has('blk_prep_rag')).toBe(false);
    expect(store.getState().blocks.get('blk_rag_exec')).toMatchObject({
      type: 'rag',
      status: 'running',
      isPreparing: false,
      toolCallId: 'call_rag',
    });

    handleBackendEventWithSequence(
      store.getState(),
      preparingStart(2, 'blk_prep_ui', 'call_ui', 'render_generative_ui'),
    );
    handleBackendEventWithSequence(store.getState(), {
      type: 'generative_ui',
      phase: 'start',
      messageId: MSG,
      blockId: 'blk_ui_exec',
      sequenceId: 3,
      payload: { toolCallId: 'call_ui', title: 'Demo' },
    });
    expect(store.getState().blocks.has('blk_prep_ui')).toBe(false);
    expect(store.getState().blocks.get('blk_ui_exec')).toMatchObject({
      type: 'generative_ui',
      isPreparing: false,
      toolCallId: 'call_ui',
    });

    handleBackendEventWithSequence(
      store.getState(),
      preparingStart(4, 'blk_prep_img', 'call_img', 'image_generate'),
    );
    handleBackendEventWithSequence(store.getState(), {
      type: 'image_gen',
      phase: 'start',
      messageId: MSG,
      blockId: 'blk_img_exec',
      sequenceId: 5,
      payload: { toolCallId: 'call_img', prompt: 'cat' },
    });
    expect(store.getState().blocks.has('blk_prep_img')).toBe(false);
    expect(store.getState().blocks.get('blk_img_exec')).toMatchObject({
      type: 'image_gen',
      status: 'running',
      isPreparing: false,
      toolCallId: 'call_img',
    });
  });

  it('handles tool_call_preparing end and error terminal events', () => {
    handleBackendEventWithSequence(
      store.getState(),
      preparingStart(0, 'blk_prep_drop', 'call_drop', 'note_read'),
    );
    handleBackendEventWithSequence(store.getState(), {
      type: 'tool_call_preparing',
      phase: 'end',
      messageId: MSG,
      blockId: 'blk_prep_drop',
      sequenceId: 1,
    });
    expect(store.getState().blocks.has('blk_prep_drop')).toBe(false);

    handleBackendEventWithSequence(
      store.getState(),
      preparingStart(2, 'blk_prep_fail', 'call_fail', 'note_read'),
    );
    handleBackendEventWithSequence(store.getState(), {
      type: 'tool_call_preparing',
      phase: 'error',
      messageId: MSG,
      blockId: 'blk_prep_fail',
      sequenceId: 3,
      error: 'stream aborted',
    });
    expect(store.getState().blocks.get('blk_prep_fail')).toMatchObject({
      isPreparing: false,
      status: 'error',
      error: 'stream aborted',
    });
  });

  function send(event: BackendEvent) {
    handleBackendEventWithSequence(store.getState(), event);
  }

  it('keeps identical call ids in parallel variants independent through reversed promotion', () => {
    send({ ...preparingStart(0, 'pa', 'shared'), variantId: 'A' });
    send({ ...preparingStart(1, 'pb', 'shared'), variantId: 'B' });
    send({ ...preparingChunk(2, 'pa', 'left'), variantId: 'A' });
    send({ ...preparingChunk(3, 'pb', 'right'), variantId: 'B' });
    send({ ...toolStart(4, 'b', 'shared'), variantId: 'B' });
    expect(store.getState().blocks.get('pa')).toMatchObject({ content: 'left', isPreparing: true });
    send({ ...toolStart(5, 'a', 'shared'), variantId: 'A', type: 'rag' });
    send({ ...toolEnd(6, 'a'), variantId: 'A', type: 'rag' });
    send({ ...toolEnd(7, 'b'), variantId: 'B', phase: 'error', error: 'offline' });

    const message = store.getState().messageMap.get(MSG)!;
    expect(message.blockIds).toEqual([]);
    expect(message.variants?.map(v => [v.id, v.blockIds])).toEqual([['A', ['a']], ['B', ['b']]]);
    expect(store.getState().blocks.get('a')).toMatchObject({ type: 'rag', status: 'success' });
    expect(store.getState().blocks.get('b')).toMatchObject({ status: 'error', error: 'offline' });
    expect(store.getState().activeBlockIds.size).toBe(0);
  });

  it('ignores overtaken preparation starts only in the variant that already executed', () => {
    send({ ...toolStart(3, 'exec-b', 'shared'), variantId: 'B' });
    send({ ...toolEnd(4, 'exec-b'), variantId: 'B' });
    send({ ...preparingStart(1, 'prep-a', 'shared'), variantId: 'A' });
    send({ ...preparingStart(2, 'prep-b', 'shared'), variantId: 'B' });
    expect(store.getState().blocks.get('exec-b')?.status).toBe('success');
    expect(store.getState().blocks.has('prep-b')).toBe(false);
    expect(store.getState().blocks.get('prep-a')?.isPreparing).toBe(true);
    expect([...store.getState().activeBlockIds]).toEqual(['prep-a']);
  });

  it('never promotes a matching placeholder from an earlier answer', () => {
    send(preparingStart(0, 'prior', 'reused'));
    const original = store.getState().blocks.get('prior');
    store.setState({ currentStreamingMessageId: 'next' });
    send({ ...toolStart(1, 'next-tool', 'reused'), messageId: 'next' });
    expect(store.getState().blocks.get('prior')).toBe(original);
    expect(store.getState().messageMap.get('next')?.blockIds).toEqual(['next-tool']);
  });

  it('keeps only live placeholders in fallback order after promotion and a late error', () => {
    send(preparingStart(0, 'old', 'first'));
    send(preparingStart(1, 'live', 'second'));
    expect(store.getState().messageMap.get(MSG)?._meta?.preparingToolCall).toBeUndefined();
    send(toolStart(2, 'exec', 'first'));
    send({ ...preparingChunk(3, 'old', ''), phase: 'error', error: 'late' });
    flushOrphanTerminals(store.getState());
    send({ ...preparingChunk(4, 'live', 'next'), blockId: undefined });
    expect(store.getState().blocks.get('live')).toMatchObject({ content: 'next', isPreparing: true });
    expect(store.getState().blocks.has('old')).toBe(false);
    expect(store.getState().blocks.get('exec')?.status).toBe('running');
  });

  it('promotes a reused block id and rejects preparation packets after execution starts', () => {
    send(preparingStart(0, 'same', 'call'));
    send(preparingChunk(1, 'same', 'args'));
    send(toolStart(2, 'same', 'call'));
    send(preparingChunk(3, 'same', 'late args'));
    send({ ...preparingChunk(4, 'same', ''), phase: 'error', error: 'late' });
    expect(store.getState().blocks.get('same')).toMatchObject({
      isPreparing: false, status: 'running', content: '', toolInput: { note_id: 'n1' },
    });
    send({ ...toolEnd(5, 'same'), blockId: undefined });
    expect(store.getState().blocks.get('same')?.status).toBe('success');
  });

  it('never assigns an explicit orphan result to a running sibling on timeout', () => {
    vi.useFakeTimers();
    send({ ...toolStart(0, 'running', 'first'), variantId: 'A' });
    send({ ...toolEnd(1, 'missing'), variantId: 'A' });
    vi.advanceTimersByTime(2500);
    expect(store.getState().blocks.get('running')?.status).toBe('running');
    expect(store.getState().blocks.get('missing')).toMatchObject({ status: 'success', toolOutput: { ok: true } });
    expect(store.getState().messageMap.get(MSG)?.variants?.[0].blockIds).toEqual(['running', 'missing']);
    expect(store.getState().messageMap.get(MSG)?.blockIds).toEqual([]);
    send({ ...toolEnd(2, 'running'), variantId: 'A', blockId: undefined });
    expect(store.getState().blocks.get('running')?.status).toBe('success');
  });

  it('keeps a replayed orphan terminal final and routes id-less traffic to the pending call', () => {
    send(toolStart(0, 'pending', 'one'));
    send(toolEnd(1, 'finished'));
    send(toolStart(2, 'finished', 'two'));
    const finished = store.getState().blocks.get('finished');
    expect(finished?.status).toBe('success');
    send(toolStart(3, 'finished', 'two'));
    send({ ...toolEnd(4, 'finished'), phase: 'error', error: 'late' });
    send({ ...toolEnd(5, 'finished'), phase: 'chunk', chunk: 'late' });
    send({ ...toolEnd(6, 'pending'), blockId: undefined });
    expect(store.getState().blocks.get('finished')).toBe(finished);
    expect(store.getState().blocks.get('pending')?.status).toBe('success');
  });

  it('waits for promotion before applying a terminal and ignores a second orphan after settlement', () => {
    send(preparingStart(0, 'same', 'call'));
    send(toolEnd(1, 'same'));
    send({ ...toolEnd(2, 'same'), phase: 'error', error: 'late' });
    expect(store.getState().blocks.get('same')?.status).toBe('pending');
    send(toolStart(3, 'same', 'call'));
    flushOrphanTerminals(store.getState());
    expect(store.getState().blocks.get('same')).toMatchObject({
      isPreparing: false, status: 'success', toolOutput: { ok: true }, toolInput: { note_id: 'n1' },
    });
  });

  it('keeps explicit tools bound to their own round without rewinding id-less routing', () => {
    send({ ...toolStart(0, 'a', 'one'), roundId: 'first' });
    send({ ...toolStart(1, 'b', 'two'), roundId: 'second' });
    send({ ...toolEnd(2, 'a'), phase: 'chunk', chunk: 'first', roundId: 'first' });
    send({ ...toolEnd(3, 'b'), blockId: undefined, roundId: 'second' });
    expect(store.getState().blocks.get('b')?.status).toBe('success');
    expect(store.getState().blocks.get('a')).toMatchObject({ status: 'running', content: 'first' });
    send({ ...toolEnd(4, 'a'), roundId: 'first' });
    expect(store.getState().activeBlockIds.size).toBe(0);
  });

  it.each(['missing', 'reordered'])('keeps the retry live when the first start is %s', mode => {
    const start = toolStart(2, 'exec', 'call');
    const retry = { ...start, payload: { ...start.payload, retry: true, retryAttempt: 1 } };
    const error: BackendEvent = {
      type: 'tool_call', phase: 'error', sequenceId: 1, blockId: 'exec', error: 'connection timeout',
    };
    if (mode === 'missing') {
      send(preparingStart(0, 'prep', 'call'));
      send(error);
      send(retry);
    } else {
      send(retry);
      send(toolStart(0, 'exec', 'call'));
      send(error);
    }
    expect([...store.getState().activeBlockIds]).toEqual(['exec']);
    send(toolEnd(3, 'exec'));
    flushOrphanTerminals(store.getState());
    expect(store.getState().messageMap.get(MSG)?.blockIds).toEqual(['exec']);
    expect(store.getState().blocks.get('exec')).toMatchObject({ status: 'success', toolOutput: { ok: true } });
    expect(store.getState().activeBlockIds.size).toBe(0);
  });

  function toolFailure(sequenceId: number, blockId: string): BackendEvent {
    return { type: 'tool_call', phase: 'error', blockId, sequenceId, error: 'timeout' };
  }

  it.each([true, false])('keeps the delivered parallel result when retry start is missing: %s', missing => {
    for (const [sequenceId, variantId] of ['B', 'A'].entries()) {
      send({ type: 'variant_start', phase: 'start', messageId: MSG, sequenceId, variantId, modelId: variantId });
    }
    const a = { variantId: 'A', roundId: 'ra', streamGeneration: 7 };
    const b = { variantId: 'B', roundId: 'rb', streamGeneration: 7 };
    const start = toolStart(2, 'exec', 'shared');
    send({ ...start, ...a });
    send({ ...toolStart(3, 'other', 'shared'), ...b });
    send({ ...toolFailure(4, 'exec'), ...a });
    if (!missing) {
      send({ ...start, ...a, sequenceId: 5, payload: { ...start.payload, retry: true, retryAttempt: 1 } });
    }
    send({ ...toolEnd(6, 'exec'), ...a });
    send({ ...toolEnd(7, 'other'), ...b, result: { result: { receipt: 'B' } } });
    send({ type: 'variant_end', phase: 'end', variantId: 'A', sequenceId: 8, status: 'success' });
    send({ type: 'variant_end', phase: 'end', variantId: 'B', sequenceId: 9, status: 'success' });
    expect(flushPendingBackendEvents(store.getState())).toBe(missing);
    flushOrphanTerminals(store.getState());

    const { messageMap, blocks, activeBlockIds } = store.getState();
    const message = messageMap.get(MSG)!;
    expect(message.variants?.map(v => [v.id, v.blockIds])).toEqual([['B', ['other']], ['A', ['exec']]]);
    expect(message.activeVariantId).toBe('B');
    expect(blocks.get('other')).toMatchObject({ status: 'success', toolOutput: { receipt: 'B' } });
    expect(blocks.get('exec')).toMatchObject({ status: 'success', toolOutput: { ok: true } });
    expect(blocks.get('exec')?.error).toBeUndefined();
    expect(activeBlockIds.size).toBe(0);
  });

  it('accepts a later result for the same execution without guessing a retry from a gap', () => {
    send(toolStart(0, 'exec', 'call'));
    send(toolFailure(1, 'exec'));
    send(toolEnd(2, 'exec'));
    const result = store.getState().blocks.get('exec');
    expect(result).toMatchObject({ status: 'success', toolOutput: { ok: true } });
    send(toolFailure(3, 'exec'));
    expect(store.getState().blocks.get('exec')).toBe(result);
  });

  it.each(['success', 'cancelled'] as const)('keeps the delivered retry error before variant %s', status => {
    for (const [sequenceId, variantId] of ['B', 'A'].entries()) {
      send({ type: 'variant_start', phase: 'start', messageId: MSG, sequenceId, variantId, modelId: variantId });
    }
    const a = { variantId: 'A', roundId: 'ra', streamGeneration: 7 };
    const b = { ...a, variantId: 'B' };
    send({ ...toolStart(2, 'exec', 'shared'), ...a });
    send({ ...toolStart(3, 'other', 'shared'), ...b });
    // The retry start (5) was lost and its diagnostic overtook the initial timeout.
    send({ ...toolFailure(6, 'exec'), ...a, error: 'resource not found' });
    send({ ...toolFailure(4, 'exec'), ...a });
    send({ ...toolEnd(7, 'other'), ...b });
    send({ type: 'variant_end', phase: 'end', variantId: 'A', sequenceId: 8, status });
    send({ ...toolFailure(9, 'exec'), ...a, error: 'after settlement' });
    send({ type: 'variant_end', phase: 'end', variantId: 'B', sequenceId: 10, status: 'success' });
    expect(flushPendingBackendEvents(store.getState())).toBe(true);
    const { blocks, activeBlockIds, messageMap } = store.getState();
    expect(blocks.get('exec')).toMatchObject({ status: 'error', error: 'resource not found' });
    expect(blocks.get('other')).toMatchObject({ status: 'success', toolOutput: { ok: true } });
    expect(messageMap.get(MSG)?.activeVariantId).toBe('B');
    expect(messageMap.get(MSG)?.variants?.find(v => v.id === 'A')?.status).toBe(status);
    expect(activeBlockIds.size).toBe(0);
  });

  it('isolates later retry errors by execution, sequence and current round', () => {
    const a = { variantId: 'A', roundId: 'first', streamGeneration: 7, streamRequestId: 'request' };
    send({ ...toolStart(0, 'exec', 'one'), ...a });
    send({ ...toolFailure(1, 'exec'), ...a });
    const original = store.getState().blocks.get('exec');
    const failure = { ...toolFailure(1, 'exec'), ...a, error: 'wrong owner' };
    send(failure);
    send({ ...failure, sequenceId: undefined });
    send({ ...failure, sequenceId: 2, variantId: 'B' });
    send({ ...failure, sequenceId: 3, streamGeneration: 8 });
    send({ ...failure, sequenceId: 4, streamRequestId: 'different' });
    send({ ...failure, sequenceId: 5, roundId: 'second' });
    send({ ...failure, sequenceId: 6, error: '  ' });
    expect(store.getState().blocks.get('exec')).toBe(original);
    send({ ...toolStart(7, 'next', 'two'), ...a, roundId: 'second' });
    send({ ...failure, sequenceId: 8 });
    expect(store.getState().blocks.get('exec')).toBe(original);
  });

  it('keeps a cancelled tool closed when a delayed retry start and error arrive', () => {
    store.setState({ sessionStatus: 'streaming' });
    const start = toolStart(0, 'exec', 'one');
    send(start);
    store.getState().completeStream('cancelled');
    const cancelled = store.getState().blocks.get('exec');
    expect(cancelled).toMatchObject({ status: 'error', aborted: true });
    send({ ...start, sequenceId: 1, payload: { ...start.payload, retry: true, retryAttempt: 1 } });
    send(toolFailure(2, 'exec'));
    expect(store.getState().blocks.get('exec')).toBe(cancelled);
    expect(store.getState().activeBlockIds.size).toBe(0);
  });

  it('does not use a gap to accept an unowned result or consume a failed FIFO slot', () => {
    const a = { variantId: 'A', roundId: 'first', streamGeneration: 7 };
    send({ ...toolStart(0, 'exec', 'call'), ...a });
    send({ ...toolFailure(1, 'exec'), ...a });
    const failure = store.getState().blocks.get('exec');
    send({ ...toolStart(3, 'other', 'other'), ...a });
    send({ ...toolEnd(4, 'exec'), ...a, variantId: 'B' });
    send({ ...toolEnd(5, 'exec'), ...a, streamGeneration: 8 });
    send({ ...toolEnd(6, 'exec'), ...a, roundId: 'second' });
    send({ ...toolEnd(7, 'exec'), ...a, result: undefined });
    send({ ...toolEnd(8, 'exec'), ...a, blockId: undefined });
    flushPendingBackendEvents(store.getState());
    expect(store.getState().blocks.get('other')?.status).toBe('success');
    expect(store.getState().blocks.get('exec')).toBe(failure);
    send({ ...toolStart(9, 'next', 'next'), ...a, roundId: 'second' });
    send({ ...toolEnd(10, 'exec'), ...a });
    send({ ...toolEnd(11, 'exec'), ...a, roundId: 'second' });
    expect(store.getState().blocks.get('exec')).toBe(failure);
  });

  it('leaves an explicit retry behind a sibling that stayed active', () => {
    const start = toolStart(0, 'exec', 'one');
    send(start);
    send(toolStart(1, 'sibling', 'two'));
    send(toolFailure(2, 'exec'));
    send({ ...start, sequenceId: 3, payload: { ...start.payload, retry: true, retryAttempt: 1 } });
    send({ ...toolEnd(4, 'sibling'), blockId: undefined });
    expect(store.getState().blocks.get('sibling')?.status).toBe('success');
    expect([...store.getState().activeBlockIds]).toEqual(['exec']);
  });

  it('requires an ordered result from the original request and variant', () => {
    const scope = { variantId: 'A', streamRequestId: 'request' };
    send({ ...toolStart(0, 'exec', 'one'), ...scope });
    send({ ...toolFailure(1, 'exec'), ...scope });
    send({ ...toolEnd(2, 'exec'), ...scope, sequenceId: undefined });
    send({ ...toolEnd(2, 'exec'), ...scope, streamRequestId: 'other' });
    send({ ...toolEnd(3, 'exec'), ...scope, variantId: undefined });
    expect(store.getState().blocks.get('exec')?.status).toBe('error');
    send({ ...toolEnd(4, 'exec'), ...scope });
    expect(store.getState().blocks.get('exec')?.status).toBe('success');
  });

  it('expires the right to correct an error at variant settlement and on stream reset', () => {
    send({ ...toolStart(0, 'a', 'one'), variantId: 'A' });
    send({ ...toolStart(1, 'b', 'two'), variantId: 'B' });
    send({ ...toolFailure(2, 'a'), variantId: 'A' });
    send({ ...toolFailure(3, 'b'), variantId: 'B' });
    send({ type: 'variant_end', phase: 'end', variantId: 'A', status: 'success', sequenceId: 4 });
    send({ ...toolEnd(5, 'a'), variantId: 'A' });
    resetBridgeState(sessionId);
    send({ ...toolEnd(6, 'b'), variantId: 'B' });
    flushPendingBackendEvents(store.getState());
    expect(store.getState().blocks.get('a')?.status).toBe('error');
    expect(store.getState().blocks.get('b')?.status).toBe('error');
  });

  it('replays a newer terminal that overtook the retry start', () => {
    send(toolStart(3, 'sibling', 'other'));
    send(toolEnd(4, 'exec'));
    const retry = toolStart(2, 'exec', 'call');
    send({ ...retry, payload: { ...retry.payload, retry: true, retryAttempt: 1 } });
    expect(store.getState().blocks.get('exec')).toMatchObject({ status: 'success', toolOutput: { ok: true } });
    expect([...store.getState().activeBlockIds]).toEqual(['sibling']);
  });

  it('keeps an orphan admitted in its round but rejects old errors arriving in the next round', () => {
    send({ ...preparingStart(0, 'prep', 'call'), variantId: 'A', roundId: 'first' });
    const failure: BackendEvent = {
      type: 'tool_call', phase: 'error', variantId: 'A', roundId: 'first', blockId: 'lost',
      sequenceId: 1, error: 'timeout',
    };
    send(failure);
    send({ ...toolStart(2, 'live', 'other'), variantId: 'A', roundId: 'second' });
    send({ ...failure, blockId: 'stale', sequenceId: 3 });
    flushOrphanTerminals(store.getState());
    expect(store.getState().blocks.get('lost')).toMatchObject({ status: 'error', error: 'timeout' });
    expect(store.getState().blocks.has('stale')).toBe(false);
    expect(store.getState().blocks.get('live')?.status).toBe('running');
  });

  it('attaches a missing tool to its variant before settlement without draining siblings', () => {
    send({ ...preparingStart(0, 'prep', 'call'), variantId: 'A' });
    send({ ...toolStart(1, 'b', 'other'), variantId: 'B' });
    send({ type: 'tool_call', phase: 'error', blockId: 'lost', variantId: 'A', sequenceId: 2, error: 'timeout' });
    send({ ...toolEnd(3, 'late'), variantId: 'B' });
    send({ type: 'variant_end', phase: 'end', variantId: 'A', status: 'success', sequenceId: 4 });
    expect(store.getState().blocks.has('late')).toBe(false);
    send({ ...toolStart(5, 'late', 'late-call'), variantId: 'B' });
    send({ ...toolEnd(6, 'b'), variantId: 'B' });
    flushOrphanTerminals(store.getState());
    const msg = store.getState().messageMap.get(MSG)!;
    expect(msg.blockIds).toEqual([]);
    expect(msg.variants?.map(v => [v.id, v.blockIds])).toEqual([['A', ['lost']], ['B', ['b', 'late']]]);
    expect(store.getState().blocks.get('lost')).toMatchObject({ status: 'error', error: 'timeout' });
    expect(store.getState().blocks.get('late')).toMatchObject({ status: 'success', toolCallId: 'late-call' });
    expect(store.getState().activeBlockIds.size).toBe(0);
  });

  it('restarts an errored block on transient retry start without duplicating blockIds', () => {
    handleBackendEventWithSequence(store.getState(), toolStart(0, 'blk_retry', 'call_retry', 'note_read'));
    handleBackendEventWithSequence(store.getState(), {
      type: 'tool_call',
      phase: 'error',
      messageId: MSG,
      blockId: 'blk_retry',
      sequenceId: 1,
      error: 'ECONNRESET',
    });
    expect(store.getState().blocks.get('blk_retry')?.status).toBe('error');

    handleBackendEventWithSequence(store.getState(), {
      type: 'tool_call',
      phase: 'start',
      messageId: MSG,
      blockId: 'blk_retry',
      sequenceId: 2,
      payload: {
        toolName: 'note_read',
        toolCallId: 'call_retry',
        toolInput: { id: 'n1' },
        retry: true,
        retryAttempt: 1,
      },
    });
    expect(store.getState().blocks.get('blk_retry')).toMatchObject({
      status: 'running',
      error: undefined,
    });
    expect(store.getState().messageMap.get(MSG)!.blockIds).toEqual(['blk_retry']);

    handleBackendEventWithSequence(store.getState(), toolEnd(3, 'blk_retry'));
    expect(store.getState().blocks.get('blk_retry')?.status).toBe('success');
  });
});
