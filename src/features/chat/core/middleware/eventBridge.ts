/**
 * Chat V2 - 事件桥接中间件
 *
 * 将后端事件分发到对应的事件处理器。
 *
 * 约束：
 * 1. 通过 eventRegistry.get(event.type) 获取 Handler，禁止 switch/case
 * 2. 未注册的事件类型打印 warning，不抛错
 * 3. 支持 start/chunk/end/error 四种 phase
 * 4. 支持序列号检测和乱序缓冲区
 * 5. 支持变体事件处理 (variant_start/variant_end)
 */

import type { ChatStore, VariantStatus, TokenUsage } from '../types';
import { eventRegistry, type EventHandler } from '../../registry/eventRegistry';
import { autoSave, streamingBlockSaver } from './autoSave';
import { chunkBuffer } from './chunkBuffer';
import { logMultiVariant } from '@/shared/debug/channels/multiVariant';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import {
  EVENT_BRIDGE_MAX_BUFFER_SIZE,
  EVENT_BRIDGE_MAX_PROCESSED_IDS,
  EVENT_BRIDGE_GAP_TIMEOUT_MS,
  EVENT_BRIDGE_ORPHAN_TERMINAL_TIMEOUT_MS,
} from '../constants';

// ============================================================================
// 后端事件类型定义
// ============================================================================

/**
 * 后端事件的 phase
 */
export type EventPhase = 'start' | 'chunk' | 'end' | 'error';

/**
 * 后端事件结构
 */
export interface BackendEvent {
  /** 会话 ID */
  sessionId?: string;
  streamGeneration?: number;
  streamRequestId?: string;
  /** 事件类型（如 'thinking', 'content', 'web_search', 'variant_start', 'variant_end' 等） */
  type: string;

  /** 事件阶段 */
  phase: EventPhase;

  /** 关联的消息 ID（start 阶段必须提供） */
  messageId?: string;

  /** 关联的块 ID（chunk/end/error 阶段必须提供） */
  blockId?: string;

  /** 块类型（start 阶段可选，默认使用 type） */
  blockType?: string;

  /** 数据块（chunk 阶段） */
  chunk?: string;

  /** 最终结果（end 阶段） */
  result?: unknown;

  /** 错误信息（error 阶段） */
  error?: string;

  /** 附加数据 */
  payload?: Record<string, unknown>;

  /** Skill 状态版本 */
  skillStateVersion?: number;

  /** 工具轮次 ID */
  roundId?: string;

  // ========== 多变体支持 (Prompt 9) ==========

  /** 递增序列号（会话级别，从 0 开始） */
  sequenceId?: number;

  /** 变体 ID（多模型并行时使用） */
  variantId?: string;

  /** 模型 ID（variant_start 时使用） */
  modelId?: string;

  /** 变体状态（variant_end 时使用） */
  status?: VariantStatus;

  /** Token 使用统计（variant_end 时使用） */
  usage?: TokenUsage;
}

// A single-stream continuation only appends new blocks. A replayed start
// for an old failed block would otherwise reset it before the store can check
// ownership. Reject it before it consumes the new stream's sequence number.
function conflictsWithContinuation(store: ChatStore, event: BackendEvent): boolean {
  const attempt = store.continuation;
  if (!attempt) return false;
  if (attempt.phase === 'requested' || attempt.phase === 'preparing') return true;
  if ((event.sessionId && event.sessionId !== store.sessionId)
    || (event.messageId && event.messageId !== attempt.messageId)
    || (event.variantId && event.variantId !== attempt.variantId)
    || event.type === 'variant_start' || event.type === 'variant_end') return true;
  const message = store.messageMap.get(attempt.messageId);
  if (!message || (attempt.variantId && !message.variants?.some(v => v.id === attempt.variantId))) return true;
  if (!event.blockId) return false;
  const existing = store.blocks.get(event.blockId);
  return attempt.original.blockIds.has(event.blockId) || (!!existing && existing.messageId !== attempt.messageId);
}

function mergeEndResultWithMeta(event: BackendEvent): unknown {
  const { result, status, error } = event;
  const meta: Record<string, unknown> = {};
  if (status !== undefined) meta.status = status;
  if (error !== undefined) meta.error = error;
  if (Object.keys(meta).length === 0) {
    return result;
  }
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    return { ...(result as Record<string, unknown>), ...meta };
  }
  return { result, ...meta };
}

// ============================================================================
// 事件处理上下文
// ============================================================================

export interface OpenBlockRecord extends Pick<BackendEvent, 'type' | 'variantId' | 'roundId' | 'streamGeneration' | 'streamRequestId'> {
  blockId: string;
  /** A retry reuses the execution id. Keep the latest error sequence until the execution settles. */
  errorSequenceId?: number;
  /** 同一批事件可能共用 start 之前的 Store 快照，首段应按块生命周期判断。 */
  receivedText?: boolean;
}

/**
 * 孤儿终止事件（end/error 先于对应 start 到达）
 * 缓存短暂窗口等待 start；超时后按「late block」创建兜底块。
 */
export interface OrphanTerminalEvent {
  event: BackendEvent;
  bufferedAt: number;
}

/**
 * Map 保留 start 的插入顺序。没有 blockId 时，按类型和变体选取最早未关闭的块。
 */
export interface EventContext {
  /** 当前消息 ID */
  messageId: string;

  /** Only newly created blocks in this reply have a wire order. */
  blockStarts?: Map<string, number>;
  startsReordered?: boolean;

  /** 按执行 ID 保存路由。已失败的工具不参与无 ID 回退。 */
  openBlocks: Map<string, OpenBlockRecord>;

  /** 孤儿终止事件缓冲（end/error 早于 start 到达） */
  orphanTerminals: OrphanTerminalEvent[];

  /** 孤儿终止事件超时定时器 */
  orphanTimer: ReturnType<typeof setTimeout> | null;

  /** 当前主链工具轮次 */
  currentRoundId?: string;

  /** 当前变体工具轮次 */
  variantRoundMap: Map<string, string>;
}

// ============================================================================
// 事件桥接状态 (Prompt 9)
// ============================================================================

export interface EventBridgeState {
  lastSequenceId: number;
  pendingEvents: Map<number, BackendEvent>;
  maxBufferSize: number;
  gapTimer: ReturnType<typeof setTimeout> | null;
  gapDetectedAt: number | null;
  /** 已接收的最早 start 序号。序号按会话递增，流不一定从 0 开始。 */
  initialBaselineSeqId: number;
  /** 超时或缓冲区满时已跳过缺口，收到最后一包仍需核对归档。 */
  skippedGap: boolean;
}

interface ProcessedEventTracker {
  ids: Set<number>;
  /**
   * 🔧 P2: 保守下界——所有 <= floor 的 sequenceId 一律视为已处理。
   * 半量裁剪 ids 后，被裁掉的旧 seq 通过 floor 兜底，防止重放。
   */
  floor: number;
}

const activeContexts = new Map<string, EventContext>();
const bridgeStates = new Map<string, EventBridgeState>();
const processedEventIds = new Map<string, ProcessedEventTracker>();

// ============================================================================
// 最新 Store 解析（批量回放防快照过期）
// ============================================================================

/**
 * 会话 → 「读取最新 Store 状态」的解析器（由 TauriAdapter 以 storeApi.getState 注册）。
 *
 * 背景：调用方传入的 `store` 是 zustand `getState()` 的一次性快照，`blocks`
 * 等 Map 在每次 set() 后整体替换。单事件直通路径每次都拿新快照，没问题；
 * 但乱序缓冲回放（processBufferedEvents）、gap 超时冲刷（skipGapAndFlush，
 * 快照甚至取自定时器启动时）、孤儿终止事件冲刷会在**同一份旧快照**上连续
 * 处理多个事件——同批内先创建的 preparing 块对后续 tool_call start 不可见，
 * start 找不到占位块便另建执行块，占位块成为孤儿：时间线同一工具出现
 * 「准备中/执行中（计时不停）」+「已完成」两行，直到 stream_complete 才被清理。
 */
const storeResolvers = new Map<string, () => ChatStore>();

/**
 * 注册会话的最新 Store 解析器。返回注销函数（仅当仍是本解析器时才注销，
 * 避免后注册的适配器被先前实例的清理误删）。
 */
export function registerBridgeStoreResolver(
  sessionId: string,
  resolver: () => ChatStore
): () => void {
  storeResolvers.set(sessionId, resolver);
  return () => {
    if (storeResolvers.get(sessionId) === resolver) {
      storeResolvers.delete(sessionId);
    }
  };
}

/** 取会话最新 Store 状态；无解析器或解析失败时回退到传入快照。 */
function resolveFreshStore(store: ChatStore): ChatStore {
  const resolver = storeResolvers.get(store.sessionId);
  if (!resolver) return store;
  try {
    const fresh = resolver();
    return fresh && fresh.sessionId === store.sessionId ? fresh : store;
  } catch {
    return store;
  }
}

function getOrCreateContext(sessionId: string, messageId: string): EventContext {
  let context = activeContexts.get(sessionId);
  if (!context || context.messageId !== messageId) {
    // 换消息时旧上下文整体废弃：清掉挂起的孤儿定时器，防止跨消息误创建兜底块
    if (context?.orphanTimer) {
      clearTimeout(context.orphanTimer);
    }
    context = {
      messageId,
      openBlocks: new Map(),
      orphanTerminals: [],
      orphanTimer: null,
      currentRoundId: undefined,
      variantRoundMap: new Map(),
    };
    activeContexts.set(sessionId, context);
  }
  return context;
}

export function isEventProcessed(sessionId: string, sequenceId: number): boolean {
  const tracker = processedEventIds.get(sessionId);
  if (!tracker) return false;
  return sequenceId <= tracker.floor || tracker.ids.has(sequenceId);
}

export function isBlockSequenceComplete(sessionId: string, lastId: number): boolean {
  const state = bridgeStates.get(sessionId);
  return !!state && !state.skippedGap && state.lastSequenceId >= lastId && isEventProcessed(sessionId, lastId);
}

export function blockStartSequences(sessionId: string, messageId: string): ReadonlyMap<string, number> | undefined {
  const context = activeContexts.get(sessionId);
  return context?.startsReordered && context.messageId === messageId ? context.blockStarts : undefined;
}

function markEventProcessed(sessionId: string, sequenceId: number): void {
  let tracker = processedEventIds.get(sessionId);
  if (!tracker) {
    tracker = { ids: new Set(), floor: -1 };
    processedEventIds.set(sessionId, tracker);
  }
  tracker.ids.add(sequenceId);

  if (tracker.ids.size > EVENT_BRIDGE_MAX_PROCESSED_IDS) {
    // 🔧 P2: 按数值升序裁剪（旧实现按插入序裁剪，乱序时可能保留旧 seq 丢新 seq），
    // 并把被裁掉的最大值并入 floor，被裁的旧 seq 不会因裁剪而可重放
    const sorted = Array.from(tracker.ids).sort((a, b) => a - b);
    const keepFrom = Math.floor(sorted.length / 2);
    tracker.floor = Math.max(tracker.floor, sorted[keepFrom - 1] ?? tracker.floor);
    tracker.ids = new Set(sorted.slice(keepFrom));
  }
}

export function clearProcessedEventIds(sessionId: string): void {
  processedEventIds.delete(sessionId);
}

function getOrCreateBridgeState(sessionId: string): EventBridgeState {
  let state = bridgeStates.get(sessionId);

  if (!state) {
    state = {
      lastSequenceId: -1,
      pendingEvents: new Map(),
      maxBufferSize: EVENT_BRIDGE_MAX_BUFFER_SIZE,
      gapTimer: null,
      gapDetectedAt: null,
      initialBaselineSeqId: -1,
      skippedGap: false,
    };
    bridgeStates.set(sessionId, state);
  }

  return state;
}

export function clearEventContext(sessionId: string): void {
  const context = activeContexts.get(sessionId);
  if (context?.orphanTimer) {
    clearTimeout(context.orphanTimer);
    context.orphanTimer = null;
  }
  activeContexts.delete(sessionId);
}

/**
 * 🔧 P2: 会话级事件桥状态统一清理钩子。
 *
 * eventBridge 的 activeContexts / bridgeStates / processedEventIds 均为模块级
 * Map，异常路径（组件卸载、会话被销毁、强制重置）下可能残留。
 * 调用方在会话生命周期终点调用一次即可保证无泄漏；重复调用安全（幂等）。
 */
export function disposeSessionEventBridgeState(sessionId: string): void {
  clearEventContext(sessionId);
  clearBridgeState(sessionId);
  clearProcessedEventIds(sessionId);
}

export function clearBridgeState(sessionId: string): void {
  const state = bridgeStates.get(sessionId);
  if (state?.gapTimer) {
    clearTimeout(state.gapTimer);
  }
  bridgeStates.delete(sessionId);
  lastSkillInjectionAudits.delete(sessionId);
}

/**
 * Drain block events that are still waiting behind a sequence gap.
 *
 * `stream_complete` is delivered on a different Tauri channel from block
 * events, so it can overtake a tail event that is already buffered here. At a
 * successful stream boundary the backend has finished emitting block events;
 * keeping the gap buffer until its normal timeout would let terminal cleanup
 * discard valid final chunks.
 */
export function flushPendingBackendEvents(store: ChatStore): boolean {
  const state = bridgeStates.get(store.sessionId);
  if (!state) return false;
  if (state.pendingEvents.size > 0) skipGapAndFlush(store, state);
  return state.skippedGap;
}

/**
 * 检查会话是否仍有未消化的乱序事件或孤儿终止事件。
 */
export function hasPendingBackendWork(sessionId: string): boolean {
  const bridge = bridgeStates.get(sessionId);
  if (bridge && bridge.pendingEvents.size > 0) return true;
  const context = activeContexts.get(sessionId);
  return Boolean(context && context.orphanTerminals.length > 0);
}

/**
 * 重置会话的事件桥接状态（开始新流式时调用）
 */
export function resetBridgeState(sessionId: string): void {
  const state = getOrCreateBridgeState(sessionId);
  const prevSeqId = state.lastSequenceId;
  const prevPendingCount = state.pendingEvents.size;
  
  if (state.gapTimer) {
    clearTimeout(state.gapTimer);
    state.gapTimer = null;
  }
  state.gapDetectedAt = null;
  state.lastSequenceId = -1;
  state.initialBaselineSeqId = -1;
  state.skippedGap = false;
  state.pendingEvents.clear();
  
  // 🔧 清理已处理事件 ID，开始新的去重周期
  clearProcessedEventIds(sessionId);
  clearEventContext(sessionId);
  
  logMultiVariant('adapter', 'resetBridgeState', {
    sessionId,
    prevLastSequenceId: prevSeqId,
    prevPendingEventsCount: prevPendingCount,
  }, 'info');
}

function getCurrentSkillStateVersion(store: ChatStore): number | undefined {
  const raw = (store as ChatStore & { skillStateJson?: string | null }).skillStateJson;
  if (!raw) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed?.version === 'number' ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

function isToolEvent(event: BackendEvent): boolean {
  return event.type === 'tool_call' || event.type === 'tool_call_preparing';
}

function shouldDropEventBySkillVersion(store: ChatStore, event: BackendEvent): boolean {
  const currentVersion = getCurrentSkillStateVersion(store);
  if (event.skillStateVersion === undefined || currentVersion === undefined) {
    return false;
  }
  return event.skillStateVersion < currentVersion;
}

function resolveExpectedRound(context: EventContext, event: BackendEvent): string | undefined {
  const block = event.blockId ? context.openBlocks.get(event.blockId) : undefined;
  if (block?.roundId && block.errorSequenceId === undefined) return block.roundId;
  return event.variantId ? context.variantRoundMap.get(event.variantId) : context.currentRoundId;
}

function shouldDropEventByRound(context: EventContext, event: BackendEvent): boolean {
  if (!isToolEvent(event) || !event.roundId || event.phase === 'start') {
    return false;
  }

  const expectedRound = resolveExpectedRound(context, event);
  return !!expectedRound && expectedRound !== event.roundId;
}

// ============================================================================
// 变体事件类型常量 (Prompt 9)
// ============================================================================

/** 变体开始事件类型 */
export const EVENT_TYPE_VARIANT_START = 'variant_start';

/** 变体结束事件类型 */
export const EVENT_TYPE_VARIANT_END = 'variant_end';

/**
 * 技能注入审计（Rust events.rs emit_skill_injection_audit）：phase=end、只带 messageId、无块生命周期。
 * 首个正文前即可出现，因此可以作为序号基线；只做诊断记录，不进入块分发。
 */
export const EVENT_TYPE_SKILL_INJECTION_AUDIT = 'skill_injection_audit';

/** 消息级事件：不创建块，序号首包时与 start 同等对待。 */
const MESSAGE_LEVEL_EVENT_TYPES: ReadonlySet<string> = new Set([EVENT_TYPE_SKILL_INJECTION_AUDIT]);

export interface SkillInjectionAudit {
  messageId?: string;
  variantId?: string;
  roundId?: string;
  injectedSkillIds?: string[];
  droppedSkillIds?: string[];
  missingSkillIds?: string[];
  estimatedTokens?: number;
  skillStateVersion?: number;
}

const lastSkillInjectionAudits = new Map<string, SkillInjectionAudit>();

/** 最近一次技能注入审计（诊断用）。 */
export function getLastSkillInjectionAudit(sessionId: string): SkillInjectionAudit | undefined {
  return lastSkillInjectionAudits.get(sessionId);
}

function handleSkillInjectionAudit(store: ChatStore, event: BackendEvent): void {
  const result = event.result && typeof event.result === 'object' ? (event.result as Record<string, unknown>) : {};
  const audit: SkillInjectionAudit = {
    ...result,
    messageId: event.messageId,
    variantId: event.variantId,
    roundId: event.roundId,
  };
  lastSkillInjectionAudits.set(store.sessionId, audit);
  if ((audit.missingSkillIds?.length ?? 0) > 0 || (audit.droppedSkillIds?.length ?? 0) > 0) {
    console.warn('[EventBridge] skill injection audit: skills dropped or missing', audit);
  }
}

// 🚀 性能：content/thinking 的 chunk 阶段是 token 级热路径，多变体流式时
// 逐条调试日志会绕开 chunk 缓冲（每秒数百次分配 + 同步 DOM 事件派发）。
// 此处按 1/10 采样（与 TauriAdapter 的 chatanki chunk 日志同一模式），
// start/end/error/variant_* 等低频事件仍全量记录，不影响调试面板可观测性。
let variantChunkLogCounter = 0;

/** 判断当前事件的多变体调试日志是否应记录（高频 chunk 采样，其余全量） */
function shouldLogVariantEvent(type: string, phase: EventPhase): boolean {
  if (phase !== 'chunk' || (type !== 'content' && type !== 'thinking')) {
    return true;
  }
  return ++variantChunkLogCounter % 10 === 1;
}

// ============================================================================
// 序列号检测与乱序缓冲 (Prompt 9)
// ============================================================================

/**
 * 带序列号检测的事件处理入口
 * 
 * 处理逻辑：
 * 1. 检查 sequenceId 是否连续
 * 2. 乱序事件暂存缓冲区
 * 3. 按序处理缓冲区
 * 4. 过期事件直接忽略
 *
 * @param store ChatStore 实例
 * @param event 后端事件
 */
export function handleBackendEventWithSequence(
  store: ChatStore,
  event: BackendEvent
): void {
  // Reject stale packets before they can consume a sequence number or
  // replace the current event context. Chunks usually only carry a block id.
  if (event.sessionId && event.sessionId !== store.sessionId) return;
  const current = store.currentStreamingMessageId;
  if (current) {
    if (event.messageId && event.messageId !== current && store.messageMap?.has(event.messageId)) return;
    const owner = event.blockId && store.blocks?.get(event.blockId)?.messageId;
    if (owner && owner !== current) return;
  }
  if (conflictsWithContinuation(store, event)) return;
  const { sequenceId, type, variantId, phase } = event;

  // 🚀 性能：本事件的调试日志采样决策（content/thinking chunk 按 1/10 采样）
  const shouldLogThisEvent = shouldLogVariantEvent(type, phase);

  // 🔧 去重检查：如果事件已处理过，直接忽略
  if (sequenceId !== undefined && isEventProcessed(store.sessionId, sequenceId)) {
    // 🔧 调试打点：重复事件
    if (shouldLogThisEvent && (variantId || type === 'variant_start' || type === 'variant_end')) {
      logMultiVariant('adapter', 'sequenceHandler_duplicate', {
        type,
        variantId,
        sequenceId,
      }, 'warning');
    }
    return;
  }

  // 🔧 调试打点：序列号处理入口
  if (shouldLogThisEvent && (variantId || type === 'variant_start' || type === 'variant_end')) {
    logMultiVariant('adapter', 'sequenceHandler_entry', {
      type,
      phase,
      variantId,
      sequenceId,
      hasSequenceId: sequenceId !== undefined,
    }, 'info');
  }

  // 如果没有 sequenceId，直接处理（向后兼容）
  if (sequenceId === undefined) {
    if (shouldLogThisEvent && (variantId || type === 'variant_start')) {
      logMultiVariant('adapter', 'sequenceHandler_no_seq_direct', {
        type,
        variantId,
      }, 'warning');
    }
    processEventInternal(store, event);
    return;
  }

  const bridgeState = getOrCreateBridgeState(store.sessionId);
  const expectedSeqId = bridgeState.lastSequenceId + 1;

  // 起点可能先收到兄弟块。若更早的 start 迟到，从它开始补齐，
  // 已经处理过的序号由 processBufferedEvents 直接跳过。
  if (bridgeState.lastSequenceId === -1 || sequenceId < bridgeState.initialBaselineSeqId) {
    if (phase !== 'start' && !MESSAGE_LEVEL_EVENT_TYPES.has(type)) {
      logMultiVariant('adapter', 'sequenceHandler_first_non_start_buffered', {
        type,
        phase,
        variantId,
        sequenceId,
      }, 'warning');

      bridgeState.pendingEvents.set(sequenceId, event);
      // 首包非 start 也要启动恢复机制，避免在 start 丢失时永久卡住
      ensureGapRecoveryTimer(store, bridgeState);
      return;
    }

    logMultiVariant('adapter', 'sequenceHandler_first_event', {
      type,
      variantId,
      sequenceId,
      message: 'Accepting first start event regardless of sequence ID',
    }, 'info');

    if (sequenceId < bridgeState.initialBaselineSeqId) {
      const context = activeContexts.get(store.sessionId);
      if (context?.blockStarts) context.startsReordered = true;
    }
    bridgeState.initialBaselineSeqId = sequenceId;
    markEventProcessed(store.sessionId, sequenceId);
    processEventInternal(store, event);
    bridgeState.lastSequenceId = sequenceId;
    processBufferedEvents(store, bridgeState);
    return;
  }

  // 1. 如果是过期事件，直接忽略
  if (sequenceId <= bridgeState.lastSequenceId) {
    if (shouldLogThisEvent && (variantId || type === 'variant_start')) {
      logMultiVariant('adapter', 'sequenceHandler_expired', {
        type,
        variantId,
        sequenceId,
        lastProcessed: bridgeState.lastSequenceId,
      }, 'error');
    }
    return;
  }

  // 2. 如果是期望的下一个事件，直接处理
  if (sequenceId === expectedSeqId && !awaitsEarlierTextStart(store, bridgeState, event)) {
    if (shouldLogThisEvent && (variantId || type === 'variant_start')) {
      logMultiVariant('adapter', 'sequenceHandler_process', {
        type,
        variantId,
        sequenceId,
        expectedSeqId,
      }, 'success');
    }
    markEventProcessed(store.sessionId, sequenceId);
    processEventInternal(store, event);
    bridgeState.lastSequenceId = sequenceId;

    // 检查缓冲区中是否有连续的后续事件
    processBufferedEvents(store, bridgeState);
    return;
  }

  // 3. 如果是未来事件（乱序），加入缓冲区
  if (shouldLogThisEvent && (variantId || type === 'variant_start')) {
    logMultiVariant('adapter', 'sequenceHandler_buffered', {
      type,
      variantId,
      sequenceId,
      expectedSeqId,
      bufferSize: bridgeState.pendingEvents.size,
    }, 'warning');
  }

  if (bridgeState.pendingEvents.size >= bridgeState.maxBufferSize) {
    console.warn(
      `[EventBridge] Buffer full, skipping gap and flushing. ` +
        `Current size=${bridgeState.pendingEvents.size}, max=${bridgeState.maxBufferSize}`
    );
    bridgeState.pendingEvents.set(sequenceId, event);
    skipGapAndFlush(store, bridgeState);
    return;
  }

  bridgeState.pendingEvents.set(sequenceId, event);

  // 启动 gap 超时定时器
  ensureGapRecoveryTimer(store, bridgeState);
}

// 兄弟块先到时，下一个序号即使连续，也可能属于尚未创建的正文块。
// 已打开和从历史恢复的块可立即写入，不等待其余块。
function awaitsEarlierTextStart(store: ChatStore, state: EventBridgeState, event: BackendEvent): boolean {
  if (state.initialBaselineSeqId <= 0 || event.phase === 'start' || !event.blockId) return false;
  if (event.type !== 'content' && event.type !== 'thinking' && event.type !== 'generative_ui') return false;
  return !activeContexts.get(store.sessionId)?.openBlocks.has(event.blockId)
    && !store.blocks?.has(event.blockId);
}

/** 处理缓冲区中的连续事件。 */
function processBufferedEvents(
  store: ChatStore,
  bridgeState: EventBridgeState
): void {
  for (let nextSeqId = bridgeState.lastSequenceId + 1; Number.isSafeInteger(nextSeqId); nextSeqId++) {
    if (isEventProcessed(store.sessionId, nextSeqId)) {
      bridgeState.lastSequenceId = nextSeqId;
      continue;
    }
    const bufferedEvent = bridgeState.pendingEvents.get(nextSeqId);
    if (!bufferedEvent || awaitsEarlierTextStart(store, bridgeState, bufferedEvent)) break;
    bridgeState.pendingEvents.delete(nextSeqId);

    markEventProcessed(store.sessionId, nextSeqId);
    try {
      processEventInternal(store, bufferedEvent);
    } catch (error) {
      console.error(
        `[EventBridge] Error processing buffered event seqId=${nextSeqId}, type=${bufferedEvent.type}:`,
        error
      );
    }
    bridgeState.lastSequenceId = nextSeqId;
  }

  // 缓冲区清空后取消 gap timer
  if (bridgeState.pendingEvents.size === 0 && bridgeState.gapTimer) {
    clearTimeout(bridgeState.gapTimer);
    bridgeState.gapTimer = null;
    bridgeState.gapDetectedAt = null;
  }
}

function ensureGapRecoveryTimer(store: ChatStore, bridgeState: EventBridgeState): void {
  if (bridgeState.gapTimer) {
    return;
  }

  bridgeState.gapDetectedAt = Date.now();
  bridgeState.gapTimer = setTimeout(() => {
    bridgeState.gapTimer = null;
    if (bridgeState.pendingEvents.size > 0) {
      console.warn(
        `[EventBridge] Gap timeout (${EVENT_BRIDGE_GAP_TIMEOUT_MS}ms) - skipping missing seqId(s). ` +
          `Last processed: ${bridgeState.lastSequenceId}, buffered: ${bridgeState.pendingEvents.size}`
      );
      skipGapAndFlush(store, bridgeState);
    }
  }, EVENT_BRIDGE_GAP_TIMEOUT_MS);
}

/**
 * 跳过序列号间隙，按序处理缓冲区中所有事件
 */
function skipGapAndFlush(
  store: ChatStore,
  bridgeState: EventBridgeState
): void {
  if (bridgeState.pendingEvents.size === 0) return;
  bridgeState.skippedGap = true;

  const sortedSeqIds = Array.from(bridgeState.pendingEvents.keys()).sort((a, b) => a - b);
  console.warn(
    `[EventBridge] Skipping gap after seqId ${bridgeState.lastSequenceId}. ` +
      `Flushing ${sortedSeqIds.length} buffered events starting at ${sortedSeqIds[0]}.`
  );

  if (bridgeState.gapTimer) {
    clearTimeout(bridgeState.gapTimer);
    bridgeState.gapTimer = null;
  }
  bridgeState.gapDetectedAt = null;

  // 强制按序消费当前缓冲中的全部事件（允许中间仍有 gap）
  for (const seqId of sortedSeqIds) {
    const event = bridgeState.pendingEvents.get(seqId);
    if (!event) continue;

    bridgeState.pendingEvents.delete(seqId);
    markEventProcessed(store.sessionId, seqId);
    try {
      processEventInternal(store, event);
    } catch (error) {
      console.error(
        `[EventBridge] Error processing flushed event seqId=${seqId}, type=${event.type}:`,
        error
      );
    }
    bridgeState.lastSequenceId = Math.max(bridgeState.lastSequenceId, seqId);
  }
}

// ============================================================================
// 事件分发实现 (Prompt 9 扩展)
// ============================================================================

/**
 * 内部事件处理入口
 * 支持变体事件和普通事件
 */
function processEventInternal(snapshot: ChatStore, event: BackendEvent): void {
  // 每个事件都基于最新状态处理：批量回放/冲刷路径传入的快照可能早已过期，
  // 同批前序事件创建的块（如 preparing 占位块）在旧快照里不可见。
  const store = resolveFreshStore(snapshot);
  const { type, variantId, messageId, modelId, status, error, phase, blockId, sequenceId } = event;

  if (shouldDropEventBySkillVersion(store, event)) {
    logMultiVariant('adapter', 'drop_stale_skill_state_event', {
      type,
      phase,
      variantId,
      blockId,
      sequenceId,
      eventSkillStateVersion: event.skillStateVersion,
      currentSkillStateVersion: getCurrentSkillStateVersion(store),
    }, 'warning');
    return;
  }

  const effectiveMessageId = messageId ?? store.currentStreamingMessageId ?? '';
  const context = getOrCreateContext(store.sessionId, effectiveMessageId);

  if (shouldDropEventByRound(context, event)) {
    logMultiVariant('adapter', 'drop_stale_round_event', {
      type,
      phase,
      variantId,
      blockId,
      sequenceId,
      eventRoundId: event.roundId,
      expectedRoundId: resolveExpectedRound(context, event),
    }, 'warning');
    return;
  }

  // 🔧 调试打点：追踪多变体相关事件（content/thinking chunk 按 1/10 采样）
  if (
    shouldLogVariantEvent(type, phase)
    && (variantId || type === EVENT_TYPE_VARIANT_START || type === EVENT_TYPE_VARIANT_END)
  ) {
    logMultiVariant('adapter', 'processEventInternal', {
      type,
      phase,
      variantId,
      messageId,
      blockId,
      sequenceId,
      isVariantLifecycle: type === EVENT_TYPE_VARIANT_START || type === EVENT_TYPE_VARIANT_END,
    }, 'info');
  }

  // 1. 处理变体生命周期事件
  if (type === EVENT_TYPE_VARIANT_START) {
    handleVariantStart(store, event);
    return;
  }

  if (type === EVENT_TYPE_VARIANT_END) {
    handleVariantEnd(store, event, context);
    return;
  }

  // RUST-FIX(RF-W09-skill-injection-audit-unhandled): Rust 版前端没有这个事件的处理器，首包时被当作“非 start 首事件”缓冲等间隙恢复，再落到块分发报 No handler
  if (type === EVENT_TYPE_SKILL_INJECTION_AUDIT) {
    handleSkillInjectionAudit(store, event);
    return;
  }

  // 2. 处理普通 block 事件（dispatchBlockEvent 内部按 event.variantId 决定块归属）
  dispatchBlockEvent(store, event);
}

/**
 * 处理 variant_start 事件
 * 发射此事件时必须在变体的任何 block 事件之前
 */
function handleVariantStart(store: ChatStore, event: BackendEvent): void {
  const { messageId, variantId, modelId } = event;

  logMultiVariant('adapter', 'handleVariantStart_called', {
    messageId,
    variantId,
    modelId,
    hasStoreMethod: typeof store.handleVariantStart === 'function',
  }, 'info');

  if (!messageId || !variantId || !modelId) {
    logMultiVariant('adapter', 'handleVariantStart_missing_fields', {
      messageId,
      variantId,
      modelId,
    }, 'error');
    return;
  }

  // 调用 Store 的 handleVariantStart 方法
  if (typeof store.handleVariantStart === 'function') {
    // 🔧 Prompt 7: 传递 BackendVariantEvent 兼容的事件对象
    store.handleVariantStart({
      type: event.type,
      messageId,
      variantId,
      modelId,
      status: event.status,
      error: event.error,
      sequenceId: event.sequenceId,
    });
  } else {
    console.warn('[EventBridge] Store.handleVariantStart not implemented');
  }

  // 触发自动保存
  autoSave.scheduleAutoSave(store);
}

/**
 * 处理 variant_end 事件
 * 发射此事件时必须在变体的所有 block 事件之后
 */
function handleVariantEnd(store: ChatStore, event: BackendEvent, context: EventContext): void {
  const { type, variantId, status, error, usage, sequenceId } = event;

  logMultiVariant('adapter', 'handleVariantEnd_called', {
    variantId,
    status,
    error,
    // 🆕 P0修复：日志中包含 usage 信息
    usage: usage ? { total: usage.totalTokens, source: usage.source } : undefined,
    hasStoreMethod: typeof store.handleVariantEnd === 'function',
  }, status === 'success' ? 'success' : 'info');

  if (!variantId) {
    logMultiVariant('adapter', 'handleVariantEnd_missing_variantId', {}, 'error');
    return;
  }

  if (typeof store.handleVariantEnd === 'function') {
    // Once the store settles this variant, addBlockToVariant rejects late blocks.
    if (status) {
      flushOrphanTerminals(store, variantId);
      for (const [id, block] of context.openBlocks) {
        if (block.variantId === variantId && block.errorSequenceId !== undefined) context.openBlocks.delete(id);
      }
    }
    store.handleVariantEnd({ type, variantId, status, error, sequenceId, usage });
  } else {
    logMultiVariant('adapter', 'handleVariantEnd_not_implemented', { variantId }, 'warning');
  }

  // 触发自动保存
  autoSave.scheduleAutoSave(store);
}

// ============================================================================
// 块生命周期追踪
// ============================================================================

function resolveOpenBlockId(context: EventContext, event: BackendEvent): string | undefined {
  if (event.blockId) return event.blockId;
  // Only legacy packets without an id need a scan. Map iteration is in start order.
  for (const block of context.openBlocks.values()) {
    if (block.errorSequenceId !== undefined || block.type !== event.type || block.variantId !== event.variantId) continue;
    if (event.roundId && block.roundId && event.roundId !== block.roundId) continue;
    return block.blockId;
  }
}

function isBlockKnown(store: ChatStore, context: EventContext, blockId: string): boolean {
  return context.openBlocks.has(blockId) || !!store.blocks?.has(blockId);
}

function resolveTerminalBlockId(store: ChatStore, context: EventContext, event: BackendEvent): string | undefined {
  const id = resolveOpenBlockId(context, event);
  if (!id || !isBlockKnown(store, context, id)) return undefined;
  // An execution terminal can overtake a start that promotes the same id.
  if (event.type === 'tool_call' && store.blocks?.get(id)?.isPreparing) return undefined;
  return id;
}

// A replay cannot reopen a finished tool or apply preparation data to its execution.
// Check again on orphan flush: another packet may have settled the block in the meantime.
function staleToolEvent(store: ChatStore, context: EventContext, event: BackendEvent): boolean {
  if (!isToolEvent(event) || !event.blockId) return false;
  const { sequenceId, variantId, payload } = event;
  // A retry can arrive first. Earlier packets for the same execution id
  // belong to the previous attempt, even when its start was delayed too.
  if (event.type === 'tool_call' && sequenceId !== undefined
    && (context.blockStarts?.get(event.blockId) ?? -1) > sequenceId) return true;

  // The first packet may be the execution start. An earlier preparation with
  // a different id must not recreate a row when the sequence gap closes.
  if (event.type === 'tool_call_preparing' && event.phase === 'start'
    && context.startsReordered && sequenceId !== undefined && payload?.toolCallId) {
    const message = store.messageMap.get(context.messageId);
    const ids = variantId ? message?.variants?.find(v => v.id === variantId)?.blockIds : message?.blockIds;
    if (ids?.some(id => (context.blockStarts?.get(id) ?? -1) > sequenceId
      && store.blocks.get(id)?.toolCallId === payload.toolCallId)) return true;
  }
  const open = context.openBlocks.get(event.blockId);
  if (open && event.variantId && open.variantId !== event.variantId) return true;
  const block = store.blocks?.get(event.blockId);
  if (!block) return false;
  if (event.type === 'tool_call_preparing' && !block.isPreparing) return true;
  if (block.status !== 'error') return block.status === 'success';

  // Stop can finish locally before the host's cancellation event clears the route.
  if (block.aborted || (!store.currentStreamingMessageId && store.lastStreamOutcome === 'cancelled')) return true;

  // Only start carries retryAttempt. A later terminal may arrive without that start.
  if (open?.errorSequenceId !== undefined) {
    if (event.type !== 'tool_call' || block.messageId !== context.messageId
      || open.variantId !== variantId || open.roundId !== event.roundId
      || open.streamGeneration !== event.streamGeneration || open.streamRequestId !== event.streamRequestId
      || open.roundId !== resolveExpectedRound(context, event)
      || sequenceId === undefined || sequenceId <= open.errorSequenceId) return true;
    if (event.phase === 'end' && event.result != null) return false;
    if (event.phase === 'error' && typeof event.error === 'string' && event.error.trim()) return false;
  }
  return event.phase !== 'start' || payload?.retry !== true;
}

function startBlock(
  store: ChatStore,
  messageId: string,
  event: BackendEvent,
  onStart: NonNullable<EventHandler['onStart']>,
): string {
  const { variantId, blockId } = event;
  const payload = event.payload ?? {};
  if (variantId) return onStart(store, messageId, payload, blockId, variantId);
  return blockId ? onStart(store, messageId, payload, blockId) : onStart(store, messageId, payload);
}

function trackBlockStart(store: ChatStore, context: EventContext, event: BackendEvent, blockId: string): void {
  // A start may rename, promote or discard one or more placeholders in place.
  // Let the store decide which survived, including for custom tool handlers.
  if (event.payload?.toolCallId) {
    const { blocks } = resolveFreshStore(store);
    for (const [id, block] of context.openBlocks) {
      if (block.type === 'tool_call_preparing' && !blocks?.get(id)?.isPreparing) context.openBlocks.delete(id);
    }
  }
  const { type, variantId, roundId, streamGeneration, streamRequestId } = event;
  if (roundId && isToolEvent(event)) {
    if (variantId) context.variantRoundMap.set(variantId, roundId);
    else context.currentRoundId = roundId;
  }
  // Restart at the back of the FIFO, after siblings still in flight.
  if (event.payload?.retry === true) context.openBlocks.delete(blockId);
  context.openBlocks.set(blockId, { blockId, type, variantId, roundId, streamGeneration, streamRequestId });

  // A failed attempt may have emitted an error without ever emitting a start.
  // Preserve newer terminals that overtook the retry and unrelated calls.
  const seq = event.sequenceId;
  if (type === 'tool_call' && event.payload?.retry === true && seq !== undefined && context.orphanTerminals.length) {
    context.orphanTerminals = context.orphanTerminals.filter(({ event: prior }) =>
      prior.type !== type || prior.variantId !== variantId || prior.blockId !== blockId
      || prior.sequenceId === undefined || prior.sequenceId >= seq);
  }
}

function applyTerminalEvent(
  store: ChatStore,
  handler: EventHandler,
  context: EventContext,
  event: BackendEvent,
  blockId: string
): void {
  streamingBlockSaver.cancelBlock?.(blockId);
  if (event.phase === 'error') {
    handler.onError?.(store, blockId, event.error ?? 'Unknown error');
    const open = context.openBlocks.get(blockId);
    if (event.type === 'tool_call' && open?.type === event.type
      && event.blockId === blockId && event.sequenceId !== undefined) {
      open.errorSequenceId = event.sequenceId;
      return;
    }
  } else {
    handler.onEnd?.(store, blockId, mergeEndResultWithMeta(event));
  }
  context.openBlocks.delete(blockId);
}

/**
 * 缓存孤儿终止事件（end/error 无法解析到任何已知块）。
 *
 * 场景：gap 强制 flush 把 start 丢掉后，end 先于（或永远等不到）start 到达。
 * 旧实现直接丢弃，检索结果凭空消失。现在缓存一个短暂窗口：
 * - 若窗口内对应 start 到达 → 立即回放（见 tryApplyOrphanTerminal）
 * - 超时 → 按「late block」创建兜底块再应用终止事件（见 flushOrphanTerminals）
 */
function bufferOrphanTerminal(
  store: ChatStore,
  context: EventContext,
  event: BackendEvent
): void {
  console.warn(
    `[EventBridge] Orphan '${event.phase}' event buffered (no matching start yet). ` +
      `type=${event.type}, blockId=${event.blockId ?? '(none)'}, ` +
      `waiting ${EVENT_BRIDGE_ORPHAN_TERMINAL_TIMEOUT_MS}ms for start or late-block fallback.`
  );
  context.orphanTerminals.push({ event, bufferedAt: Date.now() });
  if (!context.orphanTimer) {
    context.orphanTimer = setTimeout(() => {
      context.orphanTimer = null;
      flushOrphanTerminals(store);
    }, EVENT_BRIDGE_ORPHAN_TERMINAL_TIMEOUT_MS);
  }
}

/**
 * start 到达后回放匹配的孤儿终止事件（最多一个——一个 start 只打开一个块）
 */
function tryApplyOrphanTerminal(
  store: ChatStore,
  context: EventContext,
  type: string,
  blockId: string,
  variantId?: string
): void {
  if (context.orphanTerminals.length === 0) return;
  const index = context.orphanTerminals.findIndex(
    (orphan) =>
      orphan.event.type === type
      && orphan.event.variantId === variantId
      && !shouldDropEventByRound(context, orphan.event)
      && (orphan.event.blockId === undefined || orphan.event.blockId === blockId)
  );
  if (index === -1) return;

  const [orphan] = context.orphanTerminals.splice(index, 1);
  const handler = eventRegistry.get(type);
  if (!handler) return;

  console.warn(
    `[EventBridge] Replaying buffered orphan '${orphan.event.phase}' onto late-arriving start. ` +
      `type=${type}, blockId=${blockId}`
  );
  // start 刚创建了块：用最新状态回放，终止处理器才能读到该块
  const fresh = resolveFreshStore(store);
  applyTerminalEvent(fresh, handler, context, orphan.event, blockId);
  autoSave.scheduleAutoSave(fresh);
}

/**
 * 冲刷孤儿终止事件：优先解析到现存块；无法解析时创建「late block」兜底块。
 *
 * 在孤儿窗口超时或流式终点（stream_complete）调用，保证检索结果等
 * end 数据不会因 start 丢失而静默消失。
 */
export function flushOrphanTerminals(snapshot: ChatStore, endingVariantId?: string): void {
  const context = activeContexts.get(snapshot.sessionId);
  if (!context) return;
  const pending = context.orphanTerminals;
  if (endingVariantId && !pending.length) return;
  const belongsToVariant = ({ event }: OrphanTerminalEvent) =>
    event.variantId === endingVariantId && event.type === 'tool_call' && !!event.blockId;
  const orphans = endingVariantId ? pending.filter(belongsToVariant) : pending;
  context.orphanTerminals = endingVariantId ? pending.filter(o => !belongsToVariant(o)) : [];
  if (context.orphanTimer && !context.orphanTerminals.length) {
    clearTimeout(context.orphanTimer);
    context.orphanTimer = null;
  }
  if (!orphans.length) return;

  for (const { event } of orphans) {
    // 定时器回调传入的是定时器启动时的快照：逐个事件取最新状态
    const store = resolveFreshStore(snapshot);
    const handler = eventRegistry.get(event.type);
    if (!handler || staleToolEvent(store, context, event)) continue;
    // The sequence handler checked the round on arrival. A later round
    // cannot invalidate an already accepted result for a missing tool id.
    const missingTool = event.type === 'tool_call' && event.sequenceId !== undefined
      && event.blockId && !isBlockKnown(store, context, event.blockId);
    if (!missingTool && shouldDropEventByRound(context, event)) continue;

    // A missing explicit id must never consume another parallel call's FIFO slot.
    let blockId = resolveTerminalBlockId(store, context, event);
    if (!blockId) {
      // A retired preparation has no result to recover. Never recreate it.
      if (!handler.onStart || event.type === 'tool_call_preparing') continue;
      const messageId = event.messageId ?? context.messageId;
      if (!messageId) continue;
      blockId = startBlock(store, messageId, event, handler.onStart);
      if (!blockId) continue;
      if (event.variantId) store.addBlockToVariant?.(messageId, event.variantId, blockId);
      console.warn(
        `[EventBridge] Created late block ${blockId} for orphan '${event.phase}' (type=${event.type})`
      );
    }

    applyTerminalEvent(resolveFreshStore(store), handler, context, event, blockId);
  }
  autoSave.scheduleAutoSave(resolveFreshStore(snapshot));
}

// ============================================================================
// 统一块事件分发（主链与变体共用）
// ============================================================================

/**
 * 处理普通 block 事件（start/chunk/end/error）。
 *
 * 主链与变体块事件共用此实现：
 * - event.variantId 存在时，块归属到指定变体（addBlockToVariant）
 * - openBlocks 同时提供显式 ID 查找与无 ID 的 FIFO 回退
 * - 无法解析的 end/error 进入孤儿缓冲，等待 start 或超时兜底
 */
function dispatchBlockEvent(store: ChatStore, event: BackendEvent): void {
  const { type, phase, messageId, blockId, variantId, chunk, payload } = event;

  // Drop events explicitly belonging to another session. Backend streams may
  // outlive a session switch; accepting these late events would append old
  // content into the newly active store (especially when block ids collide).
  if (event.sessionId && event.sessionId !== store.sessionId) {
    console.warn(
      `[EventBridge] Ignoring stale event for session ${event.sessionId}; ` +
        `active session is ${store.sessionId}. type=${type}, phase=${phase}`,
    );
    return;
  }

  // 🔧 调试打点：追踪变体块事件
  if (variantId && phase === 'start') {
    logMultiVariant('adapter', 'handleBlockEventWithVariant_start', {
      type,
      phase,
      variantId,
      messageId,
      blockId,
      hasHandler: eventRegistry.has(type),
    }, 'info');
  }

  // 1. 从注册表获取 Handler（不使用 switch/case 分发事件类型）
  const handler = eventRegistry.get(type);
  if (!handler) {
    if (variantId) {
      logMultiVariant('adapter', 'handleBlockEventWithVariant_no_handler', {
        type,
        variantId,
      }, 'warning');
    } else {
      console.warn(
        `[EventBridge] No handler registered for event type: "${type}". ` +
          `Event will be ignored. To handle this event, register a handler with: ` +
          `eventRegistry.register('${type}', { onStart, onChunk, onEnd, onError })`
      );
    }
    return;
  }

  // 2. 获取事件上下文
  const effectiveMessageId = messageId ?? store.currentStreamingMessageId ?? '';

  if (!effectiveMessageId && phase === 'start') {
    if (variantId) {
      logMultiVariant('adapter', 'handleBlockEventWithVariant_no_messageId', {
        type,
        variantId,
        phase,
      }, 'error');
    } else {
      console.error(
        `[EventBridge] Cannot process 'start' event without messageId. Event:`,
        event
      );
    }
    return;
  }

  const context = getOrCreateContext(store.sessionId, effectiveMessageId);

  if (staleToolEvent(store, context, event)) return;

  switch (phase) {
    case 'start': {
      if (handler.onStart) {
        const existingBlock = blockId ? store.blocks?.get(blockId) : undefined;
        const isRetryRestart = payload?.retry === true || existingBlock?.status === 'error';
        const promoting = existingBlock?.isPreparing && type !== 'tool_call_preparing'
          && payload?.toolCallId === existingBlock.toolCallId;
        let effectiveBlockId: string | undefined;
        if (blockId && isBlockKnown(store, context, blockId) && !isRetryRestart && !promoting) {
          effectiveBlockId = blockId;
          console.warn(
            `[EventBridge] Duplicate '${type}' start for known block, reusing existing: blockId=${blockId}`
          );
        } else {
          if (isRetryRestart && blockId && existingBlock) {
            store.updateBlock?.(blockId, { error: undefined, endedAt: undefined });
            store.updateBlockStatus?.(blockId, 'running');
          }
          // Only a nonzero starting sequence can be overtaken by an earlier
          // start. Record ids before onStart inserts them in the store.
          if (blockId && !existingBlock && event.sequenceId !== undefined
            && (context.blockStarts || (bridgeStates.get(store.sessionId)?.initialBaselineSeqId ?? 0) > 0)) {
            (context.blockStarts ??= new Map()).set(blockId, event.sequenceId);
          }
          effectiveBlockId = startBlock(store, effectiveMessageId, event, handler.onStart);
        }

        if (variantId) {
          logMultiVariant('adapter', 'handleBlockEventWithVariant_block_created', {
            type,
            variantId,
            messageId: effectiveMessageId,
            blockId: effectiveBlockId,
            hasAddBlockToVariant: typeof store.addBlockToVariant === 'function',
          }, effectiveBlockId ? 'success' : 'warning');
        }

        if (effectiveBlockId) {
          trackBlockStart(store, context, event, effectiveBlockId);
          if (variantId) store.addBlockToVariant?.(effectiveMessageId, variantId, effectiveBlockId);

          // 孤儿终止事件回放：end/error 先到、start 后到的场景
          tryApplyOrphanTerminal(store, context, type, effectiveBlockId, variantId);

          // 注：块创建通过同步 set() 立即写入 store，无需强制同步渲染
        }
      }
      break;
    }

    case 'chunk': {
      if (handler.onChunk) {
        // 优先使用事件中的 blockId，否则回退到该 type 最早的未完成块
        const effectiveBlockId = resolveOpenBlockId(context, event);

        if (!effectiveBlockId) {
          console.warn(
            `[EventBridge] Cannot process 'chunk' event without blockId. ` +
              `Event type: "${type}". Make sure 'start' event was processed first.`
          );
          return;
        }

        // 🔧 性能优化：使用 chunkBuffer 批量更新
        // 对于流式内容块（content, thinking），使用缓冲器减少 Store 更新频率
        // ⚠️ 热路径：此分支每个 token 级 chunk 都会执行，禁止无条件日志。
        if ((type === 'content' || type === 'thinking' || type === 'generative_ui') && chunk) {
          const block = context.openBlocks.get(effectiveBlockId);
          const firstText = type !== 'generative_ui' && !!block && !block.receivedText;
          if (firstText) block.receivedText = true;
          // 首段也先入队，避免越过同一块中尚未刷新的内容。
          chunkBuffer.setStore(store);
          chunkBuffer.push(effectiveBlockId, chunk, store.sessionId);
          if (firstText) chunkBuffer.flushBlock(store.sessionId, effectiveBlockId);

          // 🔧 防闪退：定期保存流式块内容到后端
          // 🔧 P2修复：传递 sessionId 支持多会话并发清理
          if (effectiveMessageId) {
            streamingBlockSaver.scheduleBlockSave(
              effectiveBlockId,
              effectiveMessageId,
              type,
              chunk,
              store.sessionId
            );
          }
          // 🚀 P1：流式内容 chunk 不再调度全量会话 autoSave。
          // 流式期间的持久化由 streamingBlockSaver（5s 节流的块级保存）负责，
          // 终态完整保存由 end/error 与 stream_complete 的 forceImmediateSave 保证。
        } else {
          handler.onChunk(store, effectiveBlockId, chunk ?? '');
          // 🚀 性能：空 chunk（如空 content chunk 落进此分支）没有产生新内容，
          // 不调度全量会话保存
          if (chunk) {
            autoSave.scheduleAutoSave(store);
          }
        }
      }
      break;
    }

    case 'end':
    case 'error': {
      const hasTerminalHandler = phase === 'end' ? !!handler.onEnd : !!handler.onError;
      if (!hasTerminalHandler) break;

      const effectiveBlockId = resolveTerminalBlockId(store, context, event);
      if (!effectiveBlockId) {
        // 虚拟块（如审批）终止事件直投：此类 handler 只依赖 blockId 解析目标，
        // 不要求块真实存在。后端的 end/error 事件不携带 messageId，流结束后
        // 事件上下文已按新 messageId 重建，若进孤儿缓冲会在冲刷时因
        // messageId 缺失被静默丢弃——审批栏曾因此永久占位。
        if (blockId && handler.deliverTerminalByBlockId) {
          applyTerminalEvent(store, handler, context, event, blockId);
          autoSave.scheduleAutoSave(store);
          return;
        }
        // 孤儿终止事件：start 可能因 gap 丢失或尚未到达，缓存等待/兜底
        bufferOrphanTerminal(store, context, event);
        return;
      }

      // Flush the final buffered tokens before terminal handlers read the block.
      chunkBuffer.flushBlock(store.sessionId, effectiveBlockId);
      applyTerminalEvent(store, handler, context, event, effectiveBlockId);
      autoSave.scheduleAutoSave(store);
      break;
    }

    default:
      console.warn(`[EventBridge] Unknown event phase: "${phase}"`);
  }
}

// ============================================================================
// 原有事件处理（向后兼容）
// ============================================================================

/**
 * 处理后端事件（向后兼容入口，无序列号检查）
 *
 * 核心事件分发逻辑委托给 dispatchBlockEvent：
 * 禁止使用 switch/case 处理事件类型，通过 eventRegistry 动态查找 Handler。
 *
 * @param store ChatStore 实例
 * @param event 后端事件
 */
export function handleBackendEvent(store: ChatStore, event: BackendEvent): void {
  if (conflictsWithContinuation(store, event)) return;
  dispatchBlockEvent(store, event);
}

// ============================================================================
// 流式完成处理
// ============================================================================

/**
 * 流式完成事件选项
 * 用于传递 stream_complete 事件携带的数据
 */
export interface StreamCompleteOptions {
  /** 关联的消息 ID */
  messageId?: string;
  /** Token 使用统计 */
  usage?: TokenUsage;
}

/**
 * 处理流式完成事件
 * 在所有流式结束后调用，执行清理和强制保存
 *
 * @param store ChatStore 实例
 * @param options 可选的流式完成事件数据（messageId, usage）
 */
export async function handleStreamComplete(
  store: ChatStore,
  options?: StreamCompleteOptions
): Promise<void> {
  logMultiVariant('adapter', 'handleStreamComplete_called', {
    sessionId: store.sessionId,
    messageId: options?.messageId,
    hasUsage: !!options?.usage,
    usage: options?.usage,
  }, 'success');

  // 🆕 Prompt 8: 处理 stream_complete 事件的 token 统计
  // 更新消息的 _meta.usage
  if (options?.messageId && options?.usage) {
    // 🚀 2026-09-24 性能治理：每次流式完成都走的裸 console.log 改走
    // debugLog（debugMasterSwitch 门禁，生产默认关闭零分配），不再在
    // 生产环境为每条流式响应分配 usage 对象 + 控制台序列化。
    debugLog.log(
      '[EventBridge] Token usage received:',
      'messageId=', options.messageId,
      'prompt=', options.usage.promptTokens,
      'completion=', options.usage.completionTokens,
      'total=', options.usage.totalTokens,
      'source=', options.usage.source
    );
    store.updateMessageMeta(options.messageId, { usage: options.usage });
    // 🆕 真实 usage 到达：清除压缩后的水位覆盖值，水位环回到精确数据源
    store.setContextUsageOverride(null);
  }

  // 🔧 P1: 流式终点先冲刷孤儿终止事件（等待中的 end/error 立即走 late-block 兜底），
  // 避免随后的上下文清理把已到达的检索结果静默丢弃
  flushOrphanTerminals(store);

  // 🔧 P1修复：只刷新当前会话的 chunkBuffer（不清理，保留 session 缓冲区供后续复用）
  chunkBuffer.flushSession(store.sessionId);

  // 🔧 清理流式块保存器的累积内容（防止内存泄漏）
  streamingBlockSaver.cleanup(store.sessionId);

  // 清理事件上下文
  clearEventContext(store.sessionId);

  // 清理事件桥接状态
  clearBridgeState(store.sessionId);
  // 清理去重集合，避免新流复用 sequenceId 时被误判重复
  clearProcessedEventIds(store.sessionId);

  // 强制立即保存
  await autoSave.forceImmediateSave(store);

  logMultiVariant('adapter', 'handleStreamComplete_done', {
    sessionId: store.sessionId,
  }, 'success');
}

/**
 * 处理流式中断事件
 * 在用户中断流式时调用
 *
 * @param store ChatStore 实例
 */
export async function handleStreamAbort(store: ChatStore): Promise<void> {
  logMultiVariant('adapter', 'handleStreamAbort_called', {
    sessionId: store.sessionId,
  }, 'warning');

  // 🔧 P1修复：只刷新当前会话的 chunkBuffer（不清理，保留 session 缓冲区供后续复用）
  chunkBuffer.flushSession(store.sessionId);

  // 🔧 清理流式块保存器的累积内容（防止内存泄漏）
  streamingBlockSaver.cleanup(store.sessionId);

  // 清理事件上下文
  clearEventContext(store.sessionId);

  // 清理事件桥接状态
  clearBridgeState(store.sessionId);
  // 清理去重集合，避免新流复用 sequenceId 时被误判重复
  clearProcessedEventIds(store.sessionId);

  // 强制立即保存
  await autoSave.forceImmediateSave(store);

  logMultiVariant('adapter', 'handleStreamAbort_done', {
    sessionId: store.sessionId,
  }, 'warning');
}

// ============================================================================
// 批量事件处理
// ============================================================================

/**
 * 批量处理后端事件（带序列号检测）
 * 用于处理一次性返回的多个事件
 *
 * 🔧 优化：统一使用带序列号检查的处理器
 * 即使事件没有 sequenceId，也能正确处理（向后兼容）
 *
 * @param store ChatStore 实例
 * @param events 后端事件数组
 */
export function handleBackendEvents(
  store: ChatStore,
  events: BackendEvent[]
): void {
  for (const event of events) {
    try {
      handleBackendEventWithSequence(store, event);
    } catch (error) {
      console.error(
        `[EventBridge] Error in batch event processing, type=${event.type}, phase=${event.phase}:`,
        error
      );
    }
  }
}

/**
 * 批量处理后端事件（带序列号检测）
 * 用于处理多变体事件流
 *
 * 🔧 注意：现在 handleBackendEvents 和此函数等价
 * 两者都使用带序列号检查的处理器，保留此函数是为了向后兼容
 *
 * @param store ChatStore 实例
 * @param events 后端事件数组
 */
export function handleBackendEventsWithSequence(
  store: ChatStore,
  events: BackendEvent[]
): void {
  // 直接委托给 handleBackendEvents，两者现在等价
  handleBackendEvents(store, events);
}

// ============================================================================
// 事件构造辅助函数
// ============================================================================

/**
 * 创建 start 事件
 */
export function createStartEvent(
  type: string,
  messageId: string,
  payload?: Record<string, unknown>
): BackendEvent {
  return { type, phase: 'start', messageId, payload };
}

/**
 * 创建 chunk 事件
 */
export function createChunkEvent(
  type: string,
  blockId: string,
  chunk: string
): BackendEvent {
  return { type, phase: 'chunk', blockId, chunk };
}

/**
 * 创建 end 事件
 */
export function createEndEvent(
  type: string,
  blockId: string,
  result?: unknown
): BackendEvent {
  return { type, phase: 'end', blockId, result };
}

/**
 * 创建 error 事件
 */
export function createErrorEvent(
  type: string,
  blockId: string,
  error: string
): BackendEvent {
  return { type, phase: 'error', blockId, error };
}
