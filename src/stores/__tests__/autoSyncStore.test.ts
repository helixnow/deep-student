/**
 * 自动同步（R07-autosync）单测
 *
 * 覆盖三层：
 * 1. createAutoSyncScheduler 的时序：启动延迟、固定间隔、失败指数退避与封顶、
 *    skipped 不影响退避计数、关闭开关后停止调度；
 * 2. performAutoSyncOnce 的安全防线：无配置 / 缺凭据 / 凭据状态查询失败时
 *    绝不执行同步（fail-close），与全局同步锁互斥，断层预检 fail-close；
 * 3. useAutoSyncStore：默认关闭、持久化白名单，以及损坏 localStorage 的恢复。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

vi.mock('@/utils/cloudStorageApi', async original => ({
  ...await original<typeof import('@/utils/cloudStorageApi')>(),
  getDeviceId: vi.fn(async () => 'current-device'),
  loadStoredCloudStorageConfigWithCredentials: vi.fn(),
  getCredentialStatus: vi.fn(),
}));

vi.mock('@/api/dataGovernance', () => ({
  DataGovernanceApi: {
    detectPruneGap: vi.fn(),
    countRecordConflicts: vi.fn(async () => ({ total_groups: 0, per_database: {} })),
    listQuarantine: vi.fn(async () => []),
  },
  runSyncWithProgress: vi.fn(),
}));

import {
  __resetSyncStrategyHydrationForTests,
  AUTO_SYNC_STARTUP_DELAY_MS,
  AUTO_SYNC_INTERVAL_MS,
  pauseAutoSyncAfterRestore,
  classifyAutoSyncSkip,
  createAutoSyncScheduler,
  performAutoSyncOnce,
  useAutoSyncStore,
  useGlobalSyncStore,
  type AutoSyncOutcome,
} from '../syncStatusStore';
import {
  loadStoredCloudStorageConfigWithCredentials,
  getCredentialStatus,
  getDeviceId,
  type CloudStorageConfig,
} from '@/utils/cloudStorageApi';
import { DataGovernanceApi, runSyncWithProgress } from '@/api/dataGovernance';
import { useSystemStatusStore } from '../systemStatusStore';

const mockLoadConfig = vi.mocked(loadStoredCloudStorageConfigWithCredentials);
const mockCredentialStatus = vi.mocked(getCredentialStatus);
const mockDetectPruneGap = vi.mocked(DataGovernanceApi.detectPruneGap);
const mockRunSync = vi.mocked(runSyncWithProgress);

const webdavConfig: CloudStorageConfig = {
  provider: 'webdav',
  webdav: { endpoint: 'https://dav.example.com', username: 'u', password: '' },
};

const allCredentialsConfigured = {
  webdavPasswordConfigured: true,
  s3SecretAccessKeyConfigured: true,
  ftpPasswordConfigured: true,
  encryptionPasswordConfigured: false,
};

const noCredentialsConfigured = {
  webdavPasswordConfigured: false,
  s3SecretAccessKeyConfigured: false,
  ftpPasswordConfigured: false,
  encryptionPasswordConfigured: false,
};

describe('createAutoSyncScheduler', () => {
  const timings = {
    startupDelayMs: 1_000,
    intervalMs: 10_000,
    maxBackoffMs: 40_000,
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not schedule anything while disabled (default off)', async () => {
    const run = vi.fn<[], Promise<AutoSyncOutcome>>().mockResolvedValue('success');
    const scheduler = createAutoSyncScheduler({
      isEnabled: () => false,
      runAutoSync: run,
      ...timings,
    });

    scheduler.start();
    expect(scheduler.isScheduled()).toBe(false);
    await vi.advanceTimersByTimeAsync(timings.startupDelayMs * 10);
    expect(run).not.toHaveBeenCalled();
  });

  it('runs first after the startup delay, then at the regular interval on success', async () => {
    const run = vi.fn<[], Promise<AutoSyncOutcome>>().mockResolvedValue('success');
    const scheduler = createAutoSyncScheduler({
      isEnabled: () => true,
      runAutoSync: run,
      ...timings,
    });

    scheduler.start();
    expect(scheduler.isScheduled()).toBe(true);

    await vi.advanceTimersByTimeAsync(timings.startupDelayMs - 1);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(timings.intervalMs);
    expect(run).toHaveBeenCalledTimes(2);
    expect(scheduler.getConsecutiveFailures()).toBe(0);
  });

  it('start() is idempotent: a second call does not double-schedule', async () => {
    const run = vi.fn<[], Promise<AutoSyncOutcome>>().mockResolvedValue('success');
    const scheduler = createAutoSyncScheduler({
      isEnabled: () => true,
      runAutoSync: run,
      ...timings,
    });

    scheduler.start();
    scheduler.start();
    await vi.advanceTimersByTimeAsync(timings.startupDelayMs);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('backs off exponentially on failures and caps at maxBackoffMs', async () => {
    const run = vi.fn<[], Promise<AutoSyncOutcome>>().mockResolvedValue('failure');
    const scheduler = createAutoSyncScheduler({
      isEnabled: () => true,
      runAutoSync: run,
      ...timings,
    });

    scheduler.start();
    await vi.advanceTimersByTimeAsync(timings.startupDelayMs);
    expect(run).toHaveBeenCalledTimes(1);
    expect(scheduler.getConsecutiveFailures()).toBe(1);
    // 第 1 次失败后：10s * 2^1 = 20s
    expect(scheduler.computeNextDelayMs()).toBe(20_000);

    await vi.advanceTimersByTimeAsync(19_999);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    // 第 2 次失败后：10s * 2^2 = 40s（正好到上限）
    expect(scheduler.computeNextDelayMs()).toBe(40_000);

    await vi.advanceTimersByTimeAsync(40_000);
    expect(run).toHaveBeenCalledTimes(3);
    // 第 3 次失败后：10s * 2^3 = 80s → 封顶 40s
    expect(scheduler.getConsecutiveFailures()).toBe(3);
    expect(scheduler.computeNextDelayMs()).toBe(40_000);
  });

  it('a rejected run counts as a failure', async () => {
    const run = vi
      .fn<[], Promise<AutoSyncOutcome>>()
      .mockRejectedValue(new Error('boom'));
    const scheduler = createAutoSyncScheduler({
      isEnabled: () => true,
      runAutoSync: run,
      ...timings,
    });

    scheduler.start();
    await vi.advanceTimersByTimeAsync(timings.startupDelayMs);
    expect(scheduler.getConsecutiveFailures()).toBe(1);
    expect(scheduler.computeNextDelayMs()).toBe(20_000);
  });

  it('a success resets the backoff counter', async () => {
    const run = vi
      .fn<[], Promise<AutoSyncOutcome>>()
      .mockResolvedValueOnce('failure')
      .mockResolvedValueOnce('success');
    const scheduler = createAutoSyncScheduler({
      isEnabled: () => true,
      runAutoSync: run,
      ...timings,
    });

    scheduler.start();
    await vi.advanceTimersByTimeAsync(timings.startupDelayMs);
    expect(scheduler.getConsecutiveFailures()).toBe(1);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(run).toHaveBeenCalledTimes(2);
    expect(scheduler.getConsecutiveFailures()).toBe(0);
    expect(scheduler.computeNextDelayMs()).toBe(timings.intervalMs);
  });

  it('skipped runs (unconfigured/busy) neither count as failures nor reset backoff', async () => {
    const run = vi
      .fn<[], Promise<AutoSyncOutcome>>()
      .mockResolvedValueOnce('failure')
      .mockResolvedValueOnce('skipped_unconfigured')
      .mockResolvedValueOnce('skipped_busy');
    const scheduler = createAutoSyncScheduler({
      isEnabled: () => true,
      runAutoSync: run,
      ...timings,
    });

    scheduler.start();
    await vi.advanceTimersByTimeAsync(timings.startupDelayMs);
    expect(scheduler.getConsecutiveFailures()).toBe(1);

    // skipped_unconfigured：计数保持 1，退避间隔不变
    await vi.advanceTimersByTimeAsync(20_000);
    expect(run).toHaveBeenCalledTimes(2);
    expect(scheduler.getConsecutiveFailures()).toBe(1);
    expect(scheduler.computeNextDelayMs()).toBe(20_000);

    // skipped_busy：同样不影响计数
    await vi.advanceTimersByTimeAsync(20_000);
    expect(run).toHaveBeenCalledTimes(3);
    expect(scheduler.getConsecutiveFailures()).toBe(1);
  });

  it('stop() cancels the pending run', async () => {
    const run = vi.fn<[], Promise<AutoSyncOutcome>>().mockResolvedValue('success');
    const scheduler = createAutoSyncScheduler({
      isEnabled: () => true,
      runAutoSync: run,
      ...timings,
    });

    scheduler.start();
    scheduler.stop();
    expect(scheduler.isScheduled()).toBe(false);
    await vi.advanceTimersByTimeAsync(timings.startupDelayMs * 10);
    expect(run).not.toHaveBeenCalled();
  });

  it('stops rescheduling once the toggle turns off mid-cycle', async () => {
    let enabled = true;
    const run = vi.fn<[], Promise<AutoSyncOutcome>>().mockResolvedValue('success');
    const scheduler = createAutoSyncScheduler({
      isEnabled: () => enabled,
      runAutoSync: run,
      ...timings,
    });

    scheduler.start();
    await vi.advanceTimersByTimeAsync(timings.startupDelayMs);
    expect(run).toHaveBeenCalledTimes(1);
    expect(scheduler.isScheduled()).toBe(true);

    enabled = false;
    await vi.advanceTimersByTimeAsync(timings.intervalMs);
    // 定时器触发但 tick 因开关关闭直接返回，也不再排下一轮
    expect(run).toHaveBeenCalledTimes(1);
    expect(scheduler.isScheduled()).toBe(false);
  });
});

describe('performAutoSyncOnce', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetSyncStrategyHydrationForTests();
    invoke.mockResolvedValue(null);
    useGlobalSyncStore.setState({ isSyncing: false, source: null, syncStrategy: 'keep_latest', hasUnsavedCloudDraft: false });
  });

  it('loads the saved manual resolution policy before the first background run', async () => {
    mockLoadConfig.mockResolvedValue(webdavConfig);
    mockCredentialStatus.mockResolvedValue(allCredentialsConfigured);
    mockDetectPruneGap.mockResolvedValue({ has_gap: false } as never);
    mockRunSync.mockResolvedValue({ success: true } as never);
    invoke.mockResolvedValueOnce('manual');
    await expect(performAutoSyncOnce()).resolves.toBe('success');
    expect(invoke).toHaveBeenCalledWith('get_setting', { key: 'sync.merge_strategy' });
    expect(mockRunSync).toHaveBeenCalledWith('bidirectional', webdavConfig, 'manual');
  });

  it('honors an explicit strategy change during the cloud preflight', async () => {
    mockLoadConfig.mockResolvedValue(webdavConfig);
    mockCredentialStatus.mockResolvedValue(allCredentialsConfigured);
    mockDetectPruneGap.mockImplementationOnce(async () => {
      useGlobalSyncStore.getState().setSyncStrategy('keep_local');
      return { has_gap: false } as never;
    });
    mockRunSync.mockResolvedValue({ success: true } as never);
    await expect(performAutoSyncOnce()).resolves.toBe('success');
    expect(mockRunSync).toHaveBeenCalledWith('bidirectional', webdavConfig, 'keep_local');
  });

  it.each(['disable', 'edit cloud settings'])('stops before the write when the user chooses to %s during preflight', async action => {
    const previous = useAutoSyncStore.getState();
    try {
      useAutoSyncStore.setState({ enabled: true, enabledForDevice: 'current-device' });
      mockLoadConfig.mockResolvedValue(webdavConfig);
      mockCredentialStatus.mockResolvedValue(allCredentialsConfigured);
      mockDetectPruneGap.mockImplementationOnce(async () => {
        if (action === 'disable') useAutoSyncStore.getState().setEnabled(false);
        else useGlobalSyncStore.getState().setHasUnsavedCloudDraft(true);
        return { has_gap: false } as never;
      });
      await expect(performAutoSyncOnce()).resolves.toBe('skipped_unconfigured');
      expect(mockRunSync).not.toHaveBeenCalled();
      expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
    } finally {
      useGlobalSyncStore.getState().setHasUnsavedCloudDraft(false);
      useAutoSyncStore.setState(previous);
    }
  });

  it('skips (fail-close) when no cloud config exists', async () => {
    mockLoadConfig.mockResolvedValue(null);

    await expect(performAutoSyncOnce()).resolves.toBe('skipped_unconfigured');
    expect(mockCredentialStatus).not.toHaveBeenCalled();
    expect(mockRunSync).not.toHaveBeenCalled();
    expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
  });

  it('stops a browser with a pre-restore device ID before it reads the restored cloud target', async () => {
    const previous = useAutoSyncStore.getState();
    try {
      useAutoSyncStore.setState({ enabled: true, enabledForDevice: 'before-restore' });
      await expect(performAutoSyncOnce()).resolves.toBe('skipped_unconfigured');
      expect(mockLoadConfig).not.toHaveBeenCalled();
      expect(mockRunSync).not.toHaveBeenCalled();
      expect(useAutoSyncStore.getState().enabled).toBe(false);
      expect(JSON.parse(localStorage.getItem('dstu-auto-sync')!).state.enabled).toBe(false);
    } finally {
      useAutoSyncStore.setState(previous);
    }
  });

  it('binds already enabled schedules on upgrade without changing the interval', async () => {
    const previous = useAutoSyncStore.getState();
    try {
      useAutoSyncStore.setState({ enabled: true, enabledForDevice: undefined, intervalPreset: '6h' });
      mockLoadConfig.mockResolvedValue(null);
      await performAutoSyncOnce();
      await useAutoSyncStore.persist.rehydrate();
      expect(useAutoSyncStore.getState()).toMatchObject({
        enabled: true, enabledForDevice: 'current-device', intervalPreset: '6h',
      });
    } finally {
      useAutoSyncStore.setState(previous);
    }
  });

  it('skips (fail-close) when credentials for the active provider are missing', async () => {
    mockLoadConfig.mockResolvedValue(webdavConfig);
    mockCredentialStatus.mockResolvedValue(noCredentialsConfigured);

    await expect(performAutoSyncOnce()).resolves.toBe('skipped_unconfigured');
    expect(mockDetectPruneGap).not.toHaveBeenCalled();
    expect(mockRunSync).not.toHaveBeenCalled();
    expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
  });

  it('skips (fail-close) when the credential status query itself fails', async () => {
    mockLoadConfig.mockResolvedValue(webdavConfig);
    mockCredentialStatus.mockRejectedValue(new Error('secure store unavailable'));

    await expect(performAutoSyncOnce()).resolves.toBe('skipped_unconfigured');
    expect(mockRunSync).not.toHaveBeenCalled();
  });

  it('skips when another entry point is syncing, without stealing their lock', async () => {
    mockLoadConfig.mockResolvedValue(webdavConfig);
    mockCredentialStatus.mockResolvedValue(allCredentialsConfigured);
    expect(useGlobalSyncStore.getState().beginSync('manual')).toBe(true);

    await expect(performAutoSyncOnce()).resolves.toBe('skipped_busy');
    expect(mockRunSync).not.toHaveBeenCalled();
    // 手动入口的占用不能被自动同步释放
    expect(useGlobalSyncStore.getState()).toMatchObject({
      isSyncing: true,
      source: 'manual',
    });
  });

  it('fails closed on a prune gap and releases the global lock', async () => {
    mockLoadConfig.mockResolvedValue(webdavConfig);
    mockCredentialStatus.mockResolvedValue(allCredentialsConfigured);
    mockDetectPruneGap.mockResolvedValue({
      has_gap: true,
      since_version: 5,
      min_available_version: 9,
    } as never);

    await expect(performAutoSyncOnce()).resolves.toBe('failure');
    expect(mockRunSync).not.toHaveBeenCalled();
    expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
  });

  it('runs a bidirectional keep_latest sync and reports success', async () => {
    mockLoadConfig.mockResolvedValue(webdavConfig);
    mockCredentialStatus.mockResolvedValue(allCredentialsConfigured);
    mockDetectPruneGap.mockResolvedValue({ has_gap: false } as never);
    mockRunSync.mockResolvedValue({ success: true } as never);

    await expect(performAutoSyncOnce()).resolves.toBe('success');
    expect(mockRunSync).toHaveBeenCalledWith(
      'bidirectional',
      webdavConfig,
      'keep_latest',
    );
    expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
  });

  it('reports failure when the sync command fails, releasing the lock', async () => {
    mockLoadConfig.mockResolvedValue(webdavConfig);
    mockCredentialStatus.mockResolvedValue(allCredentialsConfigured);
    mockDetectPruneGap.mockResolvedValue({ has_gap: false } as never);
    mockRunSync.mockResolvedValue({ success: false } as never);

    await expect(performAutoSyncOnce()).resolves.toBe('failure');
    expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
  });

  it('classifies the cross-process data-governance lock as skipped_busy, not failure', async () => {
    mockLoadConfig.mockResolvedValue(webdavConfig);
    mockCredentialStatus.mockResolvedValue(allCredentialsConfigured);
    mockDetectPruneGap.mockResolvedValue({ has_gap: false } as never);
    // backup-common 的跨进程锁（acquireProcessOperationLockAt）拒绝文案
    mockRunSync.mockRejectedValue(
      new Error(
        '另一个客户端进程正在执行数据治理操作（holder={"operation_id":"sync-1","kind":"sync"}）: 锁文件已存在',
      ),
    );

    await expect(performAutoSyncOnce()).resolves.toBe('skipped_busy');
    // 跳过也要释放全局锁，不能把本进程的同步入口锁死
    expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
  });

  it('classifies the cross-process lock reported inside a sync result as skipped_busy', async () => {
    mockLoadConfig.mockResolvedValue(webdavConfig);
    mockCredentialStatus.mockResolvedValue(allCredentialsConfigured);
    mockDetectPruneGap.mockResolvedValue({ has_gap: false } as never);
    mockRunSync.mockResolvedValue({
      success: false,
      error_message: '另一个客户端进程正在执行数据治理操作: 锁文件已存在',
    } as never);

    await expect(performAutoSyncOnce()).resolves.toBe('skipped_busy');
    expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
  });
});

describe('automatic sync session boundaries', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    useGlobalSyncStore.setState(useGlobalSyncStore.getInitialState());
    useAutoSyncStore.setState(useAutoSyncStore.getInitialState());
    useSystemStatusStore.setState(useSystemStatusStore.getInitialState());
    mockCredentialStatus.mockResolvedValue(allCredentialsConfigured);
    mockLoadConfig.mockResolvedValue(webdavConfig);
    mockDetectPruneGap.mockResolvedValue({ has_gap: false } as never);
    mockRunSync.mockResolvedValue({ success: true } as never);
  });

  afterEach(() => {
    pauseAutoSyncAfterRestore();
    vi.useRealTimers();
  });

  it('preserves the session result and backoff for an incomplete transfer until a verified success', async () => {
    mockRunSync.mockResolvedValueOnce({ success: true, skipped_changes: 1 } as never);
    useAutoSyncStore.getState().setEnabled(true);
    await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
    expect(useAutoSyncStore.getState()).toMatchObject({ lastOutcome: 'failure', consecutiveFailures: 1 });
    await useAutoSyncStore.persist.rehydrate();
    expect(useAutoSyncStore.getState().lastOutcome).toBe('failure');
    await vi.advanceTimersByTimeAsync(AUTO_SYNC_INTERVAL_MS);
    expect(mockRunSync).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(AUTO_SYNC_INTERVAL_MS);
    expect(useAutoSyncStore.getState()).toMatchObject({ lastOutcome: 'success', consecutiveFailures: 0 });
  });

  it('does not authorize a pending write by switching automatic sync off and back on', async () => {
    mockDetectPruneGap.mockImplementationOnce(async () => {
      useAutoSyncStore.getState().setEnabled(false);
      useAutoSyncStore.getState().setEnabled(true);
      return { has_gap: false } as never;
    });
    useAutoSyncStore.getState().setEnabled(true);
    await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
    expect(mockRunSync).not.toHaveBeenCalled();
    expect(useAutoSyncStore.getState().lastOutcome).toBeNull();
    await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
    expect(mockRunSync).toHaveBeenCalledOnce();
    expect(useAutoSyncStore.getState().lastOutcome).toBe('success');
  });

  it('never attributes a late transfer failure to the restored session', async () => {
    let reject!: (error: Error) => void;
    mockRunSync.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    useAutoSyncStore.getState().setEnabled(true);
    await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
    expect(mockRunSync).toHaveBeenCalledOnce();
    pauseAutoSyncAfterRestore();
    useAutoSyncStore.getState().setEnabled(true);
    reject(new Error('interrupted'));
    await vi.advanceTimersByTimeAsync(1);
    expect(useAutoSyncStore.getState()).toMatchObject({ lastOutcome: null, consecutiveFailures: 0 });
    await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
    expect(mockRunSync).toHaveBeenCalledTimes(2);
    expect(useAutoSyncStore.getState().lastOutcome).toBe('success');
  });

  it('resets scheduler backoff on restore as well as clearing its persisted status', async () => {
    mockRunSync.mockRejectedValue(new Error('offline'));
    useAutoSyncStore.getState().setEnabled(true);
    await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
    pauseAutoSyncAfterRestore();
    useAutoSyncStore.getState().setEnabled(true);
    await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
    expect(useAutoSyncStore.getState().consecutiveFailures).toBe(1);
  });

  it('stops a pending write if a remote restore changed the device during preflight', async () => {
    vi.mocked(getDeviceId).mockResolvedValueOnce('before').mockResolvedValueOnce('after');
    useAutoSyncStore.getState().setEnabled(true);
    await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
    expect(mockRunSync).not.toHaveBeenCalled();
    expect(useAutoSyncStore.getState()).toMatchObject({ enabled: false, lastOutcome: null });
  });

  it.each(['before', 'during'])('leaves local backup maintenance intact when it starts %s preflight', async when => {
    const enter = () => useSystemStatusStore.getState().enterMaintenanceMode('local backup');
    if (when === 'before') enter();
    else mockDetectPruneGap.mockImplementationOnce(async () => { enter(); return { has_gap: false } as never; });
    await expect(performAutoSyncOnce()).resolves.toBe('skipped_busy');
    if (when === 'before') expect(mockLoadConfig).not.toHaveBeenCalled();
    expect(mockRunSync).not.toHaveBeenCalled();
    expect(useSystemStatusStore.getState()).toMatchObject({ maintenanceMode: true, maintenanceReason: 'local backup' });
    expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
  });

  it('recognizes a structured host lease refusal before applying network backoff', async () => {
    mockRunSync.mockRejectedValueOnce({ code: 'E_SYNC_LEASE_HELD', message: 'lease held' });
    await expect(performAutoSyncOnce()).resolves.toBe('skipped_lease_held');
  });
});

describe('classifyAutoSyncSkip', () => {
  it('maps the cross-process data-governance lock text to skipped_busy', () => {
    expect(classifyAutoSyncSkip('另一个客户端进程正在执行数据治理操作: 锁文件已存在')).toBe('skipped_busy');
    // 已有两类互斥文案保持原分类
    expect(classifyAutoSyncSkip('另一个数据治理任务（同步/备份/恢复）正在进行中，请稍后再试。')).toBe('skipped_busy');
    expect(classifyAutoSyncSkip('已有数据治理操作正在运行')).toBe('skipped_busy');
    // 无法识别的一律返回 null（照旧计失败）
    expect(classifyAutoSyncSkip('WebDAV 401 Unauthorized')).toBeNull();
  });
});

describe('useAutoSyncStore', () => {
  beforeEach(() => {
    useAutoSyncStore.setState({
      enabled: false,
      intervalPreset: '15m',
      lastOutcome: null,
      lastRunAtMs: null,
      consecutiveFailures: 0,
    });
  });

  it('is disabled by default', () => {
    expect(useAutoSyncStore.getState().enabled).toBe(false);
  });

  it('persists enabled, intervalPreset and last-run status (not consecutiveFailures)', () => {
    // [R11-autosync2] 持久化面扩展：档位与上次结果随 enabled 一起落盘，
    // 重启后 UI 仍能回答「上次自动同步是什么时候、结果如何」；
    // consecutiveFailures 是调度器运行时状态，仍不持久化。
    useAutoSyncStore.getState().setEnabled(true);
    try {
      const raw = localStorage.getItem('dstu-auto-sync');
      expect(raw).toBeTruthy();
      const parsed = JSON.parse(raw ?? '{}') as { state?: unknown };
      expect(parsed.state).toEqual({
        enabled: true,
        intervalPreset: '15m',
        lastOutcome: null,
        lastRunAtMs: null,
      });
    } finally {
      // 关闭以停掉 setEnabled(true) 启动的单例调度器，避免测试残留定时器
      useAutoSyncStore.getState().setEnabled(false);
    }
  });

  it('discards malformed persisted JSON and completes hydration with defaults', async () => {
    localStorage.setItem('dstu-auto-sync', '{"state":');

    await useAutoSyncStore.persist.rehydrate();

    expect(useAutoSyncStore.persist.hasHydrated()).toBe(true);
    expect(useAutoSyncStore.getState()).toMatchObject({
      enabled: false,
      intervalPreset: '15m',
      lastOutcome: null,
      lastRunAtMs: null,
      consecutiveFailures: 0,
    });
    expect(localStorage.getItem('dstu-auto-sync')).toBeNull();
  });

  it('sanitizes invalid fields from a current-version persisted envelope', async () => {
    localStorage.setItem('dstu-auto-sync', JSON.stringify({
      version: 2,
      state: {
        enabled: 'true',
        intervalPreset: 'daily',
        lastOutcome: 'unknown',
        lastRunAtMs: -1,
      },
    }));

    await useAutoSyncStore.persist.rehydrate();

    expect(useAutoSyncStore.getState()).toMatchObject({
      enabled: false,
      intervalPreset: '15m',
      lastOutcome: null,
      lastRunAtMs: null,
    });
  });
});
