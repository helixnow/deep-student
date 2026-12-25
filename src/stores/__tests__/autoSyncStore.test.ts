/**
 * 自动同步（R07-autosync）单测
 *
 * 覆盖四层：
 * 1. createAutoSyncScheduler 的时序：启动延迟、固定间隔、失败指数退避与封顶、
 *    skipped 不影响退避计数、关闭开关后停止调度；
 * 2. performAutoSyncOnce 的安全防线：无配置 / 缺凭据 / 凭据状态查询失败时
 *    绝不执行同步（fail-close），与全局同步锁互斥，断层预检 fail-close；
 * 3. 跨标签页设备绑定、持久化撤回屏障（D9/D10）、storage 事件与冷重启防护；
 * 4. useAutoSyncStore：默认关闭、持久化白名单，以及损坏 localStorage 的恢复。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MergeStrategy } from '@/types/dataGovernance';

const { invoke, listen, mockRunSync } = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(async () => () => {}),
  mockRunSync: vi.fn(),
}));

// Count the host command, including its arguments, only after listener setup and preflight.
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (command: string, args?: Record<string, unknown>) => {
    if (command !== 'data_governance_run_sync_with_progress') return invoke(command, args);
    const { direction, cloudConfig, strategy, ...extra } = args ?? {};
    return mockRunSync(direction, cloudConfig, strategy, ...Object.values(extra));
  },
}));

vi.mock('@tauri-apps/api/event', () => ({ listen }));

vi.mock('@/utils/cloudStorageApi', async original => ({
  ...await original<typeof import('@/utils/cloudStorageApi')>(),
  getDeviceId: vi.fn(async () => 'current-device'),
  loadStoredCloudStorageConfigWithCredentials: vi.fn(),
  getCredentialStatus: vi.fn(),
  resolveCloudStorageConfig: vi.fn(),
}));

vi.mock('@/api/dataGovernance', async original => ({
  runSyncWithProgress: (await original<typeof import('@/api/dataGovernance')>()).runSyncWithProgress,
  DataGovernanceApi: {
    detectPruneGap: vi.fn(),
    countRecordConflicts: vi.fn(async () => ({ total_groups: 0, per_database: {} })),
    listQuarantine: vi.fn(async () => []),
  },
}));

import {
  __resetSyncProgressListenerForTests,
  __resetSyncStrategyHydrationForTests,
  AUTO_SYNC_INTERVAL_MS,
  AUTO_SYNC_REVOCATION_BARRIER_KEY,
  AUTO_SYNC_STARTUP_DELAY_MS,
  AUTO_SYNC_STORAGE_KEY,
  SYNC_MERGE_STRATEGY_SETTING_KEY,
  SYNC_MERGE_STRATEGY_STORAGE_KEY,
  SYNC_STRATEGY_REVIEW_KEY,
  beginPendingAutoSyncRevocation,
  classifyAutoSyncSkip,
  completePendingAutoSyncRevocation,
  createAutoSyncScheduler,
  ensureAutoSyncSchedulerStarted,
  getAutoSyncRevocationBarrier,
  pauseAutoSyncAfterRestore,
  performAutoSyncOnce,
  useAutoSyncStore,
  useGlobalSyncStore,
  type AutoSyncOutcome,
} from '../syncStatusStore';
import {
  getCredentialStatus,
  getDeviceId,
  loadStoredCloudStorageConfigWithCredentials,
  resolveCloudStorageConfig,
  type CloudStorageConfig,
} from '@/utils/cloudStorageApi';
import { DataGovernanceApi } from '@/api/dataGovernance';
import { useSystemStatusStore } from '../systemStatusStore';

const mockLoadConfig = vi.mocked(loadStoredCloudStorageConfigWithCredentials);
const mockResolveConfig = vi.mocked(resolveCloudStorageConfig);
const mockCredentialStatus = vi.mocked(getCredentialStatus);
const mockDetectPruneGap = vi.mocked(DataGovernanceApi.detectPruneGap);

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

let storedStrategy: MergeStrategy | null = null;
let strategyRev = 1;

function resetStrategyHost(initial: MergeStrategy | null = null) {
  storedStrategy = initial;
  strategyRev = 1;
  invoke.mockReset().mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    if (command === 'get_settings_by_prefix' && args?.prefix === SYNC_MERGE_STRATEGY_SETTING_KEY) {
      return storedStrategy
        ? [[SYNC_MERGE_STRATEGY_SETTING_KEY, storedStrategy, `2026-12-25T00:00:0${strategyRev}Z`]]
        : [];
    }
    if (command === 'get_setting' && args?.key === SYNC_MERGE_STRATEGY_SETTING_KEY) {
      return storedStrategy;
    }
    if (command === 'save_setting' && args?.key === SYNC_MERGE_STRATEGY_SETTING_KEY) {
      storedStrategy = args.value as MergeStrategy;
      strategyRev += 1;
      return true;
    }
    return null;
  });
}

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
    expect(scheduler.computeNextDelayMs()).toBe(20_000);

    await vi.advanceTimersByTimeAsync(19_999);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    expect(scheduler.computeNextDelayMs()).toBe(40_000);

    await vi.advanceTimersByTimeAsync(40_000);
    expect(run).toHaveBeenCalledTimes(3);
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

    await vi.advanceTimersByTimeAsync(20_000);
    expect(run).toHaveBeenCalledTimes(2);
    expect(scheduler.getConsecutiveFailures()).toBe(1);
    expect(scheduler.computeNextDelayMs()).toBe(20_000);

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
    expect(run).toHaveBeenCalledTimes(1);
    expect(scheduler.isScheduled()).toBe(false);
  });
});

describe('performAutoSyncOnce', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    __resetSyncProgressListenerForTests();
    __resetSyncStrategyHydrationForTests();
    resetStrategyHost(null);
    listen.mockResolvedValue(() => {});
    vi.mocked(getDeviceId).mockReset().mockResolvedValue('current-device');
    mockResolveConfig.mockReset().mockResolvedValue(webdavConfig);
    useGlobalSyncStore.setState({
      isSyncing: false,
      source: null,
      syncStrategy: 'keep_latest',
      hasUnsavedCloudDraft: false,
      strategySave: null,
      failedStrategy: null,
      strategyReviewCheck: null,
    });
    useAutoSyncStore.setState({
      enabled: false,
      enabledForDevice: undefined,
      revocationBarrier: null,
      revocationPending: false,
    });
  });

  it('loads the saved manual resolution policy before the first background run', async () => {
    resetStrategyHost('manual');
    mockLoadConfig.mockResolvedValue(webdavConfig);
    mockCredentialStatus.mockResolvedValue(allCredentialsConfigured);
    mockDetectPruneGap.mockResolvedValue({ has_gap: false } as never);
    mockRunSync.mockResolvedValue({ success: true } as never);

    await expect(performAutoSyncOnce()).resolves.toBe('success');
    expect(invoke).toHaveBeenCalledWith('get_settings_by_prefix', { prefix: 'sync.merge_strategy' });
    expect(mockRunSync).toHaveBeenCalledWith('bidirectional', webdavConfig, 'manual');
  });

  it('honors an explicit strategy change during the cloud preflight', async () => {
    await useGlobalSyncStore.getState().hydrateSyncStrategy();
    mockLoadConfig.mockResolvedValue(webdavConfig);
    mockCredentialStatus.mockResolvedValue(allCredentialsConfigured);
    mockDetectPruneGap.mockImplementationOnce(async () => {
      void useGlobalSyncStore.getState().setSyncStrategy('keep_local');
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
      expect(JSON.parse(localStorage.getItem(AUTO_SYNC_STORAGE_KEY)!).state.enabled).toBe(false);
    } finally {
      useAutoSyncStore.setState(previous);
    }
  });

  it('pauses an unbound schedule before reading cloud credentials, even without hydration', async () => {
    const previous = useAutoSyncStore.getState();
    try {
      useAutoSyncStore.setState({ enabled: true, enabledForDevice: undefined, intervalPreset: '6h' });
      await expect(performAutoSyncOnce()).resolves.toBe('skipped_unconfigured');
      expect(mockLoadConfig).not.toHaveBeenCalled();
      await useAutoSyncStore.persist.rehydrate();
      expect(useAutoSyncStore.getState()).toMatchObject({
        enabled: false,
        enabledForDevice: undefined,
        intervalPreset: '6h',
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
    mockRunSync.mockRejectedValue(
      new Error(
        '另一个客户端进程正在执行数据治理操作（holder={"operation_id":"sync-1","kind":"sync"}）: 锁文件已存在',
      ),
    );

    await expect(performAutoSyncOnce()).resolves.toBe('skipped_busy');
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
    localStorage.clear();
    __resetSyncProgressListenerForTests();
    __resetSyncStrategyHydrationForTests();
    resetStrategyHost(null);
    listen.mockResolvedValue(() => {});
    vi.mocked(getDeviceId).mockReset().mockResolvedValue('current-device');
    vi.useFakeTimers();
    useGlobalSyncStore.setState(useGlobalSyncStore.getInitialState());
    useAutoSyncStore.setState(useAutoSyncStore.getInitialState());
    useSystemStatusStore.setState(useSystemStatusStore.getInitialState());
    mockCredentialStatus.mockResolvedValue(allCredentialsConfigured);
    mockLoadConfig.mockResolvedValue(webdavConfig);
    mockResolveConfig.mockResolvedValue(webdavConfig);
    mockDetectPruneGap.mockResolvedValue({ has_gap: false } as never);
    mockRunSync.mockResolvedValue({ success: true } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    pauseAutoSyncAfterRestore();
    localStorage.clear();
    vi.useRealTimers();
  });

  it.each([
    { version: 1, state: { enabled: true }, preset: '15m' },
    { version: 2, state: { enabled: true, intervalPreset: '6h' }, preset: '6h' },
    { version: 2, state: { enabled: true, enabledForDevice: '  ', intervalPreset: '1h' }, preset: '1h' },
  ])('requires explicit consent after hydrating an unbound v$version schedule ($preset)', async ({ version, state, preset }) => {
    localStorage.setItem(AUTO_SYNC_STORAGE_KEY, JSON.stringify({ version, state }));
    await useAutoSyncStore.persist.rehydrate();
    ensureAutoSyncSchedulerStarted();
    await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
    expect(getDeviceId).not.toHaveBeenCalled();
    expect(mockLoadConfig).not.toHaveBeenCalled();
    expect(mockRunSync).not.toHaveBeenCalled();
    expect(useAutoSyncStore.getState()).toMatchObject({ enabled: false, enabledForDevice: undefined, intervalPreset: preset });
    expect(JSON.parse(localStorage.getItem(AUTO_SYNC_STORAGE_KEY)!).state.enabled).toBe(false);
    useAutoSyncStore.getState().setEnabled(true);
    await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
    expect(mockRunSync).toHaveBeenCalledOnce();
    expect(useAutoSyncStore.getState().intervalPreset).toBe(preset);
  });

  it.each([false, true])('refuses a replayed device after restarting before the first tick (offline: %s)', async offline => {
    vi.mocked(getDeviceId).mockResolvedValue('original');
    useAutoSyncStore.getState().setEnabled(true);
    await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS - 1);
    const snapshot = localStorage.getItem(AUTO_SYNC_STORAGE_KEY)!;
    pauseAutoSyncAfterRestore();
    localStorage.setItem(AUTO_SYNC_STORAGE_KEY, snapshot);
    vi.mocked(getDeviceId).mockResolvedValue('restored');
    await useAutoSyncStore.persist.rehydrate();
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(!offline);
    ensureAutoSyncSchedulerStarted();
    await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
    if (offline) {
      online.mockReturnValue(true);
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(mockRunSync).not.toHaveBeenCalled();
    expect(mockLoadConfig).not.toHaveBeenCalled();
    expect(JSON.parse(snapshot).state).toMatchObject({ enabled: true, enabledForDevice: 'original' });
    expect(useAutoSyncStore.getState()).toMatchObject({ enabled: false, enabledForDevice: undefined });
    expect(JSON.parse(localStorage.getItem(AUTO_SYNC_STORAGE_KEY)!).state.enabled).toBe(false);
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

  it('does not submit an old preflight or revoke a replacement binding', async () => {
    useAutoSyncStore.setState({ enabled: true, enabledForDevice: 'current-device' });
    mockDetectPruneGap.mockImplementationOnce(async () => {
      useAutoSyncStore.setState({ enabledForDevice: 'replacement' });
      return { has_gap: false } as never;
    });
    await expect(performAutoSyncOnce()).resolves.toBe('skipped_unconfigured');
    expect(mockRunSync).not.toHaveBeenCalled();
    expect(useAutoSyncStore.getState()).toMatchObject({ enabled: true, enabledForDevice: 'replacement' });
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

  describe('tabs sharing automatic sync settings', () => {
    const key = AUTO_SYNC_STORAGE_KEY;

    async function startPendingOptIn() {
      vi.resetModules();
      const peer = await import('../syncStatusStore');
      let finish!: (device: string) => void;
      vi.mocked(getDeviceId).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
      peer.useAutoSyncStore.getState().setEnabled(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(getDeviceId).toHaveBeenCalledOnce();
      expect(peer.useAutoSyncStore.getState().enabled).toBe(false);
      return { peer, finish };
    }

    it.each(['disable', 'restore', 'remove', 'replace', 'change interval'])(
      'does not publish a pending opt-in after another tab chooses to %s',
      async action => {
        const { peer, finish } = await startPendingOptIn();

        if (action === 'disable') {
          useAutoSyncStore.getState().setEnabled(true);
          await vi.advanceTimersByTimeAsync(0);
          expect(useAutoSyncStore.getState().enabled).toBe(true);
          useAutoSyncStore.getState().setEnabled(false);
        } else if (action === 'restore') pauseAutoSyncAfterRestore();
        else if (action === 'remove') localStorage.removeItem(key);
        else if (action === 'replace') {
          useAutoSyncStore.setState({ enabled: true, enabledForDevice: 'replacement', intervalPreset: '6h' });
        } else useAutoSyncStore.getState().setIntervalPreset('1h');

        const saved = localStorage.getItem(key);
        const write = vi.spyOn(localStorage, 'setItem');
        finish('current-device');
        await vi.advanceTimersByTimeAsync(0);
        expect(write).not.toHaveBeenCalledWith(key, expect.anything());
        expect(localStorage.getItem(key)).toBe(saved);
        expect(peer.useAutoSyncStore.getState().enabled).toBe(false);
        await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
        expect(mockLoadConfig).not.toHaveBeenCalled();
        expect(mockRunSync).not.toHaveBeenCalled();
      },
    );

    it('remains off after reopening before the first tick if a peer revoked a pending opt-in', async () => {
      const { finish } = await startPendingOptIn();
      useAutoSyncStore.getState().setEnabled(true);
      await vi.advanceTimersByTimeAsync(0);
      useAutoSyncStore.getState().setEnabled(false);
      finish('current-device');
      await vi.advanceTimersByTimeAsync(0);

      vi.clearAllTimers();
      vi.resetModules();
      const reopened = await import('../syncStatusStore');
      reopened.ensureAutoSyncSchedulerStarted();
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
      expect(mockRunSync).not.toHaveBeenCalled();
      expect(reopened.useAutoSyncStore.getState().enabled).toBe(false);
    });

    it('lets only the latest of two pending opt-ins bind the device', async () => {
      const { peer, finish } = await startPendingOptIn();
      let confirm!: (device: string) => void;
      vi.mocked(getDeviceId).mockReturnValueOnce(new Promise(resolve => { confirm = resolve; }));
      useAutoSyncStore.getState().setEnabled(true);
      await vi.advanceTimersByTimeAsync(0);
      const pending = localStorage.getItem(key);
      finish('old-device');
      await vi.advanceTimersByTimeAsync(0);
      expect(localStorage.getItem(key)).toBe(pending);
      expect(peer.useAutoSyncStore.getState().enabled).toBe(false);
      confirm('current-device');
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
      expect(mockRunSync).toHaveBeenCalledOnce();
      expect(useAutoSyncStore.getState().enabledForDevice).toBe('current-device');
    });

    it('rejects a pending opt-in if a previously readable snapshot becomes unavailable', async () => {
      const { peer, finish } = await startPendingOptIn();
      const saved = localStorage.getItem(key);
      const read = vi.spyOn(localStorage, 'getItem').mockImplementation(() => { throw new Error('unavailable'); });
      finish('current-device');
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
      read.mockRestore();
      expect(localStorage.getItem(key)).toBe(saved);
      expect(peer.useAutoSyncStore.getState().enabled).toBe(false);
      expect(mockRunSync).not.toHaveBeenCalled();
    });

    it('does not persist a memory-only opt-in over a peer disable while reads are unavailable', async () => {
      localStorage.removeItem(key);
      const read = vi.spyOn(localStorage, 'getItem').mockImplementation(() => { throw new Error('unavailable'); });
      const { peer, finish } = await startPendingOptIn();
      useAutoSyncStore.getState().setEnabled(false);
      const write = vi.spyOn(localStorage, 'setItem');
      finish('current-device');
      await vi.advanceTimersByTimeAsync(0);
      read.mockRestore();
      expect(write).not.toHaveBeenCalledWith(key, expect.anything());
      expect(JSON.parse(localStorage.getItem(key)!).state.enabled).toBe(false);
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
      expect(mockRunSync).not.toHaveBeenCalled();
      expect(peer.useAutoSyncStore.getState().enabled).toBe(false);
    });

    async function startPeer() {
      useAutoSyncStore.setState({ enabled: true, enabledForDevice: 'current-device' });
      vi.resetModules();
      const peer = await import('../syncStatusStore');
      expect(peer.useAutoSyncStore).not.toBe(useAutoSyncStore);
      expect(peer.useAutoSyncStore.getState().enabled).toBe(true);
      peer.ensureAutoSyncSchedulerStarted();
      return peer;
    }

    it.each(['disable', 'restore', 'remove'])('stops a stale timer after %s in another tab', async action => {
      const peer = await startPeer();
      if (action === 'disable') useAutoSyncStore.getState().setEnabled(false);
      else if (action === 'restore') pauseAutoSyncAfterRestore();
      else localStorage.removeItem(key);
      const saved = localStorage.getItem(key);
      const write = vi.spyOn(localStorage, 'setItem');

      await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS + AUTO_SYNC_INTERVAL_MS);
      expect(mockRunSync).not.toHaveBeenCalled();
      expect(getDeviceId).not.toHaveBeenCalled();
      expect(mockLoadConfig).not.toHaveBeenCalled();
      expect(peer.useAutoSyncStore.getState()).toMatchObject({ enabled: false, enabledForDevice: undefined });
      expect(write).not.toHaveBeenCalledWith(key, expect.anything());
      expect(localStorage.getItem(key)).toBe(saved);
    });

    it('checks for a remote disable during the final device lookup', async () => {
      const peer = await startPeer();
      vi.mocked(getDeviceId).mockResolvedValueOnce('current-device').mockImplementationOnce(async () => {
        useAutoSyncStore.getState().setEnabled(false);
        return 'current-device';
      });
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
      expect(mockRunSync).not.toHaveBeenCalled();
      expect(peer.useAutoSyncStore.getState().enabled).toBe(false);
    });

    it('does not persist a skipped outcome over a restore pause', async () => {
      await startPeer();
      mockLoadConfig.mockImplementationOnce(async () => {
        pauseAutoSyncAfterRestore();
        return null;
      });
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
      expect(mockLoadConfig).toHaveBeenCalledOnce();
      expect(mockRunSync).not.toHaveBeenCalled();
      expect(JSON.parse(localStorage.getItem(key)!).state).toMatchObject({ enabled: false, lastOutcome: null });
    });

    it.each(['disable', 'replace'])('drops a late result after another tab chooses to %s', async action => {
      const peer = await startPeer();
      let reject!: (error: Error) => void;
      mockRunSync.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
      expect(mockRunSync).toHaveBeenCalledOnce();
      if (action === 'disable') useAutoSyncStore.getState().setEnabled(false);
      else useAutoSyncStore.setState({ enabledForDevice: 'replacement' });
      const saved = localStorage.getItem(key);

      reject(new Error('late failure'));
      await vi.advanceTimersByTimeAsync(2 * AUTO_SYNC_INTERVAL_MS);
      expect(localStorage.getItem(key)).toBe(saved);
      expect(peer.useAutoSyncStore.getState().lastOutcome).toBeNull();
      expect(mockRunSync).toHaveBeenCalledOnce();
    });

    it('keeps an unchanged binding while offline and syncs after reconnecting', async () => {
      const peer = await startPeer();
      const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
      expect(getDeviceId).not.toHaveBeenCalled();
      online.mockReturnValue(true);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mockRunSync).toHaveBeenCalledOnce();
      expect(peer.useAutoSyncStore.getState()).toMatchObject({
        enabled: true, enabledForDevice: 'current-device', lastOutcome: 'success',
      });
    });

    it.each(['getItem', 'setItem'] as const)('keeps an in-memory opt-in if %s has always failed', async method => {
      localStorage.removeItem(key);
      vi.spyOn(localStorage, method).mockImplementation(() => { throw new Error('unavailable'); });
      vi.resetModules();
      const peer = await import('../syncStatusStore');
      peer.useAutoSyncStore.getState().setEnabled(true);
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
      expect(mockRunSync).toHaveBeenCalledOnce();
      expect(peer.useAutoSyncStore.getState().lastOutcome).toBe('success');
    });

    it('honors another tab’s disable when storage becomes available before the first tick', async () => {
      localStorage.removeItem(key);
      const write = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('unavailable'); });
      vi.resetModules();
      const peer = await import('../syncStatusStore');
      peer.useAutoSyncStore.getState().setEnabled(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(peer.useAutoSyncStore.getState().enabled).toBe(true);
      write.mockRestore();
      useAutoSyncStore.getState().setEnabled(false);
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
      expect(mockRunSync).not.toHaveBeenCalled();
      expect(JSON.parse(localStorage.getItem(key)!).state.enabled).toBe(false);
    });
  });

  describe('durable pending-revocation & cross-window consent barriers (D9 / D10)', () => {
    const bindingKey = AUTO_SYNC_STORAGE_KEY;
    const barrierKey = AUTO_SYNC_REVOCATION_BARRIER_KEY;

    function blockBindingWrites() {
      const originalSetItem = localStorage.setItem.bind(localStorage);
      const originalRemoveItem = localStorage.removeItem.bind(localStorage);
      const setSpy = vi.spyOn(localStorage, 'setItem').mockImplementation((k: string, v: string) => {
        if (k === bindingKey) throw new Error('transient binding write failure');
        originalSetItem(k, v);
      });
      const removeSpy = vi.spyOn(localStorage, 'removeItem').mockImplementation((k: string) => {
        if (k === bindingKey) throw new Error('transient binding remove failure');
        originalRemoveItem(k);
      });
      return () => {
        setSpy.mockRestore();
        removeSpy.mockRestore();
      };
    }

    it('D9: Window A fails revocation save -> freshly initialized Window B sees durable barrier and dispatches 0 auto-syncs', async () => {
      useAutoSyncStore.setState({ enabled: true, enabledForDevice: 'current-device' });
      expect(JSON.parse(localStorage.getItem(bindingKey)!).state.enabled).toBe(true);

      const restoreStorage = blockBindingWrites();
      try {
        useAutoSyncStore.getState().setEnabled(false);
      } finally {
        restoreStorage();
      }

      // Window A surfaces warning and retains durable barrier while stale binding remains.
      expect(useAutoSyncStore.getState()).toMatchObject({
        enabled: false,
        enabledForDevice: undefined,
        revocationPending: true,
      });
      expect(getAutoSyncRevocationBarrier()).toMatchObject({
        reason: 'revoke',
        deviceId: 'current-device',
      });
      expect(JSON.parse(localStorage.getItem(bindingKey)!).state.enabled).toBe(true);
      expect(localStorage.getItem(barrierKey)).toBeTruthy();

      // Newly opened Window B (independent module/store reading same localStorage).
      vi.resetModules();
      const windowB = await import('../syncStatusStore');
      expect(windowB.useAutoSyncStore.getState()).toMatchObject({
        enabled: false,
        enabledForDevice: undefined,
        revocationPending: true,
      });
      windowB.ensureAutoSyncSchedulerStarted();
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS + AUTO_SYNC_INTERVAL_MS);
      await expect(windowB.performAutoSyncOnce()).resolves.toBe('skipped_unconfigured');
      expect(mockLoadConfig).not.toHaveBeenCalled();
      expect(mockRunSync).not.toHaveBeenCalled();
    });

    it('D9: already-open Window B reacts immediately to cross-window storage event for revocation barrier', async () => {
      useAutoSyncStore.setState({ enabled: true, enabledForDevice: 'current-device' });
      vi.resetModules();
      const windowB = await import('../syncStatusStore');
      expect(windowB.useAutoSyncStore.getState().enabled).toBe(true);
      windowB.ensureAutoSyncSchedulerStarted();

      // Window A fails revocation save -> persists barrier while stale binding remains.
      const restoreStorage = blockBindingWrites();
      try {
        useAutoSyncStore.getState().setEnabled(false);
      } finally {
        restoreStorage();
      }

      // Simulate browser cross-window storage notification arriving in Window B.
      window.dispatchEvent(new StorageEvent('storage', {
        key: barrierKey,
        newValue: localStorage.getItem(barrierKey),
      }));

      expect(windowB.useAutoSyncStore.getState()).toMatchObject({
        enabled: false,
        enabledForDevice: undefined,
        revocationPending: true,
      });
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS + AUTO_SYNC_INTERVAL_MS);
      expect(mockLoadConfig).not.toHaveBeenCalled();
      expect(mockRunSync).not.toHaveBeenCalled();
    });

    it('D10: revocation fails -> cold restart before retry dispatches 0 -> retry succeeds -> marker clears & cold restart still dispatches 0', async () => {
      useAutoSyncStore.setState({ enabled: true, enabledForDevice: 'current-device' });

      // Transient revocation persistence failure (e.g. before retry succeeds).
      const restoreStorage = blockBindingWrites();
      try {
        useAutoSyncStore.getState().setEnabled(false);
      } finally {
        restoreStorage();
      }
      expect(useAutoSyncStore.getState().revocationPending).toBe(true);
      expect(JSON.parse(localStorage.getItem(bindingKey)!).state.enabled).toBe(true);

      // Simulate full cold restart BEFORE retry: reset all in-memory stores & timers,
      // keeping localStorage (including stale enabled:true binding + durable barrier).
      vi.clearAllTimers();
      vi.resetModules();
      const coldBeforeRetry = await import('../syncStatusStore');
      expect(coldBeforeRetry.useAutoSyncStore.getState()).toMatchObject({
        enabled: false,
        enabledForDevice: undefined,
        revocationPending: true,
      });
      coldBeforeRetry.ensureAutoSyncSchedulerStarted();
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS + AUTO_SYNC_INTERVAL_MS);
      expect(mockLoadConfig).not.toHaveBeenCalled();
      expect(mockRunSync).not.toHaveBeenCalled();

      // Now user explicitly retries revocation after storage recovers.
      expect(coldBeforeRetry.useAutoSyncStore.getState().retryPendingRevocation()).toBe(true);
      expect(coldBeforeRetry.useAutoSyncStore.getState()).toMatchObject({
        enabled: false,
        enabledForDevice: undefined,
        revocationPending: false,
        revocationBarrier: null,
      });
      expect(localStorage.getItem(barrierKey)).toBeNull();
      expect(JSON.parse(localStorage.getItem(bindingKey)!).state.enabled).toBe(false);

      // Second cold restart AFTER retry succeeded: barrier cleared and still 0 dispatches.
      vi.clearAllTimers();
      vi.resetModules();
      const coldAfterRetry = await import('../syncStatusStore');
      expect(coldAfterRetry.useAutoSyncStore.getState()).toMatchObject({
        enabled: false,
        enabledForDevice: undefined,
        revocationPending: false,
        revocationBarrier: null,
      });
      coldAfterRetry.ensureAutoSyncSchedulerStarted();
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS + AUTO_SYNC_INTERVAL_MS);
      expect(mockLoadConfig).not.toHaveBeenCalled();
      expect(mockRunSync).not.toHaveBeenCalled();
    });

    it('D10: beginPendingAutoSyncRevocation blocks cold restarts until completePendingAutoSyncRevocation succeeds', async () => {
      useAutoSyncStore.setState({ enabled: true, enabledForDevice: 'current-device' });
      beginPendingAutoSyncRevocation('restore', 'current-device');

      expect(useAutoSyncStore.getState()).toMatchObject({
        enabled: false,
        revocationPending: true,
      });
      expect(localStorage.getItem(barrierKey)).toBeTruthy();

      vi.clearAllTimers();
      vi.resetModules();
      const restarted = await import('../syncStatusStore');
      restarted.ensureAutoSyncSchedulerStarted();
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
      expect(mockRunSync).not.toHaveBeenCalled();

      expect(restarted.completePendingAutoSyncRevocation()).toBe(true);
      expect(localStorage.getItem(barrierKey)).toBeNull();
      expect(JSON.parse(localStorage.getItem(bindingKey)!).state.enabled).toBe(false);
    });

    it('explicit user re-authorization after recovery cleanly clears the barrier and resumes normal auto-sync', async () => {
      useAutoSyncStore.setState({ enabled: true, enabledForDevice: 'before-restore' });
      const restoreStorage = blockBindingWrites();
      try {
        pauseAutoSyncAfterRestore();
      } finally {
        restoreStorage();
      }
      expect(localStorage.getItem(barrierKey)).toBeTruthy();

      // Simulate restart into the recovered device with stale binding + restore barrier.
      vi.clearAllTimers();
      vi.resetModules();
      vi.mocked(getDeviceId).mockResolvedValue('restored-device');
      const recovered = await import('../syncStatusStore');
      expect(recovered.useAutoSyncStore.getState()).toMatchObject({
        enabled: false,
        revocationPending: true,
      });
      recovered.ensureAutoSyncSchedulerStarted();
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
      expect(mockRunSync).not.toHaveBeenCalled();

      // User explicitly re-authorizes auto-sync on the recovered device.
      recovered.useAutoSyncStore.getState().setEnabled(true);
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
      expect(localStorage.getItem(barrierKey)).toBeNull();
      expect(recovered.useAutoSyncStore.getState()).toMatchObject({
        enabled: true,
        enabledForDevice: 'restored-device',
        revocationPending: false,
        revocationBarrier: null,
        lastOutcome: 'success',
      });
      expect(mockRunSync).toHaveBeenCalledOnce();
    });

    it('fails closed when the durable revocation barrier payload is corrupted', async () => {
      useAutoSyncStore.setState({ enabled: true, enabledForDevice: 'current-device' });
      localStorage.setItem(barrierKey, '{corrupted');

      vi.clearAllTimers();
      vi.resetModules();
      const restarted = await import('../syncStatusStore');
      expect(restarted.useAutoSyncStore.getState()).toMatchObject({
        enabled: false,
        revocationPending: true,
      });
      restarted.ensureAutoSyncSchedulerStarted();
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
      expect(mockRunSync).not.toHaveBeenCalled();
    });

    it('blocks an already-open window immediately when a peer writes a strategy review marker', async () => {
      useAutoSyncStore.setState({ enabled: true, enabledForDevice: 'current-device' });
      vi.resetModules();
      const peer = await import('../syncStatusStore');
      peer.ensureAutoSyncSchedulerStarted();

      localStorage.setItem(SYNC_STRATEGY_REVIEW_KEY, 'manual');
      window.dispatchEvent(new StorageEvent('storage', {
        key: SYNC_STRATEGY_REVIEW_KEY,
        newValue: 'manual',
      }));

      expect(peer.useGlobalSyncStore.getState()).toMatchObject({
        strategySave: 'failed',
        failedStrategy: 'manual',
      });
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
      expect(mockRunSync).not.toHaveBeenCalled();
    });

    it('D9: aborts in-flight setEnabled(true) without deleting a peer barrier from beginPendingAutoSyncRevocation', async () => {
      vi.resetModules();
      const windowA = await import('../syncStatusStore');
      let finishDeviceId!: (device: string) => void;
      vi.mocked(getDeviceId).mockReturnValueOnce(new Promise(resolve => { finishDeviceId = resolve; }));

      windowA.useAutoSyncStore.getState().setEnabled(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(getDeviceId).toHaveBeenCalledOnce();
      expect(localStorage.getItem(barrierKey)).toBeNull();

      // Window B publishes a durable barrier while Window A's getDeviceId() is in flight,
      // intentionally leaving AUTO_SYNC_STORAGE_KEY untouched and without firing a storage event.
      beginPendingAutoSyncRevocation('revoke', 'current-device');
      const peerBarrierRaw = localStorage.getItem(barrierKey);
      expect(peerBarrierRaw).toBeTruthy();

      finishDeviceId('current-device');
      await vi.advanceTimersByTimeAsync(0);

      expect(localStorage.getItem(barrierKey)).toBe(peerBarrierRaw);
      expect(windowA.useAutoSyncStore.getState()).toMatchObject({
        enabled: false,
        enabledForDevice: undefined,
        revocationPending: true,
      });
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS + AUTO_SYNC_INTERVAL_MS);
      expect(mockLoadConfig).not.toHaveBeenCalled();
      expect(mockRunSync).not.toHaveBeenCalled();
    });

    it('D9: aborts in-flight setEnabled(true) when a peer pauseAutoSyncAfterRestore fails to overwrite dstu-auto-sync', async () => {
      vi.resetModules();
      const windowA = await import('../syncStatusStore');
      let finishDeviceId!: (device: string) => void;
      vi.mocked(getDeviceId).mockReturnValueOnce(new Promise(resolve => { finishDeviceId = resolve; }));

      windowA.useAutoSyncStore.getState().setEnabled(true);
      await vi.advanceTimersByTimeAsync(0);

      const restoreStorage = blockBindingWrites();
      try {
        pauseAutoSyncAfterRestore();
      } finally {
        restoreStorage();
      }
      const restoreBarrierRaw = localStorage.getItem(barrierKey);
      expect(restoreBarrierRaw).toBeTruthy();

      finishDeviceId('current-device');
      await vi.advanceTimersByTimeAsync(0);

      expect(localStorage.getItem(barrierKey)).toBe(restoreBarrierRaw);
      expect(windowA.useAutoSyncStore.getState()).toMatchObject({
        enabled: false,
        enabledForDevice: undefined,
        revocationPending: true,
      });
      expect(windowA.getAutoSyncRevocationBarrier()).toMatchObject({
        reason: 'restore',
        deviceId: '*',
      });
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS + AUTO_SYNC_INTERVAL_MS);
      expect(mockLoadConfig).not.toHaveBeenCalled();
      expect(mockRunSync).not.toHaveBeenCalled();
    });

    it('D9: aborts in-flight re-authorization when a peer publishes a newer barrier in the same millisecond', async () => {
      beginPendingAutoSyncRevocation('revoke', 'current-device');
      vi.resetModules();
      const windowA = await import('../syncStatusStore');
      let finishDeviceId!: (device: string) => void;
      vi.mocked(getDeviceId).mockReturnValueOnce(new Promise(resolve => { finishDeviceId = resolve; }));

      windowA.useAutoSyncStore.getState().setEnabled(true);
      await vi.advanceTimersByTimeAsync(0);

      // Under fake timers, Date.now() is unchanged; unique barrier id still distinguishes the peer write.
      beginPendingAutoSyncRevocation('revoke', 'current-device');
      const newerBarrierRaw = localStorage.getItem(barrierKey);
      expect(newerBarrierRaw).toBeTruthy();

      finishDeviceId('current-device');
      await vi.advanceTimersByTimeAsync(0);

      expect(localStorage.getItem(barrierKey)).toBe(newerBarrierRaw);
      expect(windowA.useAutoSyncStore.getState()).toMatchObject({
        enabled: false,
        enabledForDevice: undefined,
        revocationPending: true,
      });
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
      expect(mockRunSync).not.toHaveBeenCalled();
    });

    it('fails closed when revocation barrier reads become unavailable during in-flight setEnabled(true)', async () => {
      vi.resetModules();
      const windowA = await import('../syncStatusStore');
      let finishDeviceId!: (device: string) => void;
      vi.mocked(getDeviceId).mockReturnValueOnce(new Promise(resolve => { finishDeviceId = resolve; }));

      windowA.useAutoSyncStore.getState().setEnabled(true);
      await vi.advanceTimersByTimeAsync(0);

      const originalGetItem = localStorage.getItem.bind(localStorage);
      const readSpy = vi.spyOn(localStorage, 'getItem').mockImplementation((k: string) => {
        if (k === barrierKey) throw new Error('barrier read unavailable');
        return originalGetItem(k);
      });
      try {
        finishDeviceId('current-device');
        await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
      } finally {
        readSpy.mockRestore();
      }

      expect(windowA.useAutoSyncStore.getState().enabled).toBe(false);
      expect(mockRunSync).not.toHaveBeenCalled();
    });

    it('scopes barrier to wildcard on stale deviceId mismatch and never hydrates enabled:true with revocationPending:true', async () => {
      // Window A holds stale enabledForDevice 'old-device' while Window B updated localStorage to 'new-device'.
      useAutoSyncStore.setState({ enabled: true, enabledForDevice: 'old-device' });
      localStorage.setItem(bindingKey, JSON.stringify({
        version: 2,
        state: {
          enabled: true,
          enabledForDevice: 'new-device',
          intervalPreset: '15m',
          lastOutcome: null,
          lastRunAtMs: null,
        },
      }));

      const restoreStorage = blockBindingWrites();
      try {
        useAutoSyncStore.getState().setEnabled(false);
      } finally {
        restoreStorage();
      }

      expect(getAutoSyncRevocationBarrier()).toMatchObject({
        reason: 'revoke',
        deviceId: '*',
      });
      expect(useAutoSyncStore.getState()).toMatchObject({
        enabled: false,
        enabledForDevice: undefined,
        revocationPending: true,
      });

      // Cold restart / Window B with 'new-device' must remain blocked.
      vi.clearAllTimers();
      vi.resetModules();
      vi.mocked(getDeviceId).mockResolvedValue('new-device');
      const windowB = await import('../syncStatusStore');
      expect(windowB.useAutoSyncStore.getState()).toMatchObject({
        enabled: false,
        enabledForDevice: undefined,
        revocationPending: true,
      });
      windowB.ensureAutoSyncSchedulerStarted();
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS + AUTO_SYNC_INTERVAL_MS);
      await expect(windowB.performAutoSyncOnce()).resolves.toBe('skipped_unconfigured');
      expect(mockRunSync).not.toHaveBeenCalled();

      // Even a legacy device-specific barrier for 'old-device' must still block 'new-device' on merge/reconcile.
      localStorage.setItem(
        barrierKey,
        JSON.stringify({ reason: 'revoke', deviceId: 'old-device', createdAtMs: Date.now() }),
      );
      vi.clearAllTimers();
      vi.resetModules();
      const restartedLegacy = await import('../syncStatusStore');
      expect(restartedLegacy.useAutoSyncStore.getState()).toMatchObject({
        enabled: false,
        enabledForDevice: undefined,
        revocationPending: true,
      });
      restartedLegacy.ensureAutoSyncSchedulerStarted();
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
      expect(mockRunSync).not.toHaveBeenCalled();
    });

    it('does not downgrade an active restore barrier to revoke when setEnabled(false) runs before retry', async () => {
      useAutoSyncStore.setState({
        enabled: true,
        enabledForDevice: 'before-restore',
        lastOutcome: 'success',
        lastRunAtMs: 12345,
      });

      const restoreStorage = blockBindingWrites();
      try {
        pauseAutoSyncAfterRestore();
        expect(getAutoSyncRevocationBarrier()).toMatchObject({
          reason: 'restore',
          deviceId: '*',
        });

        // Calling setEnabled(false) while restore barrier is active must preserve reason='restore' and scope='*'.
        useAutoSyncStore.getState().setEnabled(false);
        expect(getAutoSyncRevocationBarrier()).toMatchObject({
          reason: 'restore',
          deviceId: '*',
        });
      } finally {
        restoreStorage();
      }

      // Cold restart sees stale binding (with old lastOutcome/lastRunAtMs) + preserved restore barrier.
      vi.clearAllTimers();
      vi.resetModules();
      const restarted = await import('../syncStatusStore');
      expect(restarted.getAutoSyncRevocationBarrier()).toMatchObject({
        reason: 'restore',
        deviceId: '*',
      });

      expect(restarted.useAutoSyncStore.getState().retryPendingRevocation()).toBe(true);
      expect(localStorage.getItem(barrierKey)).toBeNull();
      expect(restarted.useAutoSyncStore.getState()).toMatchObject({
        enabled: false,
        enabledForDevice: undefined,
        revocationPending: false,
        revocationBarrier: null,
        lastOutcome: null,
        lastRunAtMs: null,
        consecutiveFailures: 0,
      });
      expect(JSON.parse(localStorage.getItem(bindingKey)!).state).toMatchObject({
        enabled: false,
        lastOutcome: null,
        lastRunAtMs: null,
      });
    });

    it('does not spuriously confirm revocation or delete the barrier when storage is unreadable and persist is skipped', async () => {
      const ownDescriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');
      const protoDescriptor = Object.getOwnPropertyDescriptor(Window.prototype, 'localStorage');
      Object.defineProperty(window, 'localStorage', {
        configurable: true,
        get() {
          throw new Error('storage unreadable');
        },
      });
      try {
        vi.resetModules();
        const isolated = await import('../syncStatusStore');
        isolated.pauseAutoSyncAfterRestore();

        expect(isolated.useAutoSyncStore.getState()).toMatchObject({
          enabled: false,
          enabledForDevice: undefined,
          revocationPending: true,
        });
        expect(isolated.getAutoSyncRevocationBarrier()).toMatchObject({
          reason: 'restore',
          deviceId: '*',
        });

        // Retrying while storage remains unreadable must still return false and retain the barrier.
        expect(isolated.useAutoSyncStore.getState().retryPendingRevocation()).toBe(false);
        expect(isolated.useAutoSyncStore.getState().revocationPending).toBe(true);
        expect(isolated.getAutoSyncRevocationBarrier()).toMatchObject({
          reason: 'restore',
          deviceId: '*',
        });
      } finally {
        if (ownDescriptor) {
          Object.defineProperty(window, 'localStorage', ownDescriptor);
        } else if (protoDescriptor) {
          delete (window as unknown as Record<string, unknown>).localStorage;
        }
      }
    });

    it('retains in-memory unsaved barrier when removeItem throws during setEnabled(true)', async () => {
      useAutoSyncStore.setState({ enabled: true, enabledForDevice: 'current-device' });

      const originalSetItem = localStorage.setItem.bind(localStorage);
      const originalRemoveItem = localStorage.removeItem.bind(localStorage);
      const setSpy = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
        throw new Error('quota exhausted');
      });
      const removeSpy = vi.spyOn(localStorage, 'removeItem').mockImplementation(() => {
        throw new Error('remove blocked');
      });

      // Both binding and barrier writes fail -> barrier lives only in unsavedRevocationBarrier.
      useAutoSyncStore.getState().setEnabled(false);
      expect(localStorage.getItem(barrierKey)).toBeNull();
      expect(getAutoSyncRevocationBarrier()).toMatchObject({
        reason: 'revoke',
        deviceId: 'current-device',
      });
      expect(useAutoSyncStore.getState().revocationPending).toBe(true);

      // Allow setItem again, but keep removeItem(barrierKey) throwing.
      setSpy.mockImplementation(originalSetItem);
      removeSpy.mockImplementation((k: string) => {
        if (k === barrierKey) throw new Error('barrier remove failed');
        originalRemoveItem(k);
      });
      try {
        useAutoSyncStore.getState().setEnabled(true);
        await vi.advanceTimersByTimeAsync(0);

        expect(useAutoSyncStore.getState()).toMatchObject({
          enabled: false,
          enabledForDevice: undefined,
          revocationPending: true,
        });
        expect(getAutoSyncRevocationBarrier()).toMatchObject({
          reason: 'revoke',
          deviceId: 'current-device',
        });
        await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
        expect(mockRunSync).not.toHaveBeenCalled();
      } finally {
        setSpy.mockRestore();
        removeSpy.mockRestore();
      }
    });

    it('keeps revocationPending and returns false when removing barrier throws after binding persistence succeeds', async () => {
      useAutoSyncStore.setState({ enabled: true, enabledForDevice: 'current-device' });

      const restoreStorage = blockBindingWrites();
      try {
        useAutoSyncStore.getState().setEnabled(false);
      } finally {
        restoreStorage();
      }
      expect(localStorage.getItem(barrierKey)).toBeTruthy();

      const originalRemoveItem = localStorage.removeItem.bind(localStorage);
      const removeSpy = vi.spyOn(localStorage, 'removeItem').mockImplementation((k: string) => {
        if (k === barrierKey) throw new Error('barrier remove failed');
        originalRemoveItem(k);
      });
      try {
        expect(useAutoSyncStore.getState().retryPendingRevocation()).toBe(false);
        expect(JSON.parse(localStorage.getItem(bindingKey)!).state.enabled).toBe(false);
        expect(localStorage.getItem(barrierKey)).toBeTruthy();
        expect(useAutoSyncStore.getState()).toMatchObject({
          enabled: false,
          revocationPending: true,
        });
        expect(useAutoSyncStore.getState().revocationBarrier).not.toBeNull();
      } finally {
        removeSpy.mockRestore();
      }

      // Once removeItem recovers, retry succeeds and clears the barrier cleanly.
      expect(useAutoSyncStore.getState().retryPendingRevocation()).toBe(true);
      expect(localStorage.getItem(barrierKey)).toBeNull();
      expect(useAutoSyncStore.getState()).toMatchObject({
        enabled: false,
        revocationPending: false,
        revocationBarrier: null,
      });
    });
  });
});

describe('classifyAutoSyncSkip', () => {
  it('maps the cross-process data-governance lock text to skipped_busy', () => {
    expect(classifyAutoSyncSkip('另一个客户端进程正在执行数据治理操作: 锁文件已存在')).toBe('skipped_busy');
    expect(classifyAutoSyncSkip('另一个数据治理任务（同步/备份/恢复）正在进行中，请稍后再试。')).toBe('skipped_busy');
    expect(classifyAutoSyncSkip('已有数据治理操作正在运行')).toBe('skipped_busy');
    expect(classifyAutoSyncSkip('WebDAV 401 Unauthorized')).toBeNull();
  });
});

describe('useAutoSyncStore', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.removeItem(SYNC_MERGE_STRATEGY_STORAGE_KEY);
    vi.mocked(getDeviceId).mockReset().mockResolvedValue('current-device');
    useAutoSyncStore.setState({
      enabled: false,
      enabledForDevice: undefined,
      intervalPreset: '15m',
      lastOutcome: null,
      lastRunAtMs: null,
      consecutiveFailures: 0,
      revocationBarrier: null,
      revocationPending: false,
    });
  });

  it('is disabled by default', () => {
    expect(useAutoSyncStore.getState().enabled).toBe(false);
  });

  it('persists enabled with its device, intervalPreset and last-run status (not consecutiveFailures)', async () => {
    useAutoSyncStore.getState().setEnabled(true);
    try {
      await vi.dynamicImportSettled();
      const raw = localStorage.getItem(AUTO_SYNC_STORAGE_KEY);
      expect(raw).toBeTruthy();
      const parsed = JSON.parse(raw ?? '{}') as { state?: unknown };
      expect(parsed.state).toEqual({
        enabled: true,
        enabledForDevice: 'current-device',
        intervalPreset: '15m',
        lastOutcome: null,
        lastRunAtMs: null,
      });
    } finally {
      useAutoSyncStore.getState().setEnabled(false);
    }
  });

  it('discards malformed persisted JSON and completes hydration with defaults', async () => {
    localStorage.setItem(AUTO_SYNC_STORAGE_KEY, '{"state":');

    await useAutoSyncStore.persist.rehydrate();

    expect(useAutoSyncStore.persist.hasHydrated()).toBe(true);
    expect(useAutoSyncStore.getState()).toMatchObject({
      enabled: false,
      intervalPreset: '15m',
      lastOutcome: null,
      lastRunAtMs: null,
      consecutiveFailures: 0,
    });
    expect(localStorage.getItem(AUTO_SYNC_STORAGE_KEY)).toBeNull();
  });

  it('sanitizes invalid fields from a current-version persisted envelope', async () => {
    localStorage.setItem(AUTO_SYNC_STORAGE_KEY, JSON.stringify({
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
