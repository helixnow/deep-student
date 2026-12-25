/**
 * 全局云同步运行状态
 *
 * 云同步有多个 UI 入口（设置页 SyncSettingsSection、数据治理面板 SyncTab 等），
 * 此前各入口用组件内 useState 各自维护 isSyncing，彼此不可见，用户可以在
 * 两个页面同时触发同步。后端已用 try_acquire 全局锁兜底（第二个请求立即
 * 失败），本 store 让所有入口共享同一份"正在同步"状态：
 * - 同步进行中时所有入口的按钮统一禁用；
 * - 重复触发在前端即被拦截，无需等后端报错。
 */
import { create } from 'zustand';
import { generateId } from '@/utils/common';
import { addTypedEventListener } from '@/events/registry';
import { notifyLearningSync } from '@/events/learningSync';
import { useSystemStatusStore } from './systemStatusStore';
import {
  persist,
  type PersistStorage,
  type StorageValue,
} from 'zustand/middleware';

import {
  SYNC_PROGRESS_EVENT,
  type MergeStrategy,
  type SyncProgress,
} from '@/types/dataGovernance';

const UNRESOLVED_CONFLICTS_STORAGE_KEY = 'dstu-unresolved-conflicts-v1';
export const SYNC_MERGE_STRATEGY_SETTING_KEY = 'sync.merge_strategy';
export const SYNC_MERGE_STRATEGY_STORAGE_KEY = 'ds.sync.mergeStrategy.v1';

const VALID_MERGE_STRATEGIES: ReadonlySet<MergeStrategy> = new Set<MergeStrategy>([
  'keep_latest',
  'keep_local',
  'use_cloud',
  'manual',
]);

function isValidMergeStrategy(value: unknown): value is MergeStrategy {
  return typeof value === 'string' && VALID_MERGE_STRATEGIES.has(value as MergeStrategy);
}

function readPersistedMergeStrategy(): MergeStrategy | undefined {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    const raw = window.localStorage.getItem(SYNC_MERGE_STRATEGY_STORAGE_KEY);
    return isValidMergeStrategy(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
}

function writePersistedMergeStrategy(strategy: MergeStrategy): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(SYNC_MERGE_STRATEGY_STORAGE_KEY, strategy);
  } catch {
    // Best effort persistence across reload
  }
}

// This marker is a request for user review, never a policy to submit. It
// also pauses an already-open peer's timer and survives reopening settings.
export const SYNC_STRATEGY_REVIEW_KEY = 'ds.sync.mergeStrategyReview.v1';
// Only the review marker accepts the compact fallback. The host policy and
// its cache always use the original strategy names.
const REVIEW_CODES: Record<MergeStrategy, string> = {
  keep_latest: 'n', keep_local: 'l', use_cloud: 'c', manual: 'm',
};
let unsavedReview: { requested: MergeStrategy; previous: MergeStrategy | null | undefined } | null = null;

function sharedReviewMarker(): string | null | undefined {
  try {
    return window.localStorage.getItem(SYNC_STRATEGY_REVIEW_KEY);
  } catch {
    return undefined;
  }
}

function storedReview(): MergeStrategy | null | undefined {
  const failed = sharedReviewMarker();
  if (failed === undefined) return undefined;
  if (isValidMergeStrategy(failed)) return failed;
  return [...VALID_MERGE_STRATEGIES].find(strategy => REVIEW_CODES[strategy] === failed) ?? null;
}

function readStrategyReview(fallback: MergeStrategy | null = null): MergeStrategy | null {
  const shared = storedReview();
  if (unsavedReview) {
    if (!shared || shared === unsavedReview.previous) return unsavedReview.requested;
    // A peer published a different pending choice while this page was open.
    unsavedReview = null;
  }
  return shared === undefined ? fallback : shared;
}

function writeStrategyReview(failed: MergeStrategy | null): void {
  unsavedReview = null;
  if (!failed) {
    try { window.localStorage.removeItem(SYNC_STRATEGY_REVIEW_KEY); } catch { /* unavailable */ }
    return;
  }
  const publish = (value: string) => {
    try {
      window.localStorage.setItem(SYNC_STRATEGY_REVIEW_KEY, value);
      return true;
    } catch {
      return false;
    }
  };
  if (publish(failed)) return;

  // Reclaim the binding's space and revoke locally too. Do not let the
  // persist middleware refill the freed space with a disabled snapshot.
  try { window.localStorage.removeItem(AUTO_SYNC_STORAGE_KEY); } catch { /* unavailable */ }
  applyingAutoSyncSnapshot = true;
  try {
    useAutoSyncStore.getState().setEnabled(false);
  } finally {
    applyingAutoSyncSnapshot = false;
  }
  if (publish(failed) || readStrategyReview() === failed) return;
  // A host-backed cache can be rebuilt. Prefer a marker older clients read.
  if (readPersistedMergeStrategy()) {
    try { window.localStorage.removeItem(SYNC_MERGE_STRATEGY_STORAGE_KEY); } catch { /* unavailable */ }
    if (publish(failed)) return;
  }
  // Replace even the shortest old value in place. Removing it first would
  // briefly let a peer submit without reviewing a failed save.
  if (!publish(REVIEW_CODES[failed])) unsavedReview = { requested: failed, previous: storedReview() };
}

type StrategySnapshot = Readonly<{ value: MergeStrategy; updatedAt: string }> | null;

function sameStrategySnapshot(displayed: StrategySnapshot | undefined, current: StrategySnapshot): boolean {
  return displayed !== undefined && displayed?.value === current?.value && displayed?.updatedAt === current?.updatedAt;
}

async function readStrategySnapshot(): Promise<StrategySnapshot> {
  const { invoke } = await import('@tauri-apps/api/core');
  const rows = await invoke<unknown>('get_settings_by_prefix', { prefix: SYNC_MERGE_STRATEGY_SETTING_KEY });
  if (!Array.isArray(rows)) throw new Error('Invalid settings response');
  let snapshot: StrategySnapshot = null;
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 3 || typeof row[0] !== 'string') {
      throw new Error('Invalid settings row');
    }
    if (row[0] !== SYNC_MERGE_STRATEGY_SETTING_KEY) continue;
    const [, value, updatedAt] = row;
    if (snapshot || !isValidMergeStrategy(value) || typeof updatedAt !== 'string' || !updatedAt.trim()) {
      throw new Error('Invalid sync strategy snapshot');
    }
    snapshot = Object.freeze({ value, updatedAt });
  }
  return snapshot;
}

let mergeStrategyWrite: Promise<{ value: MergeStrategy; saved: boolean }> | null = null;
// A confirmation dismisses this page's review only for the row it showed.
// Keep that link through the first submission without publishing it to peers.
let confirmedReview: { snapshot: StrategySnapshot; requested: MergeStrategy } | null = null;
const invalidatedPreflights = new WeakSet<AbortSignal>();
let mergeStrategyHydrated = false;
let mergeStrategyHydratePromise: Promise<MergeStrategy> | null = null;

/** 仅供测试：复位合并策略回水状态 */
export function __resetSyncStrategyHydrationForTests(): void {
  mergeStrategyWrite = null;
  confirmedReview = null;
  unsavedReview = null;
  mergeStrategyHydrated = false;
  mergeStrategyHydratePromise = null;
  const failedStrategy = readStrategyReview();
  useGlobalSyncStore.setState({
    setSyncStrategy: selectionForView(undefined),
    failedStrategy,
    strategySave: failedStrategy ? 'failed' : null,
    strategyReviewCheck: null,
  });
}

function readPersistedUnresolvedConflictCount(): number {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return 0;
    const raw = window.localStorage.getItem(UNRESOLVED_CONFLICTS_STORAGE_KEY);
    if (!raw) return 0;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

function writePersistedUnresolvedConflictCount(count: number): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    const safe = Number.isFinite(count) && count > 0 ? Math.trunc(count) : 0;
    if (safe === 0) {
      window.localStorage.removeItem(UNRESOLVED_CONFLICTS_STORAGE_KEY);
    } else {
      window.localStorage.setItem(UNRESOLVED_CONFLICTS_STORAGE_KEY, String(safe));
    }
  } catch {
    // Best effort persistence across reload
  }
}

export type UnresolvedConflictPerDb = Record<string, { groups: number; rows: number }>;

interface GlobalSyncState {
  /** 是否有同步正在进行（任意入口触发的都算） */
  isSyncing: boolean;
  /** 触发当前同步的入口标识（用于调试与提示） */
  source: string | null;
  /**
   * 当前（或最近一次失败）同步的进度（#447）。
   *
   * 进度与 isSyncing 同在全局 store：设置页各栏目是 lazy + 条件渲染，切换
   * 栏目会卸载同步面板；进度若放在组件局部 state，切回来时按钮仍灰（全局
   * isSyncing 为 true）而进度区一片空白，用户误以为卡死并重启 App。
   * 由应用级进度事件监听（ensureSyncProgressListener）持续写入，与哪个
   * 页面组件挂载无关。
   */
  progress: SyncProgress | null;
  /** 已发出取消请求、等待后端协作式停止（新同步开始时复位） */
  cancelRequested: boolean;
  /** A distinct object for each cancellable step. Once committed, only status checks remain. */
  cancelTarget: { preflight?: AbortController } | null;
  /** 未解决记录级冲突组数（跨 toast 消失与页面刷新持久化，供全局入口持续提醒） */
  unresolvedConflictCount: number;
  /** 各数据库未解决冲突分布 */
  unresolvedConflictPerDb: UnresolvedConflictPerDb;
  /** 云存储配置表单是否存在未保存的草稿改动（用于阻止立即同步误用旧凭据） */
  hasUnsavedCloudDraft: boolean;
  /** 外部全局冲突角标触发的跳转序号（支持 Settings 冷挂载后自动聚焦冲突面板） */
  conflictJumpRequestSeq: number;
  /** 合并策略（持久化到 sync.merge_strategy 并同步镜像到 localStorage） */
  syncStrategy: MergeStrategy;
  /** Remains visible when the settings panel is unmounted and reopened. */
  strategySave: 'saving' | 'failed' | null;
  failedStrategy: MergeStrategy | null;
  strategyReviewCheck: 'pending' | 'checked' | 'unavailable' | null;
  refreshStrategyReview: () => boolean;
  /**
   * 尝试开始一次同步。成功占用时把进度置为「准备中」并复位取消标记。
   * @returns true 表示成功占用；false 表示已有同步在进行，调用方应放弃本次触发
   */
  beginSync: (source: string, preflight?: AbortController) => boolean;
  /**
   * 同步结束（无论成功失败）时调用，释放占用。
   * @param finalProgress 结束后保留展示的进度（如失败时带 error 的进度，供
   *   面板继续显示错误结论）；省略或 null 则清空进度。
   */
  endSync: (finalProgress?: SyncProgress | null) => void;
  /**
   * 写入一条进度（进度事件或入口自身的阶段更新）。未在同步时忽略，避免
   * 结束后迟到的事件把面板重新点亮。
   */
  applyProgress: (progress: SyncProgress) => void;
  /** 请求取消当前同步（协作式：后端在下一检查点停止） */
  requestCancel: () => Promise<void>;
  /** 更新未解决冲突计数并同步持久化缓存 */
  setUnresolvedConflictCount: (count: number, perDb?: UnresolvedConflictPerDb) => void;
  /** 从后端实时刷新未解决记录级冲突计数 */
  refreshUnresolvedConflictCount: () => Promise<number>;
  /** 更新云存储表单是否存在未保存草稿 */
  setHasUnsavedCloudDraft: (dirty: boolean) => void;
  /** 请求在 SyncTab 挂载或激活后自动滚动聚焦记录级冲突面板 */
  requestJumpToConflicts: () => void;
  /** 消费并清空待跳转记录级冲突面板请求 */
  clearJumpToConflicts: () => void;
  /** 新选择才写入。核对只读并返回 false，确认当前值也不改写策略。 */
  setSyncStrategy: (strategy: MergeStrategy, mode?: 'save' | 'check' | 'confirm', expectedReview?: MergeStrategy) => Promise<boolean>;
  /** 从后端 settings（sync.merge_strategy）回水合并策略 */
  hydrateSyncStrategy: (refresh?: boolean) => Promise<MergeStrategy>;
}

/** 同步开始时的初始进度 */
export function createPreparingSyncProgress(): SyncProgress {
  return {
    phase: 'preparing',
    percent: 0,
    current: 0,
    total: 0,
    current_item: null,
    speed_bytes_per_sec: null,
    eta_seconds: null,
    error: null,
  };
}

/** 以 prev 为底（无则以空进度为底）构造带错误的失败进度 */
export function createFailedSyncProgress(
  prev: SyncProgress | null,
  error: string,
): SyncProgress {
  return {
    ...(prev ?? createPreparingSyncProgress()),
    phase: 'failed',
    error,
  };
}

// A delayed background read must not overwrite a newer conflict decision.
let conflictRevision = 0;

const initialReview = readStrategyReview();
export const useGlobalSyncStore = create<GlobalSyncState>((set, get) => ({
  isSyncing: false,
  source: null,
  progress: null,
  cancelRequested: false,
  cancelTarget: null,
  unresolvedConflictCount: readPersistedUnresolvedConflictCount(),
  unresolvedConflictPerDb: {},
  hasUnsavedCloudDraft: false,
  conflictJumpRequestSeq: 0,
  syncStrategy: readPersistedMergeStrategy() ?? 'keep_latest',
  strategySave: initialReview ? 'failed' : null,
  failedStrategy: initialReview,
  strategyReviewCheck: null,
  refreshStrategyReview: () => {
    const state = get();
    if (state.strategySave === 'saving') return false;
    const failedStrategy = readStrategyReview(state.failedStrategy);
    if (failedStrategy) confirmedReview = null;
    if (failedStrategy !== state.failedStrategy) {
      set({ failedStrategy, strategySave: failedStrategy ? 'failed' : null, strategyReviewCheck: null });
    }
    return failedStrategy !== null || get().strategySave === 'failed';
  },
  beginSync: (source, preflight) => {
    if (get().isSyncing) {
      return false;
    }
    set({
      isSyncing: true,
      source,
      progress: createPreparingSyncProgress(),
      cancelTarget: { preflight },
      cancelRequested: false,
    });
    // 兜底：应用级监听通常已在 App 启动时注册；幂等
    ensureSyncProgressListener();
    return true;
  },
  endSync: (finalProgress = null) =>
    set({
      isSyncing: false,
      source: null,
      progress: finalProgress,
      cancelTarget: null,
      cancelRequested: false,
    }),
  applyProgress: (progress) => {
    if (!get().isSyncing) return;
    // The host also reports cancellation as a failed progress sample. Only
    // the command reply owns that outcome. A late sample may belong to the
    // previous transfer, even before the next transfer's first progress.
    if (progress.phase === 'failed' &&
      /^(?:同步已取消|(?:sync\s+)?cancel(?:led|ed))$/i.test(progress.error?.trim() ?? '')) return;
    set({ progress });
  },
  requestCancel: async () => {
    const { cancelTarget, isSyncing, cancelRequested } = get();
    if (!isSyncing || cancelRequested || !cancelTarget) return;
    set({ cancelRequested: true });
    if (cancelTarget.preflight) {
      cancelTarget.preflight.abort();
      return;
    }
    try {
      const { cancelSync } = await import('@/api/dataGovernance');
      // The host cancellation slot is global. Never hit a successor's slot
      // after the import or reset its pending state after a delayed reply.
      if (get().cancelTarget !== cancelTarget) return;
      const accepted = await cancelSync();
      if (!accepted && get().cancelTarget === cancelTarget) set({ cancelRequested: false });
    } catch (error) {
      if (get().cancelTarget !== cancelTarget) return;
      console.error('[SyncStatus] cancel sync failed:', error);
      set({ cancelRequested: false });
    }
  },
  setUnresolvedConflictCount: (count, perDb) => {
    conflictRevision += 1;
    const safeCount = Number.isFinite(count) && count > 0 ? Math.trunc(count) : 0;
    writePersistedUnresolvedConflictCount(safeCount);
    set((state) => ({
      unresolvedConflictCount: safeCount,
      unresolvedConflictPerDb: perDb ?? (safeCount === 0 ? {} : state.unresolvedConflictPerDb),
    }));
  },
  refreshUnresolvedConflictCount: async () =>
    (await refreshSyncConflictCount()) ?? get().unresolvedConflictCount,
  setHasUnsavedCloudDraft: (dirty) => {
    const next = Boolean(dirty);
    if (get().hasUnsavedCloudDraft !== next) {
      set({ hasUnsavedCloudDraft: next });
    }
  },
  requestJumpToConflicts: () => {
    set((state) => ({ conflictJumpRequestSeq: state.conflictJumpRequestSeq + 1 }));
  },
  clearJumpToConflicts: () => {
    if (get().conflictJumpRequestSeq !== 0) {
      set({ conflictJumpRequestSeq: 0 });
    }
  },
  setSyncStrategy: selectionForView(undefined),
  hydrateSyncStrategy: async (refresh = false) => {
    while (mergeStrategyWrite) await mergeStrategyWrite;
    get().refreshStrategyReview();
    if (mergeStrategyHydrated && !refresh) return get().syncStrategy;
    if (!mergeStrategyHydratePromise) {
      mergeStrategyHydrated = false;
      mergeStrategyHydratePromise = (async () => {
        const beforeRead = readPersistedMergeStrategy();
        const view = get().setSyncStrategy;
        const review = confirmedReview;
        const snapshot = await readStrategySnapshot().catch(() => undefined);
        // An older read must not replace the snapshot issued by a later choice.
        while (mergeStrategyWrite) await mergeStrategyWrite;
        if (get().setSyncStrategy === view && review === confirmedReview) {
          const stable = readPersistedMergeStrategy() === beforeRead;
          const hostReadFailed = stable && snapshot === undefined;
          if (!checkConfirmedReview(stable ? snapshot : undefined, hostReadFailed) || !stable) {
            return get().syncStrategy;
          }
          if (snapshot === undefined) {
            set({ setSyncStrategy: selectionForView(undefined) });
          } else {
            mergeStrategyHydrated = true;
            const syncStrategy = snapshot?.value ?? 'keep_latest';
            if (snapshot) writePersistedMergeStrategy(syncStrategy);
            set({ syncStrategy, setSyncStrategy: selectionForView(snapshot) });
          }
        }
        return get().syncStrategy;
      })().finally(() => { mergeStrategyHydratePromise = null; });
    }
    return mergeStrategyHydratePromise;
  },
}));

function checkConfirmedReview(
  snapshot: StrategySnapshot | undefined,
  hostReadFailed: boolean,
): boolean {
  const review = confirmedReview;
  if (!review || (snapshot !== undefined && sameStrategySnapshot(review.snapshot, snapshot))) return true;
  confirmedReview = null;
  const state = useGlobalSyncStore.getState();
  const signal = state.cancelTarget?.preflight?.signal;
  if (signal) invalidatedPreflights.add(signal);
  const newer = readStrategyReview();
  if (!newer) {
    const currentMirror = readPersistedMergeStrategy();
    const expectedMirror = review.snapshot?.value ?? 'keep_latest';
    if (hostReadFailed && snapshot === undefined && currentMirror === expectedMirror) {
      // Verification truly failed to read the host while no peer updated the strategy mirror;
      // persist the review barrier so peers and cold restarts also block auto-sync until checked again.
      writeStrategyReview(review.requested);
    } else {
      // Reinstate only in this page. Another window saved a newer confirmed strategy
      // or updated the strategy mirror concurrently.
      unsavedReview = { requested: review.requested, previous: null };
    }
  }
  mergeStrategyHydrated = snapshot !== undefined;
  useGlobalSyncStore.setState({
    syncStrategy: snapshot === undefined ? state.syncStrategy : snapshot?.value ?? 'keep_latest',
    setSyncStrategy: selectionForView(snapshot),
    failedStrategy: newer ?? review.requested,
    strategySave: 'failed',
    strategyReviewCheck: snapshot === undefined ? 'unavailable' : 'checked',
  });
  return false;
}

// The menu subscribes to this callback alongside its displayed value. Keep
// the original row through both queues, even if another view later refreshes.
function selectionForView(expected: StrategySnapshot | undefined): GlobalSyncState['setSyncStrategy'] {
  return (strategy, mode = 'save', expectedReview) => {
    const { getState: get, setState: set } = useGlobalSyncStore;
    if (!isValidMergeStrategy(strategy)) return Promise.resolve(false);
    // A display refresh can fail even after a peer resolved the shared review.
    // Until checked, a menu click without a snapshot can only request a read.
    let verifyDisplay = get().strategyReviewCheck === 'unavailable' && !get().failedStrategy;
    const reviewing = mode !== 'save' || expectedReview !== undefined || (verifyDisplay && expected === undefined);
    const displayedMirror = mode === 'confirm' ? readPersistedMergeStrategy() : undefined;
    // A memory-only failure and a newly published peer failure may have
    // the same label. Capture presence and the raw marker before queueing.
    const marker = sharedReviewMarker();
    const previous = mergeStrategyWrite ?? Promise.resolve({ value: get().syncStrategy, saved: true });
    let observed: StrategySnapshot | undefined;
    const write: Promise<{ value: MergeStrategy; saved: boolean; check?: 'checked' | 'unavailable'; superseded?: boolean }> = previous.then(async ({ value }) => {
      const superseded = () =>
        mergeStrategyWrite !== write || marker !== sharedReviewMarker() ||
        (expectedReview !== undefined && readStrategyReview(get().failedStrategy) !== expectedReview);
      const stale = () => ({ value, saved: false, superseded: true });
      // Cache changes can invalidate a display read, but never supply its value.
      // Sample after our own failure marker has been published, if applicable.
      const readMenuDisplay = async () => {
        const mirror = readPersistedMergeStrategy();
        const review = sharedReviewMarker();
        const first = await readStrategySnapshot().catch(() => undefined);
        const nextMirror = readPersistedMergeStrategy();
        const nextReview = sharedReviewMarker();
        if (mirror === nextMirror && review === nextReview) return { snapshot: first, changed: false };
        if (mergeStrategyWrite !== write) return { snapshot: undefined, changed: true };
        verifyDisplay = true;
        // Refresh once without retrying the save or publishing over another view.
        const latest = await readStrategySnapshot().catch(() => undefined);
        const stable = nextMirror === readPersistedMergeStrategy() && nextReview === sharedReviewMarker();
        return { snapshot: stable ? latest : undefined, changed: true };
      };
      const displayOnly = (snapshot: StrategySnapshot | undefined) => snapshot === undefined
        ? { value, saved: false, check: 'unavailable' as const }
        : { value: snapshot?.value ?? 'keep_latest', saved: false, check: 'checked' as const };
      const failure = async () => {
        if (superseded()) return stale();
        if (!reviewing) {
          // Pause peers before releasing the lock. The read is only for a
          // subsequent explicit choice and never retries the rejected write.
          writeStrategyReview(strategy);
          observed = (await readMenuDisplay()).snapshot;
        }
        return displayOnly(observed);
      };
      try {
        const { withSyncSettingsLock } = await import('@/utils/cloudStorageApi');
        const { invoke } = await import('@tauri-apps/api/core');
        return await withSyncSettingsLock(async () => {
          try {
            if (superseded()) return stale();
            if (reviewing) {
              if (mode === 'confirm' && marker === undefined) return failure();
              const first = await readStrategySnapshot();
              if (superseded()) return stale();
              // A writer outside this lock may commit while the first reply
              // is in flight. Only confirmation needs a second, independent read.
              const beforeFinal = mode === 'confirm' ? readPersistedMergeStrategy() : undefined;
              observed = mode === 'confirm' ? await readStrategySnapshot() : first;
              if (superseded()) return stale();
              if (mode === 'confirm' && beforeFinal !== readPersistedMergeStrategy()) {
                // The second reply may already be stale. Wait for an explicit
                // check rather than trusting the mirror or chasing more reads.
                observed = undefined;
                return displayOnly(undefined);
              }
              const actual = observed?.value ?? 'keep_latest';
              if (mode !== 'confirm' || displayedMirror !== beforeFinal || actual !== strategy ||
                  !sameStrategySnapshot(expected, first) || !sameStrategySnapshot(first, observed)) {
                return { value: actual, saved: false, check: 'checked' as const };
              }
            } else {
              // No read yet, or an unavailable read, cannot assert an empty row.
              if (expected === undefined) return failure();
              const saved = await invoke<boolean>('save_setting', {
                key: SYNC_MERGE_STRATEGY_SETTING_KEY,
                value: strategy,
                strategySelection: { intent: 'select', expected },
              });
              if (saved !== true) return failure();
              // The boolean receipt confirms the save but carries no revision.
              const display = await readMenuDisplay();
              observed = display.snapshot;
              if (display.changed || superseded()) return displayOnly(observed);
              if (observed === undefined) {
                // A receipt alone cannot dismiss an outstanding review or
                // supply a revision for another choice.
                if (readStrategyReview(get().failedStrategy)) {
                  return { value, saved: false, check: 'unavailable' as const };
                }
                return { value: strategy, saved: true };
              }
              if (observed?.value !== strategy || observed.updatedAt === expected?.updatedAt) {
                return displayOnly(observed);
              }
            }
            writePersistedMergeStrategy(strategy);
            writeStrategyReview(null);
            return { value: strategy, saved: true };
          } catch {
            return failure();
          }
        });
      } catch {
        return failure();
      }
    });
    mergeStrategyWrite = write;
    set({
      syncStrategy: reviewing ? get().syncStrategy : strategy,
      setSyncStrategy: selectionForView(undefined),
      strategySave: 'saving', strategyReviewCheck: reviewing ? 'pending' : null,
    });
    return write.then(result => {
      if (mergeStrategyWrite === write) {
        mergeStrategyWrite = null;
        mergeStrategyHydrated = observed !== undefined && !('superseded' in result);
        const fallback = reviewing ? expectedReview ?? get().failedStrategy : strategy;
        const failedStrategy = readStrategyReview(result.saved ? null : fallback);
        if (result.saved || failedStrategy) {
          confirmedReview = mode === 'confirm' && result.saved && !failedStrategy && fallback && observed !== undefined
            ? { snapshot: observed, requested: fallback } : null;
        }
        set({
          syncStrategy: result.value,
          strategySave: failedStrategy || (verifyDisplay && result.check === 'unavailable') ? 'failed' : null,
          failedStrategy,
          setSyncStrategy: selectionForView(mergeStrategyHydrated ? observed : undefined),
          strategyReviewCheck: 'check' in result ? result.check ?? null : null,
        });
        if ('superseded' in result) void get().hydrateSyncStrategy(true);
      }
      return result.saved;
    });
  };
}

// The host owns the saved value. A stale or unwritable localStorage mirror
// must neither authorize a submission nor permanently prevent a fresh retry.
export async function submitWithSyncStrategy<T>(
  preflight: NonNullable<ReturnType<typeof beginSyncPreflight>>,
  strategy: MergeStrategy,
  target: import('@/utils/cloudStorageApi').SafeCloudStorageConfig,
  stillCurrent: () => boolean,
  changed: Error,
  command: (confirmed: MergeStrategy) => Promise<T>,
  onTargetChanged?: (next: import('@/utils/cloudStorageApi').SafeCloudStorageConfig | null) => void,
): Promise<T> {
  const { signal, wait, submit } = preflight;
  const { invoke } = await wait(import('@tauri-apps/api/core'));
  const cloud = await wait(import('@/utils/cloudStorageApi'));
  const { result } = await wait(cloud.withSyncSettingsLock(async () => {
    signal.throwIfAborted();
    if (invalidatedPreflights.has(signal)) throw changed;
    const mirror = readPersistedMergeStrategy();
    const review = confirmedReview;
    if (review) {
      // Reuse this check for the revision too, including a change back to the same value.
      const snapshot = await wait(readStrategySnapshot().catch(() => undefined));
      signal.throwIfAborted();
      const stable = readPersistedMergeStrategy() === mirror;
      const hostReadFailed = stable && snapshot === undefined;
      if (mergeStrategyWrite || review !== confirmedReview ||
          !checkConfirmedReview(stable ? snapshot : undefined, hostReadFailed) ||
          (review.snapshot?.value ?? 'keep_latest') !== strategy) throw changed;
    } else {
      const stored = await wait(invoke<string | null>('get_setting', { key: SYNC_MERGE_STRATEGY_SETTING_KEY }));
      if ((stored === null ? 'keep_latest' : stored) !== strategy) throw changed;
    }
    // null disables migration and cache writes. A migration here could wait
    // for its own lock, or recreate a destination another window just cleared.
    const destination = await wait(cloud.resolveCloudStorageConfig(null));
    const current = useGlobalSyncStore.getState();
    signal.throwIfAborted();
    if (!cloud.matchesCloudDestination(destination, target)) {
      if (stillCurrent()) onTargetChanged?.(destination && cloud.toSafeCloudStorageConfig(destination));
      throw changed;
    }
    if (mergeStrategyWrite || invalidatedPreflights.has(signal) || review !== confirmedReview || current.refreshStrategyReview()
      || current.syncStrategy !== strategy || current.hasUnsavedCloudDraft
      || readPersistedMergeStrategy() !== mirror || !stillCurrent()) throw changed;
    // submit invokes the command synchronously. Box its promise so other
    // windows can save again as soon as the host has received the request.
    return { result: submit(() => {
      confirmedReview = null;
      return command(strategy);
    }) };
  }, signal));
  return result;
}

/** Race read-only IPC with local cancellation. Only a submitted sync owns the host cancel slot. */
export function beginSyncPreflight(source: string) {
  const controller = new AbortController();
  if (!useGlobalSyncStore.getState().beginSync(source, controller)) return null;
  const { signal } = controller;
  const cancelled = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  return {
    signal,
    cancelIfPending: () => {
      // An unmounted view never owns a transfer that has reached the host.
      if (useGlobalSyncStore.getState().cancelTarget?.preflight === controller) controller.abort();
    },
    wait: <T>(read: Promise<T>) => Promise.race([read, cancelled]),
    submit: async <T>(command: () => Promise<T>) => {
      if (signal.aborted) throw signal.reason;
      useGlobalSyncStore.setState({ cancelTarget: {} });
      try {
        return await command();
      } finally {
        useGlobalSyncStore.setState({ cancelTarget: null });
      }
    },
  };
}

/** A cached badge is useful for display, but cannot prove that a sync finished cleanly. */
export async function refreshSyncConflictCount(detected = 0): Promise<number | null> {
  const revision = ++conflictRevision;
  const store = useGlobalSyncStore;
  try {
    const api = await import('@/api/dataGovernance');
    const count = ('DataGovernanceApi' in api && api.DataGovernanceApi?.countRecordConflicts)
      || api.countRecordConflicts;
    const result = await count();
    if (revision !== conflictRevision) return null;
    if (Number.isSafeInteger(result?.total_groups) && result.total_groups >= 0) {
      const total = Math.max(result.total_groups, detected);
      store.getState().setUnresolvedConflictCount(total, result.per_database);
      return total;
    }
  } catch {
    // Keep the last known count when the host cannot read the conflict table.
  }
  if (revision === conflictRevision && detected > store.getState().unresolvedConflictCount) {
    store.getState().setUnresolvedConflictCount(detected);
  }
  return null;
}

// ==================== 应用级同步进度监听（#447） ====================

let progressListenerPromise: Promise<void> | null = null;

/**
 * 注册应用级同步进度事件监听（幂等，进程生命周期内只注册一次）。
 *
 * 主注册点在 App.tsx 启动时；beginSync 也会兜底调用。监听不绑定任何页面
 * 组件实例，因此同步面板被卸载/重挂载都不影响进度接收。注册失败（非
 * Tauri 环境等）时复位，下次调用可重试。
 */
export function ensureSyncProgressListener(): Promise<void> {
  if (!progressListenerPromise) {
    progressListenerPromise = (async () => {
      const { listen } = await import('@tauri-apps/api/event');
      await listen<SyncProgress & { outcome?: string }>(SYNC_PROGRESS_EVENT, (event) => {
        useGlobalSyncStore.getState().applyProgress(event.payload);
        // Another tab may own the operation. Its committed rows are visible
        // here too, including on a partial transfer or a media warning.
        if (event.payload.phase === 'completed' || event.payload.outcome === 'partial') notifyLearningSync();
      });
      void useGlobalSyncStore.getState().refreshUnresolvedConflictCount();
    })().catch((error: unknown) => {
      progressListenerPromise = null;
      console.warn('[SyncStatus] failed to listen for sync progress:', error);
    });
  }
  return progressListenerPromise;
}

// This host has one application-wide progress listener. A slow registration
// must neither block sync indefinitely nor skip the final authorization check.
export async function waitForSyncProgressRegistration(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      ensureSyncProgressListener(),
      new Promise<void>(resolve => { timer = setTimeout(resolve, 2_000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** 仅供测试：复位监听注册状态 */
export function __resetSyncProgressListenerForTests(): void {
  progressListenerPromise = null;
}

// ==================== 自动同步（R07-autosync / R11-autosync2） ====================
//
// 默认关闭的自动同步开关：开启后由前端调度器在启动延迟后按所选档位定时执行
// 双向同步，失败按指数退避。安全底线（fail-close，静默跳过、绝不弹错打扰）：
// - 云存储配置缺失，或系统安全存储中没有当前 provider 的凭据 → 本轮直接
//   跳过（skipped_unconfigured），绝不在半配置状态下自动运行；
// - 引擎报「未配置加密密码」（云端要求 E2EE 但本机无密码）→ 同样归为
//   skipped_unconfigured，不进入失败退避；
// - 同步租约被其他设备占用（R11-lease，稳定错误码 E_SYNC_LEASE_HELD）→
//   跳过（skipped_lease_held），等下一轮租约自然过期后再试；
// - 同步断层预检（detectPruneGap）失败或存在断层 → 视为失败进入退避；
// - 与手动入口共享 useGlobalSyncStore 全局锁，正在同步时跳过本轮；后端
//   BACKUP_GLOBAL_LIMITER 的「正在进行中」拒绝同样归为 skipped_busy。
// 每轮结果（时间/结果/连续失败数）写回 useAutoSyncStore 供 UI 展示。
// 本模块只做前端调度，不改 Rust 引擎，也不接入 workbench 壳层。

/** 单轮自动同步的结果，决定退避计数如何变化 */
export type AutoSyncOutcome =
  | 'success'
  | 'failure'
  /** 未配置 / 半配置（缺凭据或加密密码）：没有执行同步，不计失败也不清零退避 */
  | 'skipped_unconfigured'
  /** 其他入口正在同步（前端全局锁或后端全局互斥拒绝）：不影响退避计数 */
  | 'skipped_busy'
  /** 同步租约被其他设备占用：没有写入云端，不计失败也不清零退避 */
  | 'skipped_lease_held';

/** 自动同步定时档位（R11-autosync2）。默认 15 分钟，与 R07 行为一致。 */
export type AutoSyncIntervalPreset = '15m' | '1h' | '6h';

/** 各档位对应的轮询间隔（毫秒） */
export const AUTO_SYNC_INTERVAL_PRESETS: Record<AutoSyncIntervalPreset, number> = {
  '15m': 15 * 60_000,
  '1h': 60 * 60_000,
  '6h': 6 * 60 * 60_000,
};

export const AUTO_SYNC_DEFAULT_INTERVAL_PRESET: AutoSyncIntervalPreset = '15m';

/** 调度器启动（或开关打开）后到第一轮同步的延迟 */
export const AUTO_SYNC_STARTUP_DELAY_MS = 30_000;
/** 常规轮询间隔（默认档位；实际间隔由 intervalPreset 决定） */
export const AUTO_SYNC_INTERVAL_MS =
  AUTO_SYNC_INTERVAL_PRESETS[AUTO_SYNC_DEFAULT_INTERVAL_PRESET];
/**
 * 失败退避上限。若所选档位间隔比该值更长（如 6h 档），以档位间隔为准——
 * 失败后的重试永远不会比常规轮询更频繁。
 */
export const AUTO_SYNC_MAX_BACKOFF_MS = 2 * 60 * 60_000;

// ---------------------------------------------------------------------------
// 触发前置检查的错误分类（fail-close：可识别的「不该跑」错误静默跳过）
// ---------------------------------------------------------------------------

/**
 * 同步租约被占的稳定标记。
 *
 * `E_SYNC_LEASE_HELD` 是与 R11-lease（后端 sync target 租约）约定的稳定
 * 错误码（已在 FIX-QUEUE 登记）：后端租约被占错误文案必须包含该 token。
 * 其余为兜底的人话片段，避免后端先行发布时自动同步把租约冲突误计为失败。
 */
export const AUTO_SYNC_LEASE_HELD_MARKERS: readonly string[] = [
  'E_SYNC_LEASE_HELD',
  '同步租约被其他设备',
  'sync target lease is held',
];

/**
 * 后端全局互斥（BACKUP_GLOBAL_LIMITER / DataGovernanceOperationGuard）的
 * 「正在进行中」拒绝文案片段。这些拒绝说明另一个数据治理任务正在运行，
 * 语义上等同于前端全局锁被占：跳过本轮，不计失败。
 */
export const AUTO_SYNC_BUSY_MARKERS: readonly string[] = [
  '另一个数据治理任务',
  '已有数据治理操作正在运行',
  // 跨进程排他锁（`host/platform/storage/backup-common.ts` 的
  // `acquireProcessOperationLockAt`）：另一个客户端进程正在同步/备份/恢复，
  // 语义与进程内全局锁被占相同，跳过本轮即可，不计失败。
  '另一个客户端进程正在执行数据治理操作',
];

/**
 * 半配置（云端要求加密但本机无密码）的引擎稳定文案片段，
 * 与 SyncTab 的 classifySyncError missing_password 分支一致。
 */
export const AUTO_SYNC_UNCONFIGURED_MARKERS: readonly string[] = [
  'E_SYNC_E2EE_PASSWORD_REQUIRED',
  '未配置加密密码',
];

export type AutoSyncSkipOutcome = Extract<
  AutoSyncOutcome,
  'skipped_unconfigured' | 'skipped_busy' | 'skipped_lease_held'
>;

/**
 * 把同步错误分类为「应静默跳过」的结果；无法识别的错误返回 null（照旧
 * 计为 failure 进入退避）。匹配顺序：租约 → 互斥忙 → 半配置。
 */
export function classifyAutoSyncSkip(rawError: string): AutoSyncSkipOutcome | null {
  if (AUTO_SYNC_LEASE_HELD_MARKERS.some((marker) => rawError.includes(marker))) {
    return 'skipped_lease_held';
  }
  if (AUTO_SYNC_BUSY_MARKERS.some((marker) => rawError.includes(marker))) {
    return 'skipped_busy';
  }
  if (AUTO_SYNC_UNCONFIGURED_MARKERS.some((marker) => rawError.includes(marker))) {
    return 'skipped_unconfigured';
  }
  return null;
}

export interface AutoSyncSchedulerOptions {
  /** 每次调度前检查开关；返回 false 时不再排下一轮 */
  isEnabled: () => boolean;
  /** 执行一轮自动同步（含全部安全检查），永不 reject 更佳，reject 视为 failure */
  runAutoSync: () => Promise<AutoSyncOutcome>;
  /** 每轮结束回调（用于把结果写回 store 供 UI 展示） */
  onOutcome?: (outcome: AutoSyncOutcome, consecutiveFailures: number) => void;
  startupDelayMs?: number;
  /**
   * 轮询间隔；传函数时每次排程都会重新求值（R11-autosync2：档位切换后
   * 下一轮立即按新档位计时，无需重建调度器）
   */
  intervalMs?: number | (() => number);
  maxBackoffMs?: number;
}

export interface AutoSyncScheduler {
  /** 幂等：已排程或未开启时为 no-op */
  start: () => void;
  stop: () => void;
  /** 是否有待触发的定时器 */
  isScheduled: () => boolean;
  getConsecutiveFailures: () => number;
  /** 按当前退避计数计算下一轮间隔（导出便于测试与 UI 展示） */
  computeNextDelayMs: () => number;
  /**
   * 档位变更后调用：若有待触发的定时器，取消并按新间隔重排。
   * 未排程（未开启或正在执行中）时为 no-op——执行中的一轮结束时本就会
   * 按最新间隔重排。
   */
  reschedule: () => void;
}

/**
 * 创建自动同步调度器（依赖注入，便于 vitest 用假定时器验证退避行为）。
 *
 * 时序：start() → startupDelay 后第一轮 → 之后每轮结束时按结果重排：
 * - success：退避清零，下一轮 = intervalMs
 * - failure：failures+1，下一轮 = min(intervalMs * 2^failures, maxBackoffMs)
 * - skipped_*：本轮没跑，退避计数不变，下一轮 = 按当前计数正常计算
 */
export function createAutoSyncScheduler(
  options: AutoSyncSchedulerOptions,
): AutoSyncScheduler {
  const startupDelayMs = options.startupDelayMs ?? AUTO_SYNC_STARTUP_DELAY_MS;
  const intervalOption = options.intervalMs ?? AUTO_SYNC_INTERVAL_MS;
  const resolveIntervalMs = () =>
    typeof intervalOption === 'function' ? intervalOption() : intervalOption;
  const maxBackoffMs = options.maxBackoffMs ?? AUTO_SYNC_MAX_BACKOFF_MS;

  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: { stopped: boolean; restart: boolean } | null = null;
  let consecutiveFailures = 0;

  const computeNextDelayMs = () => {
    const intervalMs = resolveIntervalMs();
    if (consecutiveFailures === 0) return intervalMs;
    // 退避封顶取 max(maxBackoffMs, intervalMs)：长档位（如 6h）下失败重试
    // 不得比常规轮询更频繁
    return Math.min(
      intervalMs * 2 ** consecutiveFailures,
      Math.max(maxBackoffMs, intervalMs),
    );
  };

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const schedule = (delayMs: number) => {
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      void tick();
    }, delayMs);
  };

  const tick = async (): Promise<void> => {
    // 定时器触发与用户关闭开关之间存在窗口：触发时再查一次开关
    if (!options.isEnabled()) return;
    if (running) return;
    // Wake-up may precede network recovery; offline time is not a sync failure.
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      schedule(10_000);
      return;
    }
    const run = { stopped: false, restart: false };
    running = run;
    let outcome: AutoSyncOutcome;
    try {
      outcome = await options.runAutoSync();
    } catch {
      outcome = 'failure';
    } finally {
      running = null;
    }
    // A stop invalidates the run, even if the switch was turned on again
    // before its reply. Restart only after the previous owner has released.
    if (run.stopped) {
      if (run.restart && options.isEnabled()) schedule(startupDelayMs);
      return;
    }
    if (outcome === 'success') {
      consecutiveFailures = 0;
    } else if (outcome === 'failure') {
      consecutiveFailures += 1;
    }
    options.onOutcome?.(outcome, consecutiveFailures);
    if (options.isEnabled()) {
      schedule(computeNextDelayMs());
    }
  };

  return {
    start: () => {
      if (timer !== null || !options.isEnabled()) return;
      if (running?.stopped) running.restart = true;
      if (!running) schedule(startupDelayMs);
    },
    stop: () => {
      clearTimer();
      if (running) {
        running.stopped = true;
        running.restart = false;
      }
    },
    isScheduled: () => timer !== null,
    getConsecutiveFailures: () => consecutiveFailures,
    computeNextDelayMs,
    reschedule: () => {
      if (timer === null) return;
      schedule(computeNextDelayMs());
    },
  };
}

// A disable, restore or rehydration invalidates pending device lookups.
let autoSyncRevision = 0;

function isAutoSyncDevice(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * 默认的单轮自动同步实现。
 *
 * 依赖用动态 import 加载，避免 store 模块被引入时就拉起 Tauri API 链，
 * 也让测试可以整体 mock 掉这两个模块。
 */
export async function performAutoSyncOnce(): Promise<AutoSyncOutcome> {
  // Capture the switch before any await. Turning it off during a slow
  // preflight must prevent the pending write, even on a cold start.
  const auto = useAutoSyncStore.getState();
  const revision = autoSyncRevision;
  const shouldSkip = () => {
    const current = useAutoSyncStore.getState();
    const global = useGlobalSyncStore.getState();
    if (hasBlockingRevocationBarrier()) {
      return true;
    }
    return global.hasUnsavedCloudDraft || global.refreshStrategyReview()
      || (auto.enabled && (revision !== autoSyncRevision
        || current.enabledForDevice !== auto.enabledForDevice || !reconcileAutoSyncBinding()));
  };
  if (shouldSkip()) return 'skipped_unconfigured';
  const busy = () => useSystemStatusStore.getState().maintenanceMode;
  if (busy()) return 'skipped_busy';
  const previous = useGlobalSyncStore.getState().progress;
  const preflight = beginSyncPreflight('auto-sync');
  if (!preflight) return 'skipped_busy';
  const invalidated = new Error('Automatic sync preflight invalidated');
  let submitted = false;
  try {
    const cloudApi = await preflight.wait(import('@/utils/cloudStorageApi'));
    // A browser may have been offline while another client restored the server.
    // Never authorize a new device using a previous device's local switch.
    const sameDevice = async () => {
      const device = isAutoSyncDevice(auto.enabledForDevice)
        ? await preflight.wait(cloudApi.getDeviceId().catch(() => null)) : null;
      if (shouldSkip()) return false;
      if (hasBlockingRevocationBarrier()) {
        return false;
      }
      if (!device || device !== auto.enabledForDevice) {
        pauseAutoSyncAfterRestore();
        return false;
      }
      return true;
    };
    if (auto.enabled && !await sameDevice()) return 'skipped_unconfigured';

    const config = await preflight.wait(cloudApi.loadStoredCloudStorageConfigWithCredentials());
    if (!config || shouldSkip()) return 'skipped_unconfigured';
    const status = await preflight.wait(cloudApi.getCredentialStatus().catch(() => null));
    const credentialReady = status && (
      (config.provider === 'webdav' && status.webdavPasswordConfigured)
      || (config.provider === 's3' && status.s3SecretAccessKeyConfigured)
      || (config.provider === 'ftp' && status.ftpPasswordConfigured)
    );
    if (!credentialReady || shouldSkip()) return 'skipped_unconfigured';
    if (busy()) return 'skipped_busy';

    const api = await preflight.wait(import('@/api/dataGovernance'));
    const gap = await preflight.wait(api.DataGovernanceApi.detectPruneGap(config));
    if (gap?.has_gap !== false) return 'failure';
    if (shouldSkip()) return 'skipped_unconfigured';
    const target = cloudApi.toSafeCloudStorageConfig(config);
    const sameTarget = async () => cloudApi.matchesCloudDestination(
      await cloudApi.loadStoredCloudStorageConfigWithCredentials(), target,
    );
    if (busy()) return 'skipped_busy';
    const result = await preflight.wait(api.runSyncWithProgress(
      'bidirectional',
      config,
      undefined,
      undefined,
      async command => {
        await preflight.wait(waitForSyncProgressRegistration());
        if (shouldSkip() || busy()) throw invalidated;
        if (auto.enabled && !await sameDevice()) throw invalidated;
        // Listener registration and device lookup can both outlive a policy or account change.
        const strategy = await preflight.wait(useGlobalSyncStore.getState().hydrateSyncStrategy(true));
        if (shouldSkip() || !await preflight.wait(sameTarget())) throw invalidated;
        // Either the device or destination may change while checking the other.
        if (auto.enabled && !await sameDevice()) throw invalidated;
        if (shouldSkip()) throw invalidated;
        return submitWithSyncStrategy(preflight, strategy, target, () => !shouldSkip() && !busy(),
          invalidated, confirmed => {
            submitted = true;
            return command(confirmed);
          });
      },
    ));
    const conflicts = await refreshSyncConflictCount(result.conflicts_detected);
    if (result.success !== true) {
      return classifyAutoSyncSkip(result.error_message ?? '') ?? 'failure';
    }
    // The host can commit records and still report skipped changes or media
    // errors. Only a verified clean receipt can clear the scheduler's backoff.
    if (result.error_message || (result.skipped_changes ?? 0) !== 0 || conflicts !== 0) {
      return 'failure';
    }
    const quarantine = await api.DataGovernanceApi.listQuarantine(1, 0).catch(() => null);
    if (!Array.isArray(quarantine) || quarantine.length > 0) return 'failure';
    // A different window may have paired a replacement account during transfer.
    return await sameTarget() ? 'success' : 'skipped_unconfigured';
  } catch (err) {
    if (preflight.signal.aborted) return shouldSkip() ? 'skipped_unconfigured' : 'skipped_busy';
    if (err === invalidated) return busy() ? 'skipped_busy' : 'skipped_unconfigured';
    // 后端以 reject 报错（Tauri 命令层拒绝、租约被占、全局互斥忙等）：
    // 可识别的「不该跑」错误静默跳过，其余计为失败进入退避。
    const message = isRecord(err)
      ? [err.code, err.message].filter(value => typeof value === 'string').join(' ')
      : String(err);
    return classifyAutoSyncSkip(message) ?? 'failure';
  } finally {
    // Skipping a background check must not discard a manual retry.
    useGlobalSyncStore.getState().endSync(submitted ? null : previous);
  }
}

export type AutoSyncRevocationReason = 'revoke' | 'restore';

export interface AutoSyncRevocationBarrier {
  reason: AutoSyncRevocationReason;
  deviceId: string;
  createdAtMs: number;
  id?: string;
}

interface AutoSyncState {
  /** 自动同步开关（默认关闭；持久化） */
  enabled: boolean;
  enabledForDevice?: string;
  /** 定时档位（默认 15 分钟；持久化） */
  intervalPreset: AutoSyncIntervalPreset;
  /**
   * 最近一轮的结果与时间（持久化，重启后 UI 仍能回答
   * 「上次自动同步是什么时候、结果如何」）
   */
  lastOutcome: AutoSyncOutcome | null;
  lastRunAtMs: number | null;
  /** 连续失败次数（运行时状态，不持久化） */
  consecutiveFailures: number;
  /** Durable pending-revocation / unconfirmed-restore barrier blocking dispatch. */
  revocationBarrier: AutoSyncRevocationBarrier | null;
  /** True while a revocation or restore pause has not yet been durably persisted/cleared. */
  revocationPending: boolean;
  setEnabled: (enabled: boolean) => void;
  setIntervalPreset: (preset: AutoSyncIntervalPreset) => void;
  /** Re-read durable revocation barrier and binding state from localStorage. */
  refreshRevocationBarrier: () => boolean;
  /** Retry persisting a pending revocation and clear the durable barrier once confirmed. */
  retryPendingRevocation: () => boolean;
}

/** persist 切片：v1 只有 enabled；缺字段必须补默认值，禁止把 Partial 当完整快照。 */
type AutoSyncPersisted = Pick<
  AutoSyncState,
  'enabled' | 'enabledForDevice' | 'intervalPreset' | 'lastOutcome' | 'lastRunAtMs'
>;

const AUTO_SYNC_OUTCOMES = new Set<AutoSyncOutcome>([
  'success',
  'failure',
  'skipped_unconfigured',
  'skipped_busy',
  'skipped_lease_held',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function migrateAutoSyncPersisted(persisted: unknown): AutoSyncPersisted {
  const p = isRecord(persisted) ? persisted : {};
  // Both v1 and early v2 can contain a switch with no proof of the original device.
  const enabledForDevice = p.enabled === true && isAutoSyncDevice(p.enabledForDevice)
    ? p.enabledForDevice : undefined;
  const intervalPreset =
    p.intervalPreset === '15m' || p.intervalPreset === '1h' || p.intervalPreset === '6h'
      ? p.intervalPreset
      : AUTO_SYNC_DEFAULT_INTERVAL_PRESET;
  const lastOutcome =
    p.lastOutcome === null || AUTO_SYNC_OUTCOMES.has(p.lastOutcome as AutoSyncOutcome)
      ? p.lastOutcome as AutoSyncOutcome | null
      : null;
  return {
    enabled: enabledForDevice !== undefined,
    enabledForDevice,
    intervalPreset,
    lastOutcome,
    lastRunAtMs:
      typeof p.lastRunAtMs === 'number'
      && Number.isFinite(p.lastRunAtMs)
      && p.lastRunAtMs >= 0
        ? p.lastRunAtMs
        : null,
  };
}

export const AUTO_SYNC_STORAGE_KEY = 'dstu-auto-sync';
export const AUTO_SYNC_REVOCATION_BARRIER_KEY = 'ds.sync.autoSyncRevocationBarrier.v1';

const REVOCATION_BARRIER_CODES: Record<AutoSyncRevocationReason, string> = {
  revoke: 'r',
  restore: 'p',
};

let hasAutoSyncSnapshot = false;
let applyingAutoSyncSnapshot = false;
let pendingOptIn: { snapshot?: string } | undefined;
type AutoSyncPersistResult = 'ok' | 'removed' | 'failed' | 'skipped';
let lastAutoSyncPersistResult: AutoSyncPersistResult = 'skipped';
const getLastAutoSyncPersistResult = (): AutoSyncPersistResult => lastAutoSyncPersistResult;
let unsavedRevocationBarrier: {
  barrier: AutoSyncRevocationBarrier;
  previousRaw: string | null | undefined;
} | null = null;

function sameRevocationBarrier(
  a: AutoSyncRevocationBarrier | null,
  b: AutoSyncRevocationBarrier | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.reason === b.reason
    && a.deviceId === b.deviceId
    && a.createdAtMs === b.createdAtMs
    && a.id === b.id
  );
}

function resolveBarrierDeviceId(
  candidates: ReadonlyArray<string | undefined | null>,
): string {
  let resolved: string | null = null;
  for (const candidate of candidates) {
    if (!candidate) continue;
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    if (trimmed === '*') return '*';
    if (resolved === null) {
      resolved = trimmed;
    } else if (resolved !== trimmed) {
      return '*';
    }
  }
  return resolved ?? '*';
}

function sharedRevocationBarrierRaw(): string | null | undefined {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return undefined;
    return window.localStorage.getItem(AUTO_SYNC_REVOCATION_BARRIER_KEY);
  } catch {
    return undefined;
  }
}

function parseRevocationBarrier(raw: string | null | undefined): AutoSyncRevocationBarrier | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (raw === REVOCATION_BARRIER_CODES.revoke) {
    return { reason: 'revoke', deviceId: '*', createdAtMs: 0 };
  }
  if (raw === REVOCATION_BARRIER_CODES.restore) {
    return { reason: 'restore', deviceId: '*', createdAtMs: 0 };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      isRecord(parsed)
      && (parsed.reason === 'revoke' || parsed.reason === 'restore')
      && typeof parsed.deviceId === 'string'
      && parsed.deviceId.trim().length > 0
    ) {
      const id = typeof parsed.id === 'string' && parsed.id.trim().length > 0
        ? parsed.id.trim()
        : undefined;
      return {
        reason: parsed.reason,
        deviceId: parsed.deviceId.trim(),
        createdAtMs: typeof parsed.createdAtMs === 'number' && Number.isFinite(parsed.createdAtMs)
          ? parsed.createdAtMs
          : 0,
        ...(id ? { id } : {}),
      };
    }
  } catch {
    // Corrupted barrier marker must fail closed instead of re-enabling auto-sync.
  }
  return { reason: 'revoke', deviceId: '*', createdAtMs: 0 };
}

function readAutoSyncRevocationBarrier(
  fallback: AutoSyncRevocationBarrier | null = null,
): AutoSyncRevocationBarrier | null {
  const sharedRaw = sharedRevocationBarrierRaw();
  const shared = parseRevocationBarrier(sharedRaw);
  if (unsavedRevocationBarrier) {
    if (
      sharedRaw === undefined
      || sharedRaw === unsavedRevocationBarrier.previousRaw
      || (sharedRaw === null && unsavedRevocationBarrier.previousRaw === undefined)
    ) {
      return unsavedRevocationBarrier.barrier;
    }
    // Another window updated the durable barrier while this page was open.
    unsavedRevocationBarrier = null;
  }
  return shared === undefined ? fallback : shared;
}

function writeAutoSyncRevocationBarrier(barrier: AutoSyncRevocationBarrier | null): boolean {
  if (!barrier) {
    try {
      if (typeof window === 'undefined' || !window.localStorage) {
        unsavedRevocationBarrier = null;
        return true;
      }
      window.localStorage.removeItem(AUTO_SYNC_REVOCATION_BARRIER_KEY);
      unsavedRevocationBarrier = null;
      return true;
    } catch {
      return false;
    }
  }
  const publish = (value: string): boolean => {
    try {
      if (typeof window === 'undefined' || !window.localStorage) return false;
      window.localStorage.setItem(AUTO_SYNC_REVOCATION_BARRIER_KEY, value);
      unsavedRevocationBarrier = null;
      return true;
    } catch {
      return false;
    }
  };
  const serialized = JSON.stringify(barrier);
  if (publish(serialized)) return true;

  // Under quota pressure, reclaim the stale binding first so the barrier can persist.
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(AUTO_SYNC_STORAGE_KEY);
    }
  } catch {
    // Best effort: fall through to compact marker and in-memory fallback.
  }
  if (publish(serialized)) return true;
  if (publish(REVOCATION_BARRIER_CODES[barrier.reason])) return true;
  unsavedRevocationBarrier = { barrier, previousRaw: sharedRevocationBarrierRaw() };
  return false;
}

function isRevocationBarrierActive(barrier: AutoSyncRevocationBarrier | null): boolean {
  return barrier !== null;
}

function readPersistedAutoSyncState(): {
  readable: boolean;
  enabled: boolean;
  enabledForDevice?: string;
} {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return { readable: false, enabled: false };
    }
    const raw = window.localStorage.getItem(AUTO_SYNC_STORAGE_KEY);
    if (raw === null) return { readable: true, enabled: false };
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Object.prototype.hasOwnProperty.call(parsed, 'state')) {
      return { readable: true, enabled: false };
    }
    const migrated = migrateAutoSyncPersisted(parsed.state);
    return {
      readable: true,
      enabled: migrated.enabled,
      enabledForDevice: migrated.enabledForDevice,
    };
  } catch {
    return { readable: false, enabled: false };
  }
}

function syncRevocationBarrierState(barrier: AutoSyncRevocationBarrier | null): void {
  const current = useAutoSyncStore.getState();
  const pending = barrier !== null;
  if (sameRevocationBarrier(barrier, current.revocationBarrier) && pending === current.revocationPending) {
    return;
  }
  applyingAutoSyncSnapshot = true;
  try {
    useAutoSyncStore.setState({ revocationBarrier: barrier, revocationPending: pending });
  } finally {
    applyingAutoSyncSnapshot = false;
  }
}

function hasBlockingRevocationBarrier(): boolean {
  const current = useAutoSyncStore.getState();
  const barrier = readAutoSyncRevocationBarrier(current.revocationBarrier);
  if (isRevocationBarrierActive(barrier)) {
    reconcileAutoSyncBinding();
    return true;
  }
  syncRevocationBarrierState(null);
  return false;
}

/** Read the currently active durable revocation/restore barrier (if any). */
export function getAutoSyncRevocationBarrier(): AutoSyncRevocationBarrier | null {
  return readAutoSyncRevocationBarrier(useAutoSyncStore.getState().revocationBarrier);
}

function stillOwnsOptIn(snapshot?: string): boolean {
  try {
    const raw = window.localStorage.getItem(AUTO_SYNC_STORAGE_KEY);
    if (raw !== null) {
      hasAutoSyncSnapshot = true;
      return raw === snapshot;
    }
  } catch {
    // Only an entirely unavailable store permits a memory-only opt-in.
  }
  return !hasAutoSyncSnapshot;
}

/**
 * Zustand's default JSON storage lets JSON.parse reject hydration. A broken
 * payload then leaves hasHydrated() false and repeats the same failure on every
 * launch. Discard unreadable envelopes at the storage boundary so defaults can
 * hydrate normally; the merge below separately sanitizes valid JSON.
 */
function createAutoSyncPersistStorage(): PersistStorage<AutoSyncPersisted> | undefined {
  let storage: Storage;
  try {
    if (typeof window === 'undefined') return undefined;
    storage = window.localStorage;
  } catch {
    return undefined;
  }

  const discard = (name: string): boolean => {
    try {
      storage.removeItem(name);
      return true;
    } catch {
      // Best effort: caller verifies persistence and retains the barrier on failure.
      return false;
    }
  };

  const save = (name: string, value: StorageValue<AutoSyncPersisted>) => {
    if (applyingAutoSyncSnapshot) return;
    // A memory-only opt-in must not overwrite a revocation in write-only storage.
    if (value.state.enabled && !hasAutoSyncSnapshot) return;
    try {
      const raw = JSON.stringify(pendingOptIn ? { ...value, pendingOptIn: generateId() } : value);
      try {
        storage.setItem(name, raw);
        lastAutoSyncPersistResult = 'ok';
      } catch {
        // Revocation must also reach peers when quota prevents replacing an
        // enabled record. A missing binding invalidates pending and future runs.
        if (!value.state.enabled && !pendingOptIn) {
          lastAutoSyncPersistResult = discard(name) ? 'removed' : 'failed';
        } else {
          lastAutoSyncPersistResult = 'failed';
        }
        return;
      }
      if (pendingOptIn) pendingOptIn.snapshot = raw;
      // Some storage implementations accept writes but never allow reads.
      hasAutoSyncSnapshot ||= storage.getItem(name) !== null;
    } catch {
      // Persistence is best effort; runtime auto-sync state remains usable.
      if (lastAutoSyncPersistResult === 'skipped') {
        lastAutoSyncPersistResult = 'failed';
      }
    }
  };

  return {
    getItem: (name) => {
      let raw: string | null;
      try {
        raw = storage.getItem(name);
      } catch {
        return null;
      }
      if (raw === null) return null;

      try {
        const parsed: unknown = JSON.parse(raw);
        if (!isRecord(parsed) || !Object.prototype.hasOwnProperty.call(parsed, 'state')) {
          discard(name);
          return null;
        }
        const snapshot = parsed as StorageValue<AutoSyncPersisted>;
        hasAutoSyncSnapshot = true;
        // Zustand only writes migrated values back on a version change.
        if (snapshot.state?.enabled === true && !isAutoSyncDevice(snapshot.state.enabledForDevice)) {
          snapshot.state = migrateAutoSyncPersisted(snapshot.state);
          save(name, snapshot);
        }
        return snapshot;
      } catch {
        discard(name);
        return null;
      }
    },
    setItem: save,
    removeItem: (name) => {
      discard(name);
    },
  };
}

function revokeAutoSync(
  reason: AutoSyncRevocationReason,
  options?: { clearHistory?: boolean; deviceId?: string },
): boolean {
  if (applyingAutoSyncSnapshot) {
    autoSyncRevision += 1;
    useAutoSyncStore.setState({
      enabled: false,
      enabledForDevice: undefined,
      ...(options?.clearHistory
        ? { lastOutcome: null, lastRunAtMs: null, consecutiveFailures: 0 }
        : {}),
    });
    stopAutoSync();
    if (options?.clearHistory) schedulerSingleton = null;
    return true;
  }

  autoSyncRevision += 1;
  stopAutoSync();

  const beforeState = useAutoSyncStore.getState();
  const beforePersisted = readPersistedAutoSyncState();
  const existingBarrier = readAutoSyncRevocationBarrier(beforeState.revocationBarrier);
  const effectiveReason: AutoSyncRevocationReason =
    existingBarrier?.reason === 'restore' ? 'restore' : reason;
  const clearHistory = Boolean(options?.clearHistory) || effectiveReason === 'restore';
  if (clearHistory) schedulerSingleton = null;

  const hadAuthorization =
    beforeState.enabled
    || beforePersisted.enabled
    || (!beforePersisted.readable && hasAutoSyncSnapshot)
    || existingBarrier !== null;
  const deviceId =
    effectiveReason === 'restore' || !beforePersisted.readable
      ? '*'
      : resolveBarrierDeviceId([
          options?.deviceId,
          beforeState.enabledForDevice,
          beforePersisted.enabledForDevice,
          existingBarrier?.deviceId,
        ]);
  const needsBarrier = hadAuthorization || effectiveReason === 'restore';
  const barrier: AutoSyncRevocationBarrier = {
    reason: effectiveReason,
    deviceId,
    createdAtMs: Date.now(),
    id: generateId(),
  };

  // Persist the durable barrier BEFORE attempting to overwrite/clear the binding so
  // a transient failure, peer window, or cold restart before retry can never dispatch.
  if (needsBarrier) {
    writeAutoSyncRevocationBarrier(barrier);
  }

  lastAutoSyncPersistResult = 'skipped';
  useAutoSyncStore.setState({
    enabled: false,
    enabledForDevice: undefined,
    ...(clearHistory
      ? { lastOutcome: null, lastRunAtMs: null, consecutiveFailures: 0 }
      : {}),
  });
  stopAutoSync();

  const afterPersisted = readPersistedAutoSyncState();
  const persistResult = getLastAutoSyncPersistResult();
  const staleStillPersisted = afterPersisted.readable && afterPersisted.enabled;
  const persistConfirmed =
    !staleStillPersisted && (
      persistResult === 'ok'
      || (afterPersisted.readable && !afterPersisted.enabled && persistResult !== 'failed')
    );

  if (persistConfirmed) {
    const barrierCleared = !needsBarrier || writeAutoSyncRevocationBarrier(null);
    if (barrierCleared) {
      applyingAutoSyncSnapshot = true;
      try {
        useAutoSyncStore.setState({ revocationBarrier: null, revocationPending: false });
      } finally {
        applyingAutoSyncSnapshot = false;
      }
      return true;
    }
  }

  let retainedBarrier = readAutoSyncRevocationBarrier();
  if (!retainedBarrier) {
    writeAutoSyncRevocationBarrier(barrier);
    retainedBarrier = readAutoSyncRevocationBarrier(barrier) ?? barrier;
  }
  applyingAutoSyncSnapshot = true;
  try {
    useAutoSyncStore.setState({ revocationBarrier: retainedBarrier, revocationPending: true });
  } finally {
    applyingAutoSyncSnapshot = false;
  }
  return false;
}

/**
 * Persist a durable pending-revocation / unconfirmed-restore barrier immediately
 * without clearing it until `completePendingAutoSyncRevocation()` succeeds or the
 * user explicitly re-authorizes auto-sync via `setEnabled(true)`.
 */
export function beginPendingAutoSyncRevocation(
  reason: AutoSyncRevocationReason = 'revoke',
  deviceId?: string,
): AutoSyncRevocationBarrier {
  autoSyncRevision += 1;
  stopAutoSync();
  schedulerSingleton = null;

  const current = useAutoSyncStore.getState();
  const persisted = readPersistedAutoSyncState();
  const existingBarrier = readAutoSyncRevocationBarrier(current.revocationBarrier);
  const effectiveReason: AutoSyncRevocationReason =
    existingBarrier?.reason === 'restore' ? 'restore' : reason;
  const resolvedDevice =
    effectiveReason === 'restore' || !persisted.readable
      ? '*'
      : resolveBarrierDeviceId([
          deviceId,
          current.enabledForDevice,
          persisted.enabledForDevice,
          existingBarrier?.deviceId,
        ]);
  const barrier: AutoSyncRevocationBarrier = {
    reason: effectiveReason,
    deviceId: resolvedDevice,
    createdAtMs: Date.now(),
    id: generateId(),
  };
  writeAutoSyncRevocationBarrier(barrier);

  applyingAutoSyncSnapshot = true;
  try {
    useAutoSyncStore.setState({
      enabled: false,
      enabledForDevice: undefined,
      revocationBarrier: barrier,
      revocationPending: true,
      consecutiveFailures: 0,
    });
  } finally {
    applyingAutoSyncSnapshot = false;
  }
  return barrier;
}

/** Retry persisting a pending auto-sync revocation and clear the barrier if confirmed. */
export function completePendingAutoSyncRevocation(): boolean {
  return useAutoSyncStore.getState().retryPendingRevocation();
}

const initialRevocationBarrier = readAutoSyncRevocationBarrier();

export const useAutoSyncStore = create<AutoSyncState>()(
  persist<AutoSyncState, [], [], AutoSyncPersisted>(
    (set, get) => ({
      enabled: false,
      intervalPreset: AUTO_SYNC_DEFAULT_INTERVAL_PRESET,
      lastOutcome: null,
      lastRunAtMs: null,
      consecutiveFailures: 0,
      revocationBarrier: initialRevocationBarrier,
      revocationPending: initialRevocationBarrier !== null,
      setEnabled: (enabled) => {
        if (!enabled) {
          revokeAutoSync('revoke');
          return;
        }
        if (
          get().enabled
          && isAutoSyncDevice(get().enabledForDevice)
          && !(sharedRevocationBarrierRaw() === undefined && hasAutoSyncSnapshot)
          && !hasBlockingRevocationBarrier()
          && reconcileAutoSyncBinding()
        ) {
          getAutoSyncScheduler().start();
          return;
        }
        const revision = ++autoSyncRevision;
        const barrierBeforeOptInRaw = sharedRevocationBarrierRaw();
        const barrierBeforeOptIn = readAutoSyncRevocationBarrier(get().revocationBarrier);
        // Tag only this disabled write. A later disable can otherwise be byte-for-byte
        // identical, even if another tab enabled and then revoked consent in between.
        const request: { snapshot?: string } = {};
        pendingOptIn = request;
        try {
          set({ enabled: false, enabledForDevice: undefined });
        } finally {
          pendingOptIn = undefined;
        }
        void import('@/utils/cloudStorageApi')
          .then(({ getDeviceId }) => revision === autoSyncRevision ? getDeviceId() : null)
          .catch(() => null)
          .then(device => {
            if (revision !== autoSyncRevision || !isAutoSyncDevice(device) || !stillOwnsOptIn(request.snapshot)) return;
            const currentBarrierRaw = sharedRevocationBarrierRaw();
            const barrierUnavailable = currentBarrierRaw === undefined
              && (hasAutoSyncSnapshot || barrierBeforeOptInRaw !== undefined);
            const activeBarrier = readAutoSyncRevocationBarrier(get().revocationBarrier);
            const barrierChanged = currentBarrierRaw !== barrierBeforeOptInRaw
              || !sameRevocationBarrier(activeBarrier, barrierBeforeOptIn);
            if (barrierUnavailable || barrierChanged) {
              // Fail closed if barrier reads became unavailable or a peer published/changed
              // a barrier while opt-in was in flight; never clear a peer's barrier.
              reconcileAutoSyncBinding();
              return;
            }
            if (activeBarrier !== null && !writeAutoSyncRevocationBarrier(null)) {
              // Fail closed if the durable revocation barrier could not be cleared.
              reconcileAutoSyncBinding();
              return;
            }
            set({
              enabled: true,
              enabledForDevice: device,
              revocationBarrier: null,
              revocationPending: false,
            });
            getAutoSyncScheduler().start();
          });
      },
      setIntervalPreset: (preset) => {
        // Do not let a stale page recreate another page's removed authorization.
        if (get().enabled) reconcileAutoSyncBinding();
        set({ intervalPreset: preset });
        // 已排程的下一轮立刻按新档位重排（未开启/执行中为 no-op）
        getAutoSyncScheduler().reschedule();
      },
      refreshRevocationBarrier: () => {
        const current = get();
        const barrier = readAutoSyncRevocationBarrier(current.revocationBarrier);
        if (isRevocationBarrierActive(barrier)) {
          reconcileAutoSyncBinding();
          return true;
        }
        syncRevocationBarrierState(null);
        return false;
      },
      retryPendingRevocation: () => {
        const current = get();
        const barrier = readAutoSyncRevocationBarrier(current.revocationBarrier);
        return revokeAutoSync(barrier?.reason ?? 'revoke', {
          clearHistory: barrier?.reason === 'restore',
          deviceId: barrier?.deviceId,
        });
      },
    }),
    {
      name: AUTO_SYNC_STORAGE_KEY,
      version: 2,
      storage: createAutoSyncPersistStorage(),
      partialize: (state): AutoSyncPersisted => ({
        enabled: state.enabled,
        enabledForDevice: state.enabledForDevice,
        intervalPreset: state.intervalPreset,
        lastOutcome: state.lastOutcome,
        lastRunAtMs: state.lastRunAtMs,
      }),
      migrate: migrateAutoSyncPersisted,
      merge: (persistedState, currentState) => {
        autoSyncRevision += 1;
        const migrated = migrateAutoSyncPersisted(persistedState);
        const barrier = readAutoSyncRevocationBarrier(currentState.revocationBarrier);
        const blocked = isRevocationBarrierActive(barrier);
        return {
          ...currentState,
          ...migrated,
          enabled: blocked ? false : migrated.enabled,
          enabledForDevice: blocked ? undefined : migrated.enabledForDevice,
          revocationBarrier: barrier,
          revocationPending: blocked,
        };
      },
    },
  ),
);

let schedulerSingleton: AutoSyncScheduler | null = null;

function stopAutoSync(): void {
  schedulerSingleton?.stop();
  const { source, cancelTarget } = useGlobalSyncStore.getState();
  if (source === 'auto-sync') cancelTarget?.preflight?.abort();
}

function reconcileAutoSyncBinding(): boolean {
  const { enabled, enabledForDevice, revocationBarrier, revocationPending } = useAutoSyncStore.getState();
  const sharedBarrierRaw = sharedRevocationBarrierRaw();
  const barrier = readAutoSyncRevocationBarrier(revocationBarrier);
  if (isRevocationBarrierActive(barrier)) {
    if (enabled || !sameRevocationBarrier(barrier, revocationBarrier) || !revocationPending) {
      autoSyncRevision += 1;
      stopAutoSync();
      schedulerSingleton = null;
      applyingAutoSyncSnapshot = true;
      try {
        useAutoSyncStore.setState({
          enabled: false,
          enabledForDevice: undefined,
          revocationBarrier: barrier,
          revocationPending: true,
          consecutiveFailures: 0,
        });
      } finally {
        applyingAutoSyncSnapshot = false;
      }
    }
    return false;
  }
  if (sharedBarrierRaw === undefined && hasAutoSyncSnapshot) {
    if (enabled) {
      autoSyncRevision += 1;
      stopAutoSync();
      schedulerSingleton = null;
      applyingAutoSyncSnapshot = true;
      try {
        useAutoSyncStore.setState({
          enabled: false,
          enabledForDevice: undefined,
          consecutiveFailures: 0,
        });
      } finally {
        applyingAutoSyncSnapshot = false;
      }
    }
    return false;
  }
  syncRevocationBarrierState(null);
  if (!enabled) return false;

  let state: unknown;
  try {
    const raw = window.localStorage.getItem(AUTO_SYNC_STORAGE_KEY);
    if (raw !== null) {
      hasAutoSyncSnapshot = true;
      state = JSON.parse(raw)?.state;
    }
  } catch {
    // Once persisted, an unreadable binding cannot authorize a background write.
  }
  // Keep the in-memory opt-in only while storage has never provided a snapshot.
  if (!hasAutoSyncSnapshot) return true;
  const saved = migrateAutoSyncPersisted(state);
  if (saved.enabled && saved.enabledForDevice === enabledForDevice) return true;

  // Another tab revoked or replaced the binding. Mirror it without writing
  // our stale settings back, even when the key was removed altogether.
  autoSyncRevision += 1;
  stopAutoSync();
  schedulerSingleton = null;
  applyingAutoSyncSnapshot = true;
  try {
    useAutoSyncStore.setState({ ...saved, consecutiveFailures: 0 });
  } finally {
    applyingAutoSyncSnapshot = false;
  }
  return false;
}

function syncConsentFromStorageEvent(key: string | null | undefined): void {
  const touchesAutoSync =
    key === undefined
    || key === null
    || key === AUTO_SYNC_REVOCATION_BARRIER_KEY
    || key === AUTO_SYNC_STORAGE_KEY;
  if (touchesAutoSync) {
    const state = useAutoSyncStore.getState();
    const barrier = readAutoSyncRevocationBarrier(state.revocationBarrier);
    if (isRevocationBarrierActive(barrier) || state.enabled) {
      reconcileAutoSyncBinding();
    } else {
      syncRevocationBarrierState(null);
    }
  }

  const touchesStrategy =
    key === undefined
    || key === null
    || key === SYNC_STRATEGY_REVIEW_KEY;
  if (touchesStrategy) {
    const blocked = useGlobalSyncStore.getState().refreshStrategyReview();
    if (blocked) {
      const { source, cancelTarget } = useGlobalSyncStore.getState();
      if (source === 'auto-sync') cancelTarget?.preflight?.abort();
    }
  }
}

addTypedEventListener<unknown>('storage', (_detail, event) => {
  const rawKey: unknown = 'key' in event ? event.key : undefined;
  const key: string | null | undefined = typeof rawKey === 'string'
    ? rawKey
    : rawKey === null
      ? null
      : undefined;
  syncConsentFromStorageEvent(key);
});

/** Called only once the restore has succeeded and a restart is required. */
export function pauseAutoSyncAfterRestore(): void {
  revokeAutoSync('restore', { clearHistory: true });
}

function getAutoSyncScheduler(): AutoSyncScheduler {
  if (!schedulerSingleton) {
    const scheduler: AutoSyncScheduler = createAutoSyncScheduler({
      // A discarded scheduler must not reschedule itself under a replacement binding.
      isEnabled: () => schedulerSingleton === scheduler && reconcileAutoSyncBinding(),
      // 每次排程都按当前档位求值；未知/损坏的持久化值回退默认档位
      intervalMs: () =>
        AUTO_SYNC_INTERVAL_PRESETS[useAutoSyncStore.getState().intervalPreset]
        ?? AUTO_SYNC_INTERVAL_MS,
      runAutoSync: performAutoSyncOnce,
      onOutcome: (outcome, consecutiveFailures) => {
        if (!reconcileAutoSyncBinding()) return;
        useAutoSyncStore.setState({
          lastOutcome: outcome,
          lastRunAtMs: Date.now(),
          consecutiveFailures,
        });
      },
    });
    schedulerSingleton = scheduler;
  }
  return schedulerSingleton;
}

/**
 * 确保调度器已启动（幂等；开关关闭时为 no-op）。
 *
 * 启动所有权在 App/服务层：App.tsx 在 useAutoSyncStore persist hydration
 * 完成后调用本函数（与 initReminderScheduler 同模式），因此"启动后自动
 * 同步"的语义是：持久化开关为开时，应用启动后调度器即开始计时，无需
 * 进入任何设置页。设置组件（SyncSettingsSection、SyncTab）挂载时的调用
 * 仅为兼容性双保险，可留可删——本函数与底层 start() 均防重，重复调用
 * 不会产生第二个定时器。
 */
export function ensureAutoSyncSchedulerStarted(): void {
  getAutoSyncScheduler().start();
}
