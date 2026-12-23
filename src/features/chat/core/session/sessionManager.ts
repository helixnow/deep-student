/**
 * Chat V2 - SessionManager 实现
 *
 * 管理多个 ChatStore 实例，提供 LRU 缓存和生命周期管理。
 * 单例模式，全局唯一实例。
 */

import type { StoreApi } from 'zustand';
import type { ChatStore } from '../types';
import { createChatStore } from '../store/createChatStore';
import { isSourceInPendingReferences, revokeAttachmentBlobUrls } from '../store/attachmentBlobUtils';
import { closedDraftUsesSource } from '../store/queueDraftStorage';
import { autoSave } from '../middleware/autoSave';
import { chunkBuffer } from '../middleware/chunkBuffer';
import {
  clearProcessedEventIds,
  clearBridgeState,
  clearEventContext,
} from '../middleware/eventBridge';
import { clearVariantDebounceTimersForSession } from '../store/variantActions';
import { readBlockingInteraction } from '../types/queue';
import { adapterManager } from '../../adapters/AdapterManager';
import type {
  ISessionManager,
  CreateSessionOptions,
  SessionManagerEvent,
  SessionManagerListener,
  SessionMeta,
} from './types';
import { sessionSwitchPerf } from '../../debug/sessionSwitchPerf';

// ============================================================================
// SessionManager 实现
// ============================================================================

interface SessionDestroyOperation {
  store: StoreApi<ChatStore>;
  cancelled: boolean;
  promise: Promise<void>;
}

interface SessionEvictionAttempt {
  adapterGeneration: number;
}

export class SessionManagerImpl implements ISessionManager {
  /** 会话 Store 缓存 */
  private sessions = new Map<string, StoreApi<ChatStore>>();

  /** 会话元数据 */
  private sessionMeta = new Map<string, SessionMeta>();

  /** LRU 顺序（从旧到新） */
  private lruOrder: string[] = [];

  /** 最大缓存数 */
  private maxSessions = 10;

  /** 事件监听器 */
  private listeners = new Set<SessionManagerListener>();

  /** 流式状态订阅取消函数 */
  private streamingUnsubscribers = new Map<string, () => void>();

  /** 阻塞交互状态订阅取消函数 */
  private blockingInteractionUnsubscribers = new Map<string, () => void>();

  /**
   * [FIX-LRU-EVICTION] Sessions with save-before-eviction in progress.
   *
   * Trade-off: We keep evictLRU() synchronous (getOrCreate is called inside
   * React useMemo and cannot become async) but defer cache deletion until the
   * autoSave promise settles. While a session is in this map it is still in
   * `this.sessions` (so the store is reachable) but is excluded from LRU
   * candidate selection and from the "effective size" calculation. If the user
   * navigates back to a pending-eviction session before save finishes, the
   * eviction is cancelled and the session stays in cache.
   */
  private pendingEvictions = new Map<string, SessionEvictionAttempt>();

  /** 销毁保存阶段中的会话；同 ID 重开会取消尚未进入摘除阶段的销毁。 */
  private destroyingSessions = new Map<string, SessionDestroyOperation>();

  /** [FIX-P1-26] Current active session ID */
  private currentSessionId: string | null = null;

  // ========== 会话管理 ==========

  /**
   * 获取或创建会话 Store
   */
  getOrCreate(
    sessionId: string,
    options?: CreateSessionOptions
  ): StoreApi<ChatStore> {
    // 📊 性能打点：记录 store_get_or_create 阶段
    sessionSwitchPerf.mark('store_get_or_create', {
      currentSize: this.sessions.size,
      maxSize: this.maxSessions,
    });

    // 1. 已存在则返回并更新 LRU
    const existingStore = this.sessions.get(sessionId);
    if (existingStore) {
      const destruction = this.destroyingSessions.get(sessionId);
      if (destruction?.store === existingStore && !destruction.cancelled) {
        destruction.cancelled = true;
        existingStore.getState().setSessionClosing?.(false);
        console.log(`[SessionManager] Cancelled destroy for re-accessed session: ${sessionId}`);
      }
      // [FIX-LRU-EVICTION] Cancel pending eviction if user navigates back
      if (this.pendingEvictions.has(sessionId)) {
        this.pendingEvictions.delete(sessionId);
        console.log(`[SessionManager] Cancelled pending eviction for re-accessed session: ${sessionId}`);
      }
      this.touch(sessionId);
      // 📊 性能打点：缓存命中
      sessionSwitchPerf.mark('store_get_or_create', {
        cacheHit: true,
        sessionId,
        currentSize: this.sessions.size,
      });
      return existingStore;
    }
    
    // 📊 性能打点：缓存未命中
    sessionSwitchPerf.mark('store_get_or_create', {
      cacheHit: false,
      sessionId,
      currentSize: this.sessions.size,
    });

    // 2. 检查是否需要淘汰
    // [FIX-LRU-EVICTION] Use effective size: pending evictions are already
    // "logically freed" even though they are still in the Map until save completes.
    // Busy / leased sessions may have temporarily exceeded the cap. Reclaim
    // all available excess before adding one more, not just a single entry.
    while (this.sessions.size - this.pendingEvictions.size >= this.maxSessions) {
      if (!this.evictLRU()) break;
    }

    // 3. 创建新 Store
    const store: StoreApi<ChatStore> = createChatStore(sessionId, (sourceId) => {
      for (const otherStore of this.sessions.values()) {
        const state = otherStore.getState();
        // Queued messages and folder snapshots survive clearing loose attachments.
        if (isSourceInPendingReferences(state, sourceId)
          || (otherStore !== store && state.attachments.some(attachment => attachment.sourceId === sourceId))) {
          return true;
        }
      }
      return closedDraftUsesSource(sourceId, id => this.sessions.has(id));
    });
    this.sessions.set(sessionId, store);

    // 4. 记录元数据
    const meta: SessionMeta = {
      sessionId,
      createdAt: Date.now(),
      lastAccessedAt: Date.now(),
      mode: options?.mode ?? 'chat',
    };
    this.sessionMeta.set(sessionId, meta);

    // 5. 更新 LRU
    this.lruOrder.push(sessionId);

    // 6. 订阅运行时状态变化（流式 / 阻塞交互）
    this.subscribeToRuntimeState(sessionId, store);

    // 7. 发送事件（延迟到微任务，避免在 React render 中同步触发 setState）
    queueMicrotask(() => {
      this.emit({ type: 'session-created', sessionId });
    });

    // 8. 可选：预加载历史
    if (options?.preload) {
      store.getState().loadSession(sessionId).catch((err) => {
        console.error(`[SessionManager] Failed to preload session ${sessionId}:`, err);
      });
    }

    // 保存 initConfig 到元数据，供 TauriAdapter 使用
    if (options?.mode && options.initConfig) {
      meta.pendingInitConfig = options.initConfig;
      console.log(`[SessionManager] Saved pending initConfig for session ${sessionId}`);
    }

    return store;
  }

  /**
   * 仅获取会话 Store（不创建）
   */
  get(sessionId: string): StoreApi<ChatStore> | undefined {
    const store = this.sessions.get(sessionId);
    if (store) {
      this.touch(sessionId);
    }
    return store;
  }

  /** 只读查看缓存，不把推测性访问计入 LRU。 */
  peek(sessionId: string): StoreApi<ChatStore> | undefined {
    return this.sessions.get(sessionId);
  }

  /**
   * 检查会话是否存在
   */
  has(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /**
   * 销毁会话
   * 
   * 销毁前会确保数据被保存，防止数据丢失。
   * [FIX-MULTI-SESSION] 同步销毁 AdapterManager 中的适配器
   */
  destroy(sessionId: string): Promise<void> {
    // [FIX-RACE] Cancel pending eviction to prevent double cleanup:
    // If finalizeEviction runs after destroy has already cleaned up,
    // it would attempt to delete/cleanup resources a second time.
    this.pendingEvictions.delete(sessionId);

    const existingOperation = this.destroyingSessions.get(sessionId);
    if (existingOperation && !existingOperation.cancelled) {
      return existingOperation.promise;
    }

    const store = this.sessions.get(sessionId);
    if (!store) return Promise.resolve();

    let resolveOperation!: () => void;
    let rejectOperation!: (error: unknown) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolveOperation = resolve;
      rejectOperation = reject;
    });
    const operation: SessionDestroyOperation = {
      store,
      cancelled: false,
      promise,
    };
    this.destroyingSessions.set(sessionId, operation);

    void this.performDestroy(sessionId, operation).then(
      () => {
        if (this.destroyingSessions.get(sessionId) === operation) {
          this.destroyingSessions.delete(sessionId);
        }
        resolveOperation();
      },
      (error) => {
        if (this.destroyingSessions.get(sessionId) === operation) {
          this.destroyingSessions.delete(sessionId);
          store.getState().setSessionClosing?.(false);
        }
        rejectOperation(error);
      }
    );

    return promise;
  }

  private async performDestroy(
    sessionId: string,
    operation: SessionDestroyOperation
  ): Promise<void> {
    const { store } = operation;

    // abortStream can synchronously return to idle and start the next item.
    // Park uncommitted work before that transition, even if re-access later
    // cancels the final save. Keep the store usable until removal is certain.
    store.getState().setSessionClosing?.(true);
    if (operation.cancelled) return;
    const state = store.getState();

    // 如果正在流式，先中断
    if (state.sessionStatus === 'streaming') {
      await state.abortStream();
      if (operation.cancelled) return;
    }

    // [FIX-P1] Flush and cleanup chunkBuffer for current session
    // Ensure all data is persisted, then release buffer resources
    chunkBuffer.flushAndCleanupSession(sessionId);
    
    // 执行最终保存（会等待任何正在进行的保存完成）
    try {
      await autoSave.forceImmediateSave(store.getState());
    } catch (error: unknown) {
      console.error(`[SessionManager] Final save failed for session ${sessionId}:`, error);
      // 继续销毁流程，但记录错误
    }

    if (operation.cancelled) return;

    // 动态模块必须在摘除 Store 前完成；否则迟到的回调会清掉同 ID 新代状态。
    try {
      const { clearSessionSkills } = await import('../../skills/progressiveDisclosure');
      if (operation.cancelled) return;
      clearSessionSkills(sessionId);
    } catch (err: unknown) {
      console.error(`[SessionManager] Failed to clear skills for session ${sessionId}:`, err);
    }

    try {
      const { invalidateFrozenSessionSystemPrefix } = await import('../../adapters/tauri/sendOptions');
      if (operation.cancelled) return;
      invalidateFrozenSessionSystemPrefix(sessionId);
    } catch (err: unknown) {
      console.error(
        `[SessionManager] Failed to clear frozen system prefix for session ${sessionId}:`,
        err
      );
    }

    if (operation.cancelled || this.sessions.get(sessionId) !== store) return;

    // 🔧 P0 定时器竞态修复：摘除 store 前统一取消运行时定时器。
    // 出队 breather（queueActions 300ms setTimeout）与操作锁看门狗
    // （messageActions lockWatchdog）都是闭包定时器，不随 Map 摘除失效；
    // 不取消则 destroy 后仍会写入僵尸 store，甚至触发新一轮出队发送。
    try {
      store.getState().disposeRuntimeTimers?.();
    } catch (err: unknown) {
      console.error(`[SessionManager] Failed to dispose runtime timers for session ${sessionId}:`, err);
    }

    // [FIX-P3] Cleanup all auto-save related state
    autoSave.cleanup(sessionId);

    // [FIX-P1] Cleanup event-related state to prevent memory leaks
    clearProcessedEventIds(sessionId);
    clearBridgeState(sessionId);
    clearEventContext(sessionId);

    // [FIX-P1-2026-01-11] Cleanup variant debounce timers (scoped to this session)
    clearVariantDebounceTimersForSession(sessionId);

    // 取消运行时状态订阅
    const streamingUnsubscribe = this.streamingUnsubscribers.get(sessionId);
    if (streamingUnsubscribe) {
      streamingUnsubscribe();
      this.streamingUnsubscribers.delete(sessionId);
    }

    const blockingUnsubscribe = this.blockingInteractionUnsubscribers.get(sessionId);
    if (blockingUnsubscribe && blockingUnsubscribe !== streamingUnsubscribe) {
      blockingUnsubscribe();
    }
    this.blockingInteractionUnsubscribers.delete(sessionId);

    // 同步摘除 Store 和 Adapter。此后同 ID 可创建新代，旧 cleanup 不再修改 Map。
    const adapterEntry = adapterManager.get(sessionId);
    const adapterCleanup = adapterEntry
      ? adapterManager.destroy(sessionId, adapterEntry.generation)
      : Promise.resolve();
    this.sessions.delete(sessionId);
    this.sessionMeta.delete(sessionId);
    this.lruOrder = this.lruOrder.filter((id) => id !== sessionId);
    if (this.destroyingSessions.get(sessionId) === operation) {
      this.destroyingSessions.delete(sessionId);
    }

    revokeAttachmentBlobUrls(store.getState().attachments);
    this.emit({ type: 'session-destroyed', sessionId });

    await adapterCleanup;
  }

  /**
   * 销毁所有会话
   */
  async destroyAll(): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.destroy(id)));
  }

  // ========== Current Session Management ==========

  /**
   * [FIX-P1-26] Set current active session ID
   * Called by UI layer when switching sessions
   */
  setCurrentSessionId(sessionId: string | null): void {
    this.currentSessionId = sessionId;
    if (sessionId) {
      this.pendingEvictions.delete(sessionId);
    }
    console.log('[SessionManager] setCurrentSessionId:', sessionId);
    this.emit({ type: 'current-session-changed', sessionId: sessionId ?? '' });
  }

  /**
   * [FIX-P1-26] Get current active session ID
   * Used to determine which session to inject context into
   */
  getCurrentSessionId(): string | null {
    return this.currentSessionId;
  }

  // ========== 状态查询 ==========

  /**
   * 获取所有正在流式的会话 ID
   */
  getActiveStreamingSessions(): string[] {
    return [...this.sessions.entries()]
      .filter(([_, store]) => store.getState().sessionStatus === 'streaming')
      .map(([id]) => id);
  }

  /**
   * 获取当前缓存的会话数量
   */
  getSessionCount(): number {
    return this.sessions.size;
  }

  /**
   * 获取所有会话 ID
   */
  getAllSessionIds(): string[] {
    return [...this.sessions.keys()];
  }

  /**
   * 获取会话元数据（内部使用）
   */
  getSessionMeta(sessionId: string): SessionMeta | undefined {
    return this.sessionMeta.get(sessionId);
  }

  /**
   * 清除待执行的初始化配置（TauriAdapter 调用）
   */
  clearPendingInitConfig(sessionId: string): void {
    const meta = this.sessionMeta.get(sessionId);
    if (meta) {
      delete meta.pendingInitConfig;
    }
  }

  // ========== LRU 管理 ==========

  /**
   * 更新 LRU 顺序
   */
  touch(sessionId: string): void {
    // 移到末尾（最新）
    this.lruOrder = this.lruOrder.filter((id) => id !== sessionId);
    this.lruOrder.push(sessionId);

    // 更新元数据
    const meta = this.sessionMeta.get(sessionId);
    if (meta) {
      meta.lastAccessedAt = Date.now();
    }
  }

  /**
   * 设置最大缓存数
   */
  setMaxSessions(max: number): void {
    const previousMax = this.maxSessions;
    this.maxSessions = max;
    // [FIX-LRU-EVICTION] Use effective size (pending evictions are already logically freed).
    // Break if evictLRU returns false (no evictable candidate) to avoid infinite loop.
    while (this.sessions.size - this.pendingEvictions.size > this.maxSessions) {
      if (!this.evictLRU()) break;
    }
    if (previousMax !== max) {
      this.emit({ type: 'max-sessions-changed', sessionId: '' });
    }
  }

  /**
   * 获取最大缓存数
   */
  getMaxSessions(): number {
    return this.maxSessions;
  }

  // ========== 事件订阅 ==========

  /**
   * 订阅会话变化事件
   */
  subscribe(listener: SessionManagerListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // ========== 私有方法 ==========

  /**
   * 淘汰最久未使用的会话（非 streaming、非 pending eviction）
   *
   * [FIX-LRU-EVICTION] This method stays synchronous (callers like getOrCreate
   * are used inside React useMemo). Instead of deleting the session immediately,
   * we mark it as "pending eviction" and wait for the autoSave promise to settle
   * before removing from cache. This prevents data loss when the save is slow or
   * fails — the session remains accessible in cache until we know the save
   * succeeded (or failed with an error log).
   *
   * @returns true if an eviction was initiated, false if no candidate found
   */
  private evictLRU(): boolean {
    // 找到最久未使用且非 streaming、非 pending eviction 的会话
    for (const sessionId of this.lruOrder) {
      const store = this.sessions.get(sessionId);
      const state = store?.getState();
      const isCurrentSession = this.currentSessionId === sessionId;
      const adapterEntry = adapterManager.get(sessionId);
      const isMatureAdapterCache = adapterEntry !== undefined;
      const hasActiveAdapterLease = (adapterEntry?.refCount ?? 0) > 0;
      const isRuntimeBusy = !!state && this.isRuntimeBusyForEviction(state);
      if (
        store &&
        !isCurrentSession &&
        isMatureAdapterCache &&
        !hasActiveAdapterLease &&
        !isRuntimeBusy &&
        !this.destroyingSessions.has(sessionId) &&
        !this.pendingEvictions.has(sessionId)
      ) {
        console.log(`[SessionManager] Evicting LRU session: ${sessionId}`);

        // Mark as pending — prevents re-selection and adjusts effective size
        const evictionToken: SessionEvictionAttempt = {
          adapterGeneration: adapterEntry.generation,
        };
        this.pendingEvictions.set(sessionId, evictionToken);

        // Flush chunk buffer synchronously so all buffered data is available for save
        chunkBuffer.flushAndCleanupSession(sessionId);

        // Save data, then finalize eviction (cleanup + cache removal)
        autoSave
          .forceImmediateSave(store.getState())
          .then(() => {
            this.finalizeEviction(sessionId, evictionToken);
          })
          .catch((error) => {
            console.error(
              `[SessionManager] Save failed during eviction for session ${sessionId}, finalizing anyway to prevent cache growth:`,
              error
            );
            // 即使保存失败也完成淘汰，防止 sessions Map 无上限增长
            this.finalizeEviction(sessionId, evictionToken);
          });

        return true;
      }
    }

    // 如果所有会话都在 streaming 或 pending eviction，警告但不淘汰
    console.warn(
      '[SessionManager] All sessions are streaming or pending eviction, cannot evict'
    );
    return false;
  }

  /**
   * [FIX-LRU-EVICTION] Complete the eviction after save settles.
   *
   * If the user navigated back to this session while save was in flight,
   * `pendingEvictions` will no longer contain the ID and we skip cleanup
   * (the save still ran — good for data safety — but the session stays in cache).
   */
  private finalizeEviction(
    sessionId: string,
    evictionToken: SessionEvictionAttempt
  ): void {
    // Eviction was cancelled (session re-accessed via getOrCreate) — keep it
    if (this.pendingEvictions.get(sessionId) !== evictionToken) {
      console.log(
        `[SessionManager] Eviction cancelled for re-accessed session: ${sessionId}, skipping cleanup`
      );
      return;
    }

    // 状态可能在 save 期间变化；最终摘除前必须再次验证保护条件。
    const currentAdapterEntry = adapterManager.get(sessionId);
    const currentStore = this.sessions.get(sessionId);
    if (
      !currentStore ||
      this.currentSessionId === sessionId ||
      this.isRuntimeBusyForEviction(currentStore.getState()) ||
      (currentAdapterEntry?.refCount ?? 0) > 0 ||
      (currentAdapterEntry !== undefined &&
        currentAdapterEntry.generation !== evictionToken.adapterGeneration)
    ) {
      this.pendingEvictions.delete(sessionId);
      console.log(
        `[SessionManager] Eviction cancelled for active session: ${sessionId}`
      );
      return;
    }

    this.pendingEvictions.delete(sessionId);

    // 🔧 P0 定时器竞态修复：淘汰摘除前统一取消运行时定时器（同 performDestroy）
    try {
      currentStore.getState().disposeRuntimeTimers?.();
    } catch (err: unknown) {
      console.error(`[SessionManager] Failed to dispose runtime timers for session ${sessionId}:`, err);
    }

    // Cleanup auto-save state
    autoSave.cleanup(sessionId);

    // Cleanup event-related state to prevent memory leaks
    clearProcessedEventIds(sessionId);
    clearBridgeState(sessionId);
    clearEventContext(sessionId);

    // Cleanup variant debounce timers (scoped to this session)
    clearVariantDebounceTimersForSession(sessionId);

    // 渐进披露：清理已加载的 Skills 状态
    try {
      import('../../skills/progressiveDisclosure').then(({ clearSessionSkills }) => {
        // 同 ID 已重开时，新代会复用该 key；迟到的旧淘汰不能清理新代状态。
        if (!this.sessions.has(sessionId)) {
          clearSessionSkills(sessionId);
        }
      });
    } catch (err: unknown) {
      console.error(
        `[SessionManager] Failed to clear skills for session ${sessionId}:`,
        err
      );
    }

    // 清理会话冻结的系统提示词前缀缓存
    try {
      import('../../adapters/tauri/sendOptions')
        .then(({ invalidateFrozenSessionSystemPrefix }) => {
          if (!this.sessions.has(sessionId)) {
            invalidateFrozenSessionSystemPrefix(sessionId);
          }
        })
        .catch((err: unknown) => {
          console.error(
            `[SessionManager] Failed to clear frozen system prefix for session ${sessionId}:`,
            err
          );
        });
    } catch (err: unknown) {
      console.error(
        `[SessionManager] Failed to clear frozen system prefix for session ${sessionId}:`,
        err
      );
    }

    // Destroy adapter with retry on failure
    const destroyAdapterWithRetry = async (retries = 2) => {
      for (let i = 0; i <= retries; i++) {
        try {
          await adapterManager.destroy(sessionId, evictionToken.adapterGeneration);
          return;
        } catch (err: unknown) {
          if (i === retries) {
            console.error(
              `[SessionManager] Adapter cleanup failed after ${retries + 1} attempts for ${sessionId}:`,
              err
            );
          } else {
            console.warn(
              `[SessionManager] Adapter cleanup attempt ${i + 1} failed for ${sessionId}, retrying...`
            );
            await new Promise((r) => setTimeout(r, 100));
          }
        }
      }
    };
    destroyAdapterWithRetry();

    // 取消流式状态订阅
    const unsubscribe = this.streamingUnsubscribers.get(sessionId);
    if (unsubscribe) {
      unsubscribe();
      this.streamingUnsubscribers.delete(sessionId);
    }

    // 🔧 修复：blockingInteractionUnsubscribers 与 streaming 共享同一个退订函数，
    // 此前淘汰路径只清 streamingUnsubscribers，导致该 Map 条目随每次淘汰累积
    const blockingUnsubscribe = this.blockingInteractionUnsubscribers.get(sessionId);
    if (blockingUnsubscribe && blockingUnsubscribe !== unsubscribe) {
      blockingUnsubscribe();
    }
    this.blockingInteractionUnsubscribers.delete(sessionId);

    // 从缓存移除
    this.sessions.delete(sessionId);
    this.sessionMeta.delete(sessionId);
    this.lruOrder = this.lruOrder.filter((id) => id !== sessionId);

    revokeAttachmentBlobUrls(currentStore.getState().attachments);
    this.emit({ type: 'session-evicted', sessionId });
  }

  private isRuntimeBusyForEviction(state: ChatStore): boolean {
    return (
      state.sessionStatus !== 'idle' ||
      // Preparing the request or steering an external turn can leave the
      // session idle with no adapter lease. Eviction would cancel that send.
      !!state.preparingQueuedMessage ||
      !!state.queuedMessages?.some(item => item.status === 'steering') ||
      (state.dequeuing && state.queuedMessages.length > 0) ||
      // A quota failure can leave the only copy of a draft in this store.
      (state.queueDraftSaveFailed && (state.unsentDrafts.length > 0 || state.queuedMessages.length > 0)) ||
      state.attachments.some((attachment) => attachment.status === 'uploading') ||
      // 🔧 P0-3 读路径收敛：经 readBlockingInteraction 单一入口读取，
      // 兼容 pendingBlockingInteraction（SSOT）与 pendingApprovalRequest（旧镜像）
      readBlockingInteraction(state) !== null ||
      state.activeBlockIds.size > 0 ||
      Array.from(state.blocks.values()).some(
        (block) => block.status === 'running' || block.status === 'pending'
      )
    );
  }

  /**
   * 订阅会话的流式状态变化
   *
   * 🚀 P1：使用 subscribeWithSelector 的选择器订阅替代全量 subscribe。
   * 流式期间每帧 chunk flush 都会触发一次 set，全量监听让每个会话的
   * 运行时订阅都在热路径上空转；选择器订阅只在派生布尔值翻转时进入回调。
   * createChatStore 创建的 Store 均带 subscribeWithSelector 中间件。
   */
  private subscribeToRuntimeState(
    sessionId: string,
    store: StoreApi<ChatStore>
  ): void {
    const selectorStore = store as unknown as {
      subscribe<U>(
        selector: (state: ChatStore) => U,
        listener: (selected: U, previous: U) => void
      ): () => void;
    };

    const unsubscribeStreaming = selectorStore.subscribe(
      (state) => state.sessionStatus === 'streaming',
      (isStreaming) => {
        this.emit({
          type: 'streaming-change',
          sessionId,
          isStreaming,
        });
      }
    );

    const unsubscribeBlocking = selectorStore.subscribe(
      // 🔧 P0-3 读路径收敛：经 readBlockingInteraction 单一入口读取
      (state) => readBlockingInteraction(state) !== null,
      (hasBlockingInteraction) => {
        this.emit({
          type: 'blocking-interaction-change',
          sessionId,
          hasBlockingInteraction,
        });
      }
    );

    this.streamingUnsubscribers.set(sessionId, unsubscribeStreaming);
    this.blockingInteractionUnsubscribers.set(sessionId, unsubscribeBlocking);
  }

  /**
   * 发送事件给所有监听器
   */
  private emit(event: SessionManagerEvent): void {
    this.listeners.forEach((listener) => {
      try {
        listener(event);
      } catch (err: unknown) {
        console.error('[SessionManager] Listener error:', err);
      }
    });
  }
}

// ============================================================================
// 单例导出
// ============================================================================

/**
 * SessionManager 单例实例
 */
export const sessionManager: ISessionManager = new SessionManagerImpl();

/**
 * 获取 SessionManager 实例
 * @deprecated 直接使用 sessionManager
 */
export function getSessionManager(): ISessionManager {
  return sessionManager;
}

// ============================================================================
// 🆕 P1防闪退：紧急保存函数注册
// ============================================================================

/**
 * 紧急保存所有活跃会话
 * 
 * 在 beforeunload/visibilitychange 时由 main.tsx 调用。
 * beforeunload 同步触发；显式退出时等待所有保存完成。
 */
async function emergencySaveAllSessions(): Promise<void> {
  const activeSessions = sessionManager.getAllSessionIds();
  const pending: Promise<unknown>[] = [];
  
  console.log(`[SessionManager] 🆘 Emergency save triggered for ${activeSessions.length} sessions`);
  
  for (const sessionId of activeSessions) {
    try {
      // 同步 flush chunkBuffer 确保流式数据写入 store
      try {
        chunkBuffer.flushSession(sessionId);
      } catch {
        // chunkBuffer flush 失败不阻塞保存
      }
      const store = sessionManager.get(sessionId);
      if (store) {
        pending.push(autoSave.forceImmediateSave(store.getState()).catch((err) => {
          console.warn(`[SessionManager] Emergency save failed for ${sessionId}:`, err);
        }));
      }
    } catch (err: unknown) {
      console.warn(`[SessionManager] Emergency save error for ${sessionId}:`, err);
    }
  }
  await Promise.all(pending);
}

// 注册到 window 对象，供 main.tsx 调用
if (typeof window !== 'undefined') {
  (window as any).__CHAT_V2_EMERGENCY_SAVE__ = {
    emergencySave: emergencySaveAllSessions,
  };
}
