import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SYNC_PROGRESS_EVENT, type MergeStrategy } from '@/types/dataGovernance';
import { CLOUD_STORAGE_CONFIG_V2_STORAGE_KEY } from '@/utils/cloudStorageApi';

const bridge = vi.hoisted(() => ({ listen: vi.fn(), invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: bridge.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: bridge.listen }));
vi.mock('@/shared/studyTimeSession', () => ({ checkpointStudyTime: vi.fn() }));

type Page = typeof import('../syncStatusStore');
const account = {
  provider: 'webdav',
  root: 'course',
  webdav: { endpoint: 'https://dav.example.test', username: 'fixture' },
};
const transfers = () => bridge.invoke.mock.calls
  .filter(([command]) => command === 'data_governance_run_sync_with_progress')
  .map(([, args]) => (args as { strategy?: MergeStrategy }).strategy);
const save = vi.fn<(value: MergeStrategy) => Promise<boolean>>();

let stored: MergeStrategy | null;
let strategyRev = 1;
let failPrefixRead = false;

async function openPage() {
  // Independent scheduler and in-memory store, same device, host and browser storage.
  vi.resetModules();
  await import('@/utils/cloudStorageApi');
  await import('@/api/dataGovernance');
  return import('../syncStatusStore');
}

async function startTimer(page: Page) {
  page.useAutoSyncStore.getState().setEnabled(true);
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(0);
  expect(page.useAutoSyncStore.getState().enabledForDevice).toBe('device');
  await vi.advanceTimersByTimeAsync(page.AUTO_SYNC_STARTUP_DELAY_MS);
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(0);
}

function delaySave() {
  let finish!: (saved: boolean) => void;
  save.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  return finish;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  localStorage.clear();
  localStorage.setItem(CLOUD_STORAGE_CONFIG_V2_STORAGE_KEY, JSON.stringify(account));
  stored = 'manual';
  strategyRev = 1;
  failPrefixRead = false;
  save.mockResolvedValue(true);
  bridge.listen.mockResolvedValue(() => {});
  bridge.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    switch (command) {
      case 'get_settings_by_prefix': {
        if (args?.prefix !== 'sync.merge_strategy') return [];
        if (failPrefixRead) throw new Error('settings read unavailable');
        return stored ? [['sync.merge_strategy', stored, `2026-12-25T00:00:0${strategyRev}Z`]] : [];
      }
      case 'get_setting': return args?.key === 'sync.merge_strategy' ? stored : null;
      case 'save_setting': {
        if (args?.key !== 'sync.merge_strategy') return false;
        const saved = await save(args.value as MergeStrategy);
        if (saved) {
          stored = args.value as MergeStrategy;
          strategyRev += 1;
        }
        return saved;
      }
      case 'cloud_sync_get_device_id': return 'device';
      case 'cloud_config_ssot_get': return { configured: true, config: account };
      case 'secure_get_cloud_credentials': return { webdavPasswordConfigured: true };
      case 'data_governance_detect_prune_gap': return { has_gap: false };
      case 'data_governance_run_sync_with_progress': return { success: true, conflicts_detected: 0, skipped_changes: 0 };
      case 'data_governance_count_record_conflicts': return { total_groups: 0, per_database: {} };
      case 'data_governance_list_quarantine': return [];
      default: return null;
    }
  });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  localStorage.clear();
});

describe('automatic sync strategy at the IPC boundary', () => {
  it.each([false, true])('waits for a pending save on the same page and blocks if failed (saved=%s)', async saved => {
    const page = await openPage();
    await page.useGlobalSyncStore.getState().hydrateSyncStrategy();
    const finish = delaySave();
    const saving = page.useGlobalSyncStore.getState().setSyncStrategy('use_cloud');
    await startTimer(page);
    expect(save).toHaveBeenCalledExactlyOnceWith('use_cloud');
    expect(transfers()).toEqual([]);
    finish(saved);
    expect(await saving).toBe(saved);
    await vi.advanceTimersByTimeAsync(0);
    // When save succeeds, sync dispatches with the new choice. When save fails,
    // the review barrier pauses auto-sync until explicit confirmation or re-selection.
    expect(transfers()).toEqual(saved ? ['use_cloud'] : []);
    expect(page.useGlobalSyncStore.getState().isSyncing).toBe(false);
    expect(page.useGlobalSyncStore.getState().strategySave).toBe(saved ? null : 'failed');
  });

  it('D9: blocks a newly opened peer window when another page fails to save a merge strategy', async () => {
    stored = null;
    const page = await openPage();
    expect(await page.useGlobalSyncStore.getState().hydrateSyncStrategy()).toBe('keep_latest');
    const finish = delaySave();
    const saving = page.useGlobalSyncStore.getState().setSyncStrategy('use_cloud');
    await vi.dynamicImportSettled();
    expect(save).toHaveBeenCalledExactlyOnceWith('use_cloud');

    let ready!: () => void;
    const registration = new Promise<void>(resolve => { ready = resolve; });
    bridge.listen.mockImplementation(async (name: string) => {
      if (name === SYNC_PROGRESS_EVENT) await registration;
      return () => {};
    });
    const peer = await openPage();
    await startTimer(peer);
    expect(bridge.listen).toHaveBeenCalledWith(SYNC_PROGRESS_EVENT, expect.any(Function));
    expect(transfers()).toEqual([]);

    finish(false);
    expect(await saving).toBe(false);
    expect(page.useGlobalSyncStore.getState()).toMatchObject({
      syncStrategy: 'keep_latest',
      strategySave: 'failed',
      failedStrategy: 'use_cloud',
    });
    expect(localStorage.getItem(page.SYNC_STRATEGY_REVIEW_KEY)).toBe('use_cloud');

    ready();
    await vi.advanceTimersByTimeAsync(0);
    expect(transfers()).toEqual([]);
    expect(peer.useGlobalSyncStore.getState()).toMatchObject({
      strategySave: 'failed',
      failedStrategy: 'use_cloud',
    });
  });

  it('D10: keeps auto-sync paused across cold restart until strategy review is resolved', async () => {
    const page = await openPage();
    expect(await page.useGlobalSyncStore.getState().hydrateSyncStrategy()).toBe('manual');
    page.useAutoSyncStore.getState().setEnabled(true);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);

    save.mockResolvedValueOnce(false);
    expect(await page.useGlobalSyncStore.getState().setSyncStrategy('use_cloud')).toBe(false);
    expect(localStorage.getItem(page.SYNC_STRATEGY_REVIEW_KEY)).toBe('use_cloud');

    // Cold restart before retrying/confirming: 0 dispatches despite enabled auto-sync.
    vi.clearAllTimers();
    const restarted = await openPage();
    expect(restarted.useGlobalSyncStore.getState()).toMatchObject({
      strategySave: 'failed',
      failedStrategy: 'use_cloud',
    });
    restarted.ensureAutoSyncSchedulerStarted();
    await vi.advanceTimersByTimeAsync(restarted.AUTO_SYNC_STARTUP_DELAY_MS + restarted.AUTO_SYNC_INTERVAL_MS);
    expect(transfers()).toEqual([]);

    // Explicit retry succeeds -> marker clears -> normal auto-sync resumes with confirmed strategy.
    await restarted.useGlobalSyncStore.getState().hydrateSyncStrategy(true);
    expect(await restarted.useGlobalSyncStore.getState().setSyncStrategy('use_cloud')).toBe(true);
    expect(localStorage.getItem(restarted.SYNC_STRATEGY_REVIEW_KEY)).toBeNull();
    await vi.advanceTimersByTimeAsync(restarted.AUTO_SYNC_INTERVAL_MS);
    expect(transfers()).toEqual(['use_cloud']);
  });

  it('persists the strategy review barrier if host verification fails after a confirmation click', async () => {
    const page = await openPage();
    expect(await page.useGlobalSyncStore.getState().hydrateSyncStrategy()).toBe('manual');
    save.mockResolvedValueOnce(false);
    expect(await page.useGlobalSyncStore.getState().setSyncStrategy('use_cloud')).toBe(false);
    expect(await page.useGlobalSyncStore.getState().setSyncStrategy('manual', 'confirm', 'use_cloud')).toBe(true);
    expect(localStorage.getItem(page.SYNC_STRATEGY_REVIEW_KEY)).toBeNull();

    // Host read fails during the subsequent verification before sync submission.
    failPrefixRead = true;
    await page.useGlobalSyncStore.getState().hydrateSyncStrategy(true);
    expect(page.useGlobalSyncStore.getState()).toMatchObject({
      strategySave: 'failed',
      failedStrategy: 'use_cloud',
      strategyReviewCheck: 'unavailable',
    });
    expect(localStorage.getItem(page.SYNC_STRATEGY_REVIEW_KEY)).toBe('use_cloud');

    // Newly opened Window B also blocks until verification recovers.
    failPrefixRead = false;
    const windowB = await openPage();
    await startTimer(windowB);
    expect(transfers()).toEqual([]);
  });

  it('uses the policy confirmed on another page after this timer hydrated', async () => {
    stored = 'use_cloud';
    const peer = await openPage();
    expect(await peer.useGlobalSyncStore.getState().hydrateSyncStrategy()).toBe('use_cloud');
    const editorPage = await openPage();
    await editorPage.useGlobalSyncStore.getState().hydrateSyncStrategy();
    expect(await editorPage.useGlobalSyncStore.getState().setSyncStrategy('manual')).toBe(true);
    expect(stored).toBe('manual');
    await startTimer(peer);
    expect(transfers()).toEqual(['manual']);
  });

  it('publishes a successful choice after a peer refreshed the previous host value', async () => {
    const page = await openPage();
    expect(await page.useGlobalSyncStore.getState().hydrateSyncStrategy()).toBe('manual');
    const finish = delaySave();
    const saving = page.useGlobalSyncStore.getState().setSyncStrategy('keep_local');
    await vi.dynamicImportSettled();
    const peer = await openPage();
    await startTimer(peer);
    expect(transfers()).toEqual(['manual']);
    expect(localStorage.getItem(page.SYNC_MERGE_STRATEGY_STORAGE_KEY)).toBe('manual');
    finish(true);
    expect(await saving).toBe(true);
    expect(localStorage.getItem(page.SYNC_MERGE_STRATEGY_STORAGE_KEY)).toBe('keep_local');
    await vi.advanceTimersByTimeAsync(peer.AUTO_SYNC_INTERVAL_MS);
    expect(transfers()).toEqual(['manual', 'keep_local']);
  });

  it('honors a peer disabling automatic sync while the timer waits for a failed save', async () => {
    const page = await openPage();
    await page.useGlobalSyncStore.getState().hydrateSyncStrategy();
    const finish = delaySave();
    const saving = page.useGlobalSyncStore.getState().setSyncStrategy('use_cloud');
    await startTimer(page);
    expect(transfers()).toEqual([]);
    const peer = await openPage();
    expect(peer.useAutoSyncStore.getState().enabled).toBe(true);
    peer.useAutoSyncStore.getState().setEnabled(false);
    finish(false);
    expect(await saving).toBe(false);
    await vi.advanceTimersByTimeAsync(page.AUTO_SYNC_INTERVAL_MS);
    expect(page.useGlobalSyncStore.getState()).toMatchObject({ syncStrategy: 'manual', isSyncing: false });
    expect(page.useAutoSyncStore.getState().enabled).toBe(false);
    expect(transfers()).toEqual([]);
  });
});
