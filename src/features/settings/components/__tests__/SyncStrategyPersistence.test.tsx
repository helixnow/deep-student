import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetSyncStrategyHydrationForTests,
  AUTO_SYNC_REVOCATION_BARRIER_KEY,
  AUTO_SYNC_STORAGE_KEY,
  SYNC_MERGE_STRATEGY_SETTING_KEY as settingKey,
  SYNC_MERGE_STRATEGY_STORAGE_KEY as mirrorKey,
  SYNC_STRATEGY_REVIEW_KEY as reviewKey,
  beginPendingAutoSyncRevocation,
  pauseAutoSyncAfterRestore,
  useAutoSyncStore,
  useGlobalSyncStore,
} from '@/stores/syncStatusStore';
import type { MergeStrategy } from '@/types/dataGovernance';
import { SyncTab, type SyncTabProps } from '../data-governance/SyncTab';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/utils/cloudStorageApi', async original => ({
  ...await original<typeof import('@/utils/cloudStorageApi')>(),
  loadStoredCloudStorageConfigSafe: () => null,
}));
vi.mock('@/api/dataGovernance', () => ({ DataGovernanceApi: { listQuarantine: async () => [] } }));
vi.mock('../CloudStorageSection', () => ({ CloudStorageSection: () => null }));
vi.mock('../DevicePairingSection', () => ({ DevicePairingSection: () => null }));
vi.mock('../data-governance/RecordConflictsPanel', () => ({ RecordConflictsPanel: () => null }));
vi.mock('../data-governance/SyncQuarantinePanel', () => ({ SyncQuarantinePanel: () => null }));
vi.mock('../data-governance/SyncIndicator', () => ({ SyncIndicator: () => null }));
vi.mock('../data-governance/UnsyncedItemsPanel', () => ({ UnsyncedItemsPanel: () => null }));

function StrategyPanel({ onRunSync = vi.fn() }: Pick<Partial<SyncTabProps>, 'onRunSync'>) {
  const strategy = useGlobalSyncStore(s => s.syncStrategy);
  const change = useGlobalSyncStore(s => s.setSyncStrategy);
  return <SyncTab
    syncStatus={null} conflicts={null} loading={false} syncRunning={false} syncProgress={null}
    cloudSyncConfigured cloudSyncSummary={{ provider: 'webdav', root: 'fixture' }}
    syncStrategy={strategy} onSyncStrategyChange={change} showCloudSettingsEditor={false}
    onRefresh={vi.fn()} onDetectConflicts={vi.fn()} onRunSync={onRunSync}
    onToggleCloudSettingsEditor={vi.fn()} onSetCloudSettingsEditorOpen={vi.fn()} onCloudConfigChanged={vi.fn()}
  />;
}

const selector = () => screen.getByRole('button', { name: '合并策略' });

async function choose(name: string) {
  fireEvent.click(selector());
  fireEvent.click(await screen.findByRole('menuitem', { name }));
  await act(async () => vi.dynamicImportSettled());
}

async function coldStart() {
  vi.resetModules();
  const { useGlobalSyncStore: fresh } = await import('@/stores/syncStatusStore');
  const initial = fresh.getState().syncStrategy;
  const initialReview = fresh.getState().failedStrategy;
  await fresh.getState().hydrateSyncStrategy();
  return { initial, hydrated: fresh.getState().syncStrategy, failedStrategy: initialReview };
}

describe('merge strategy persistence and consent notices', () => {
  let stored: MergeStrategy | null;
  let rev = 1;
  const save = vi.fn<(value: MergeStrategy) => Promise<boolean>>();

  beforeEach(() => {
    localStorage.clear();
    __resetSyncStrategyHydrationForTests();
    useGlobalSyncStore.setState({
      syncStrategy: 'keep_latest',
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
    stored = 'use_cloud';
    rev = 1;
    save.mockReset().mockResolvedValue(true);
    invoke.mockReset().mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'get_settings_by_prefix' && args?.prefix === settingKey) {
        return stored ? [[settingKey, stored, `2026-12-25T00:00:0${rev}Z`]] : [];
      }
      if (args?.key !== settingKey) return null;
      if (command === 'get_setting') return stored;
      if (command !== 'save_setting') throw new Error('unexpected strategy command');
      const ok = await save(args.value as MergeStrategy);
      if (ok) {
        stored = args.value as MergeStrategy;
        rev += 1;
      }
      return ok;
    });
  });

  afterEach(() => {
    pauseAutoSyncAfterRestore();
    localStorage.clear();
  });

  it.each(['reject', 'false'])('restores the saved choice after %s, persists review barrier across cold start, and allows retry', async failure => {
    await useGlobalSyncStore.getState().hydrateSyncStrategy();
    if (failure === 'reject') save.mockRejectedValueOnce(new Error('database unavailable'));
    else save.mockResolvedValueOnce(false);

    const panel = render(<StrategyPanel />);
    expect(selector()).toHaveTextContent('采用云端');
    await choose('手动处理');
    expect(save).toHaveBeenCalledExactlyOnceWith('manual');
    expect(selector()).toHaveTextContent('采用云端');
    expect(screen.getByRole('alert')).toHaveTextContent('手动处理');
    expect(localStorage.getItem(mirrorKey)).toBe('use_cloud');
    expect(localStorage.getItem(reviewKey)).toBe('manual');
    panel.unmount();

    expect(await coldStart()).toEqual({
      initial: 'use_cloud',
      hydrated: 'use_cloud',
      failedStrategy: 'manual',
    });

    render(<StrategyPanel />);
    expect(screen.getByRole('alert')).toHaveTextContent('手动处理');
    await choose('手动处理');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(selector()).toHaveTextContent('手动处理');
    expect(stored).toBe('manual');
    expect(localStorage.getItem(reviewKey)).toBeNull();
    expect(await coldStart()).toEqual({
      initial: 'manual',
      hydrated: 'manual',
      failedStrategy: null,
    });
  });

  it('keeps the latest confirmed choice if a rapid unhydrated second change fails', async () => {
    await useGlobalSyncStore.getState().hydrateSyncStrategy();
    let finish!: (ok: boolean) => void;
    save.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce(false);
    render(<StrategyPanel />);
    await choose('手动处理');
    await choose('保留本地');
    expect(selector()).toHaveTextContent('保留本地');
    expect(save).toHaveBeenCalledExactlyOnceWith('manual');
    await act(async () => finish(true));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('保留本地'));
    expect(selector()).toHaveTextContent('手动处理');
    expect(stored).toBe('manual');
    expect(await coldStart()).toMatchObject({
      hydrated: 'manual',
      failedStrategy: 'keep_local',
    });
  });

  it('keeps the latest confirmed mirror and host strategy if a subsequent save fails', async () => {
    await useGlobalSyncStore.getState().hydrateSyncStrategy();
    save.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    render(<StrategyPanel />);
    await choose('手动处理');
    expect(selector()).toHaveTextContent('手动处理');
    expect(localStorage.getItem(mirrorKey)).toBe('manual');
    await choose('保留本地');
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('保留本地'));
    expect(selector()).toHaveTextContent('手动处理');
    expect(await coldStart()).toEqual({
      initial: 'manual',
      hydrated: 'manual',
      failedStrategy: 'keep_local',
    });
  });

  it('does not return a failed provisional selection to a concurrent sync preflight', async () => {
    const state = useGlobalSyncStore.getState();
    await state.hydrateSyncStrategy();
    let finish!: (ok: boolean) => void;
    save.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const change = useGlobalSyncStore.getState().setSyncStrategy('manual');
    const preflight = useGlobalSyncStore.getState().hydrateSyncStrategy();
    finish(false);
    expect(await change).toBe(false);
    expect(await preflight).toBe('use_cloud');
  });

  it('keeps manual sync disabled while saving and after a failed save until explicit confirmation', async () => {
    stored = 'manual';
    await useGlobalSyncStore.getState().hydrateSyncStrategy();
    let finish!: (ok: boolean) => void;
    save.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const run = vi.fn();
    render(<StrategyPanel onRunSync={run} />);
    await choose('采用云端');
    expect(screen.getByText('保存中')).toBeVisible();
    const sync = screen.getByRole('button', { name: '立即同步' });
    expect(sync).toBeDisabled();
    fireEvent.click(sync);
    expect(run).not.toHaveBeenCalled();

    await act(async () => finish(false));
    expect(selector()).toHaveTextContent('手动处理');
    // Sync stays paused until user confirms current strategy or saves a new one.
    expect(sync).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /确认使用/ }));
    await waitFor(() => expect(sync).toBeEnabled());
    fireEvent.click(sync);
    expect(run).toHaveBeenCalledExactlyOnceWith('bidirectional', 'manual');
  });

  it('surfaces a pending auto-sync revocation warning in SyncTab and clears it on retry', async () => {
    useAutoSyncStore.setState({ enabled: true, enabledForDevice: 'current-device' });
    beginPendingAutoSyncRevocation('revoke', 'current-device');
    expect(localStorage.getItem(AUTO_SYNC_REVOCATION_BARRIER_KEY)).toBeTruthy();

    render(<StrategyPanel />);
    const warning = screen.getByTestId('auto-sync-revocation-warning');
    expect(warning).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(screen.queryByTestId('auto-sync-revocation-warning')).toBeNull());
    expect(localStorage.getItem(AUTO_SYNC_REVOCATION_BARRIER_KEY)).toBeNull();
    expect(JSON.parse(localStorage.getItem(AUTO_SYNC_STORAGE_KEY)!).state.enabled).toBe(false);
  });
});
