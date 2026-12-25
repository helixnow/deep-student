import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QuickSyncNowButton } from '../QuickSyncNowButton';
import { SyncSettingsSection } from '../SyncSettingsSection';
import { SyncTab, type SyncTabProps } from '../data-governance/SyncTab';
import {
  __resetSyncStrategyHydrationForTests,
  performAutoSyncOnce,
  useGlobalSyncStore,
} from '@/stores/syncStatusStore';
import { useSystemStatusStore } from '@/stores/systemStatusStore';

const fixture = vi.hoisted(() => ({
  config: { provider: 'webdav', root: 'A', webdav: { endpoint: 'https://dav.example.test', username: 'fixture', password: '' } },
  t: (key: string) => key,
  notify: vi.fn(),
  load: vi.fn(),
  gap: vi.fn(),
  list: vi.fn(),
  sync: vi.fn(),
  getSyncStatus: vi.fn(async () => null),
  paired: vi.fn(),
  strategy: 'manual',
}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === 'get_settings_by_prefix' && args?.prefix === 'sync.merge_strategy') {
      return [['sync.merge_strategy', fixture.strategy, '2026-12-25T00:00:00Z']];
    }
    if (cmd === 'save_setting' && args?.key === 'sync.merge_strategy' && typeof args.value === 'string') {
      fixture.strategy = args.value;
      return null;
    }
    return null;
  }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: fixture.t, i18n: { language: 'en-US' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: fixture.notify }));
vi.mock('@/api/dataGovernance', () => ({
  DataGovernanceApi: {
    detectPruneGap: fixture.gap,
    listQuarantine: fixture.list,
    countRecordConflicts: async () => ({ total_groups: 0 }),
  },
  runSyncWithProgress: fixture.sync,
}));
vi.mock('@/utils/cloudStorageApi', async (original) => ({
  ...await original<typeof import('@/utils/cloudStorageApi')>(),
  loadStoredCloudStorageConfigSafe: () => fixture.config,
  loadStoredCloudStorageConfigWithCredentials: fixture.load,
  getCredentialStatus: async () => ({ webdavPasswordConfigured: true }),
}));
vi.mock('@/hooks/useConflictResolution', () => ({
  useConflictResolution: () => ({ getSyncStatus: fixture.getSyncStatus }),
}));
vi.mock('../DevicePairingSection', () => ({
  DevicePairingSection: ({ onRunSync }: { onRunSync: (direction: string) => Promise<boolean> }) =>
    <button onClick={() => void onRunSync('download').then(fixture.paired)}>pair-download</button>,
}));
vi.mock('../data-governance/RecordConflictsPanel', () => ({ RecordConflictsPanel: () => null }));
vi.mock('../data-governance/SyncIndicator', () => ({ SyncIndicator: () => null }));
vi.mock('../data-governance/UnsyncedItemsPanel', () => ({ UnsyncedItemsPanel: () => null }));
vi.mock('../data-governance/SyncQuarantinePanel', () => ({ SyncQuarantinePanel: () => null }));

describe('cloud sync entry guards with the application sync store', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    fixture.strategy = 'manual';
    __resetSyncStrategyHydrationForTests();
    fixture.load.mockResolvedValue(fixture.config);
    fixture.gap.mockResolvedValue({ has_gap: false });
    fixture.list.mockResolvedValue([]);
    fixture.sync.mockResolvedValue({ success: true, skipped_changes: 0 });
    await useGlobalSyncStore.getState().hydrateSyncStrategy(true);
  });

  afterEach(() => {
    act(() => {
      useGlobalSyncStore.getState().endSync();
      useGlobalSyncStore.getState().setHasUnsavedCloudDraft(false);
      useSystemStatusStore.getState().exitMaintenanceMode();
    });
  });

  it.each(['configuration', 'history'])('honors manual conflict review and excludes an automatic tick during %s lookup', async stage => {
    let release!: () => void;
    const configStage = stage === 'configuration';
    const pending = configStage ? fixture.load : fixture.gap;
    pending.mockReturnValueOnce(new Promise(resolve => {
      release = () => resolve(configStage ? fixture.config : { has_gap: false });
    }));
    render(<QuickSyncNowButton cloudConfiguredOverride />);
    const button = screen.getByTestId('settings-quick-sync-now-btn');
    await act(async () => { fireEvent.click(button); });
    expect(button).toBeDisabled();
    expect(await performAutoSyncOnce()).toBe('skipped_busy');
    await act(async () => release());
    expect(fixture.sync).toHaveBeenCalledExactlyOnceWith('bidirectional', fixture.config, 'manual', undefined, expect.any(Function));
    expect(button).toBeEnabled();
    expect(useSystemStatusStore.getState().maintenanceMode).toBe(false);
  });

  it.each(['quick', 'settings'])('reports cancellation once and releases the %s entry', async entry => {
    fixture.sync.mockResolvedValueOnce({ success: false, error_message: 'sync cancelled' });
    render(entry === 'quick' ? <QuickSyncNowButton cloudConfiguredOverride /> : <SyncSettingsSection embedded />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'sync:syncNow' })); });
    expect(fixture.notify).toHaveBeenCalledExactlyOnceWith('info', 'data:governance.sync_cancelled');
    expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
  });

  it.each(['quick', 'settings'])('does not claim %s sync is complete when quarantine cannot be read', async entry => {
    fixture.list.mockRejectedValueOnce(new Error('offline'));
    render(entry === 'quick' ? <QuickSyncNowButton cloudConfiguredOverride /> : <SyncSettingsSection embedded />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'sync:syncNow' })); });
    expect(fixture.notify).toHaveBeenCalledWith('warning', 'data:governance.quarantine_read_error');
    expect(fixture.notify).not.toHaveBeenCalledWith('success', expect.anything());
  });

  it('reports a partially applied pull as incomplete to the pairing flow', async () => {
    fixture.sync.mockResolvedValueOnce({ success: true, skipped_changes: 1 });
    render(<SyncSettingsSection embedded />);
    await act(async () => { fireEvent.click(screen.getByText('pair-download')); });
    expect(fixture.paired).toHaveBeenCalledExactlyOnceWith(false);
    expect(fixture.sync).toHaveBeenCalledExactlyOnceWith('download', fixture.config, 'manual', undefined, expect.any(Function));
  });

  it('does not sync the stored target when the form changes during preflight', async () => {
    fixture.gap.mockImplementationOnce(async () => {
      useGlobalSyncStore.getState().setHasUnsavedCloudDraft(true);
      return { has_gap: false };
    });
    render(<SyncSettingsSection embedded />);
    await act(async () => { fireEvent.click(screen.getByText('pair-download')); });
    expect(fixture.sync).not.toHaveBeenCalled();
    expect(fixture.paired).toHaveBeenCalledExactlyOnceWith(false);
    expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
  });

  it('retains the newer quarantine warning when a previous empty response arrives late', async () => {
    let release!: () => void;
    fixture.list.mockReturnValueOnce(new Promise(resolve => { release = () => resolve([]); }))
      .mockResolvedValueOnce([{ id: 31 }]);
    const props: SyncTabProps = {
      syncStatus: null, conflicts: null, loading: false, onRefresh: vi.fn(), onDetectConflicts: vi.fn(),
      cloudSyncConfigured: true, cloudSyncSummary: { provider: 'webdav', root: 'A' }, syncRunning: true,
      syncProgress: { phase: 'uploading', current: 1, total: 2, percent: 50, current_item: 'item', speed_bytes_per_sec: null, eta_seconds: null, error: null },
      syncStrategy: 'manual', onSyncStrategyChange: vi.fn(), showCloudSettingsEditor: false,
      onToggleCloudSettingsEditor: vi.fn(), onSetCloudSettingsEditorOpen: vi.fn(), onCloudConfigChanged: vi.fn(), onRunSync: vi.fn(),
    };
    render(<SyncTab {...props} />);
    await act(async () => { window.dispatchEvent(new CustomEvent('data-governance:local-change')); });
    await act(async () => release());
    expect(screen.getByTestId('sync-quarantine-partial-banner')).toBeVisible();
    expect(screen.getByRole('progressbar', { name: 'data:sync_settings.sync_progress_label' })).toHaveAttribute('aria-valuenow', '50');
    expect(screen.getByRole('button', { name: 'data:governance.merge_strategy' })).toBeDisabled();
  });
});
