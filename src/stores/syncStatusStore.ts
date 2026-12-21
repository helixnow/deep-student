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

function readPersistedMergeStrategy(): MergeStrategy {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return 'keep_latest';
    const raw = window.localStorage.getItem(SYNC_MERGE_STRATEGY_STORAGE_KEY);
    return isValidMergeStrategy(raw) ? raw : 'keep_latest';
  } catch {
    return 'keep_latest';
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

let mergeStrategyWriteSeq = 0;
let mergeStrategyHydrated = false;
let mergeStrategyHydratePromise: Promise<MergeStrategy> | null = null;

/** 仅供测试：复位合并策略回水状态 */
export function __resetSyncStrategyHydrationForTests(): void {
  mergeStrategyWriteSeq = 0;
  mergeStrategyHydrated = false;
  mergeStrategyHydratePromise = null;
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
  /** 更新并持久化同步合并策略 */
  setSyncStrategy: (strategy: MergeStrategy) => void;
  /** 从后端 settings（sync.merge_strategy）回水合并策略 */
  hydrateSyncStrategy: () => Promise<MergeStrategy>;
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
  syncStrategy: readPersistedMergeStrategy(),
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
  setSyncStrategy: (strategy) => {
    const normalized: MergeStrategy = isValidMergeStrategy(strategy) ? strategy : 'keep_latest';
    mergeStrategyWriteSeq += 1;
    mergeStrategyHydrated = true;
    writePersistedMergeStrategy(normalized);
    set({ syncStrategy: normalized });
    void import('@tauri-apps/api/core')
      .then(({ invoke }) =>
        invoke('save_setting', {
          key: SYNC_MERGE_STRATEGY_SETTING_KEY,
          value: normalized,
        }),
      )
      .catch(() => {
        // Best-effort backend persistence; localStorage mirror already saved
      });
  },
  hydrateSyncStrategy: async () => {
    if (mergeStrategyHydrated) {
      return get().syncStrategy;
    }
    if (!mergeStrategyHydratePromise) {
      const seqAtStart = mergeStrategyWriteSeq;
      mergeStrategyHydratePromise = (async () => {
        try {
          const { invoke } = await import('@tauri-apps/api/core');
          const stored = await invoke<string | null>('get_setting', {
            key: SYNC_MERGE_STRATEGY_SETTING_KEY,
          });
          if (seqAtStart !== mergeStrategyWriteSeq) {
            return get().syncStrategy;
          }
          mergeStrategyHydrated = true;
          if (isValidMergeStrategy(stored)) {
            writePersistedMergeStrategy(stored);
            if (get().syncStrategy !== stored) {
              set({ syncStrategy: stored });
            }
            return stored;
          }
        } catch {
          // Fallback to localStorage mirror when IPC is unavailable
        } finally {
          mergeStrategyHydratePromise = null;
        }
        return get().syncStrategy;
      })();
    }
    return mergeStrategyHydratePromise;
  },
}));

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
  const shouldSkip = () => (auto.enabled && !useAutoSyncStore.getState().enabled)
    || useGlobalSyncStore.getState().hasUnsavedCloudDraft;
  if (shouldSkip()) return 'skipped_unconfigured';
  const busy = () => useSystemStatusStore.getState().maintenanceMode;
  if (busy()) return 'skipped_busy';
  const previous = useGlobalSyncStore.getState().progress;
  const preflight = beginSyncPreflight('auto-sync');
  if (!preflight) return 'skipped_busy';
  let submitted = false;
  try {
    const cloudApi = await preflight.wait(import('@/utils/cloudStorageApi'));
    // A browser may have been offline while another client restored the server.
    // Never authorize a new device using a previous device's local switch.
    const sameDevice = async () => {
      const device = await preflight.wait(cloudApi.getDeviceId().catch(() => null));
      if (!device || shouldSkip()) return false;
      const { enabledForDevice } = useAutoSyncStore.getState();
      if (enabledForDevice && enabledForDevice !== device) {
        pauseAutoSyncAfterRestore();
        return false;
      }
      if (!enabledForDevice) useAutoSyncStore.setState({ enabledForDevice: device });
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
    // The scheduler can run before the settings page has ever mounted.
    await preflight.wait(useGlobalSyncStore.getState().hydrateSyncStrategy());
    if (shouldSkip()) return 'skipped_unconfigured';
    if (auto.enabled && !await sameDevice()) return 'skipped_unconfigured';
    const target = cloudApi.toSafeCloudStorageConfig(config);
    const sameTarget = async () => cloudApi.matchesCloudDestination(
      await cloudApi.loadStoredCloudStorageConfigWithCredentials(), target,
    );
    if (!await preflight.wait(sameTarget()) || shouldSkip()) return 'skipped_unconfigured';
    if (busy()) return 'skipped_busy';
    submitted = true;
    const result = await preflight.submit(() => api.runSyncWithProgress(
      'bidirectional',
      config,
      useGlobalSyncStore.getState().syncStrategy,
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
  setEnabled: (enabled: boolean) => void;
  setIntervalPreset: (preset: AutoSyncIntervalPreset) => void;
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
  const intervalPreset =
    p.intervalPreset === '15m' || p.intervalPreset === '1h' || p.intervalPreset === '6h'
      ? p.intervalPreset
      : AUTO_SYNC_DEFAULT_INTERVAL_PRESET;
  const lastOutcome =
    p.lastOutcome === null || AUTO_SYNC_OUTCOMES.has(p.lastOutcome as AutoSyncOutcome)
      ? p.lastOutcome as AutoSyncOutcome | null
      : null;
  return {
    enabled: p.enabled === true,
    enabledForDevice: p.enabled === true && typeof p.enabledForDevice === 'string'
      ? p.enabledForDevice : undefined,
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

  const discard = (name: string) => {
    try {
      storage.removeItem(name);
    } catch {
      // Best effort: an unavailable storage backend is equivalent to no state.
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
        return parsed as StorageValue<AutoSyncPersisted>;
      } catch {
        discard(name);
        return null;
      }
    },
    setItem: (name, value) => {
      try {
        storage.setItem(name, JSON.stringify(value));
      } catch {
        // Persistence is best effort; runtime auto-sync state remains usable.
      }
    },
    removeItem: discard,
  };
}

export const useAutoSyncStore = create<AutoSyncState>()(
  persist<AutoSyncState, [], [], AutoSyncPersisted>(
    (set) => ({
      enabled: false,
      intervalPreset: AUTO_SYNC_DEFAULT_INTERVAL_PRESET,
      lastOutcome: null,
      lastRunAtMs: null,
      consecutiveFailures: 0,
      setEnabled: (enabled) => {
        set(enabled ? { enabled } : { enabled, enabledForDevice: undefined });
        if (enabled) {
          getAutoSyncScheduler().start();
        } else {
          getAutoSyncScheduler().stop();
          const { source, cancelTarget } = useGlobalSyncStore.getState();
          if (source === 'auto-sync') cancelTarget?.preflight?.abort();
        }
      },
      setIntervalPreset: (preset) => {
        set({ intervalPreset: preset });
        // 已排程的下一轮立刻按新档位重排（未开启/执行中为 no-op）
        getAutoSyncScheduler().reschedule();
      },
    }),
    {
      name: 'dstu-auto-sync',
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
      merge: (persistedState, currentState) => ({
        ...currentState,
        ...migrateAutoSyncPersisted(persistedState),
      }),
    },
  ),
);

let schedulerSingleton: AutoSyncScheduler | null = null;

/** Called only once the restore has succeeded and a restart is required. */
export function pauseAutoSyncAfterRestore(): void {
  useAutoSyncStore.getState().setEnabled(false);
  schedulerSingleton = null; // Backoff belongs to the old device as well.
  useAutoSyncStore.setState({ lastOutcome: null, lastRunAtMs: null, consecutiveFailures: 0 });
}

function getAutoSyncScheduler(): AutoSyncScheduler {
  if (!schedulerSingleton) {
    schedulerSingleton = createAutoSyncScheduler({
      isEnabled: () => useAutoSyncStore.getState().enabled,
      // 每次排程都按当前档位求值；未知/损坏的持久化值回退默认档位
      intervalMs: () =>
        AUTO_SYNC_INTERVAL_PRESETS[useAutoSyncStore.getState().intervalPreset]
        ?? AUTO_SYNC_INTERVAL_MS,
      runAutoSync: performAutoSyncOnce,
      onOutcome: (outcome, consecutiveFailures) => {
        if (!useAutoSyncStore.getState().enabled) return;
        useAutoSyncStore.setState({
          lastOutcome: outcome,
          lastRunAtMs: Date.now(),
          consecutiveFailures,
        });
      },
    });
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
