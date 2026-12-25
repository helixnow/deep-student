import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import enSync from '@/locales/en-US/sync.json';
import zhSync from '@/locales/zh-CN/sync.json';

const mockInvoke = vi.hoisted(() => vi.fn());
const mockNotify = vi.hoisted(() => vi.fn());
const mockDetectPruneGap = vi.hoisted(() => vi.fn());
const mockRunSyncWithProgress = vi.hoisted(() => vi.fn());
const mockGetSyncStatus = vi.hoisted(() => vi.fn());
const mockListQuarantine = vi.hoisted(() => vi.fn());
const mockListRecordConflicts = vi.hoisted(() => vi.fn());
const mockCountRecordConflicts = vi.hoisted(() => vi.fn());
const mockListSnapshotBatches = vi.hoisted(() => vi.fn());

let activeLang = 'zh-CN';

const lookupNested = (dict: Record<string, unknown>, path: string): string | undefined => {
  let cur: unknown = dict;
  for (const part of path.split('.')) {
    cur = cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[part] : undefined;
  }
  return typeof cur === 'string' ? cur : undefined;
};

const translateKey = (key: string, opts?: Record<string, unknown>): string => {
  const dict = (activeLang.startsWith('en') ? enSync : zhSync) as unknown as Record<string, unknown>;
  if (key.startsWith('sync:')) {
    const template = lookupNested(dict, key.slice('sync:'.length));
    if (template) {
      return template.replace(/\{\{(\w+)\}\}/g, (_m, name) =>
        opts && name in opts ? String(opts[name]) : `{{${name}}}`,
      );
    }
  }
  if (opts && typeof opts.defaultValue === 'string') return opts.defaultValue;
  return key;
};

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: translateKey,
    i18n: {
      get language() {
        return activeLang;
      },
      changeLanguage: async (next: string) => {
        activeLang = next;
      },
    },
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mockInvoke,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => {}),
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: mockNotify,
}));

vi.mock('@/utils/tauriApi', () => ({
  TauriAPI: {
    getAppVersion: vi.fn(async () => '0.20.9-test'),
    getAppDataDir: vi.fn(async () => '/tmp/app-data'),
    restartApp: vi.fn(async () => undefined),
  },
}));

vi.mock('@/hooks/useBreakpoint', () => ({
  useBreakpoint: () => ({ isSmallScreen: false }),
}));

vi.mock('@/utils/platform', () => ({
  isAndroid: vi.fn(() => false),
  isMobilePlatform: vi.fn(() => false),
}));

vi.mock('@/api/dataGovernance', () => ({
  DataGovernanceApi: {
    getSyncStatus: mockGetSyncStatus,
    detectPruneGap: mockDetectPruneGap,
    runSyncWithProgress: mockRunSyncWithProgress,
    listQuarantine: mockListQuarantine,
    listRecordConflicts: mockListRecordConflicts,
    countRecordConflicts: mockCountRecordConflicts,
    listSyncSnapshotBatches: mockListSnapshotBatches,
  },
  listQuarantine: mockListQuarantine,
  listRecordConflicts: mockListRecordConflicts,
  countRecordConflicts: mockCountRecordConflicts,
  listSyncSnapshotBatches: mockListSnapshotBatches,
  runSyncWithProgress: mockRunSyncWithProgress,
}));

vi.mock('@/utils/cloudStorageApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/cloudStorageApi')>()),
  isS3Enabled: vi.fn(async () => true),
  resolveCloudStorageConfig: vi.fn(async () => null),
  getCredentialStatus: vi.fn(async () => ({
    webdavPasswordConfigured: false,
    s3SecretAccessKeyConfigured: false,
    ftpPasswordConfigured: false,
    encryptionPasswordConfigured: false,
  })),
  getDeviceId: vi.fn(async () => 'device-test'),
  testConnectionDraft: vi.fn(),
  publishCloudConfig: vi.fn(),
  clearCloudConfigSsot: vi.fn(async () => ({ configured: false })),
  clearEncryptionPassword: vi.fn(async () => ({
    webdavPasswordConfigured: true,
    s3SecretAccessKeyConfigured: false,
    ftpPasswordConfigured: false,
    encryptionPasswordConfigured: false,
  })),
  getSyncStatus: vi.fn(async () => ({ connected: true, cloudVersionCount: 0 })),
  listVersions: vi.fn(async () => []),
  listFiles: vi.fn(async () => []),
}));

import { DevicePairingSection } from '../DevicePairingSection';
import { UnsyncedItemsPanel } from '../data-governance/UnsyncedItemsPanel';
import { SyncTab } from '../data-governance/SyncTab';
import { CloudStorageSection } from '../CloudStorageSection';
import * as cloudApi from '@/utils/cloudStorageApi';
import {
  __resetSyncStrategyHydrationForTests,
  SYNC_MERGE_STRATEGY_SETTING_KEY,
  SYNC_MERGE_STRATEGY_STORAGE_KEY,
  useGlobalSyncStore,
} from '@/stores/syncStatusStore';

describe('P13 / P14 Sync & Pairing Regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    activeLang = 'zh-CN';
    __resetSyncStrategyHydrationForTests();
    useGlobalSyncStore.setState({
      isSyncing: false,
      source: null,
      progress: null,
      cancelRequested: false,
      unresolvedConflictCount: 0,
      unresolvedConflictPerDb: {},
      hasUnsavedCloudDraft: false,
      conflictJumpRequestSeq: 0,
      syncStrategy: 'keep_latest',
    });
    mockListQuarantine.mockResolvedValue([]);
    mockListRecordConflicts.mockResolvedValue([]);
    mockCountRecordConflicts.mockResolvedValue({ total_groups: 0, total_rows: 0, per_database: {} });
    mockListSnapshotBatches.mockResolvedValue([]);
    mockDetectPruneGap.mockResolvedValue({
      has_gap: false,
      since_version: 0,
      min_available_version: null,
      gap_details: null,
    });
    mockRunSyncWithProgress.mockResolvedValue({
      success: true,
      uploaded_changes: 0,
      downloaded_changes: 0,
      conflicts_detected: 0,
      conflicts_resolved: 0,
      skipped_changes: 0,
      error_message: null,
    });
    mockGetSyncStatus.mockResolvedValue({
      partial: false,
      errors: [],
      has_pending_changes: false,
      total_pending_changes: 0,
      total_synced_changes: 0,
      databases: [],
      last_sync_at: null,
      device_id: 'device-test',
    });
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_setting') return null;
      if (cmd === 'data_governance_get_pending_breakdown') {
        return { total_pending_changes: 0, databases: [] };
      }
      return null;
    });
  });

  afterEach(() => {
    useGlobalSyncStore.getState().endSync();
  });

  it('P13 P2: DevicePairingSection clears stale QR on failed regeneration, clears error/status on mode switch & local-change, and gates post-pairing sync on cloudConfigured', async () => {
    let createAttempt = 0;
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_setting') return null;
      if (cmd === 'data_governance_create_pairing_code') {
        createAttempt += 1;
        if (createAttempt === 1) {
          return {
            pairingCode: 'DSPAIR1:first_valid_code',
            summary: { cloudProvider: null, llmProviders: 1, includeSkills: true, includePlugins: true },
            expiresAt: Date.now() + 15 * 60 * 1000,
          };
        }
        throw new Error('backend unavailable');
      }
      if (cmd === 'data_governance_apply_pairing_code') {
        return {
          summary: { cloudProvider: null, llmProviders: 1, includeSkills: true, includePlugins: true },
        };
      }
      return null;
    });

    const onRunSync = vi.fn(async () => true);
    render(<DevicePairingSection cloudConfigured={false} onRunSync={onRunSync} />);

    // 1. First generation succeeds -> QR panel visible
    fireEvent.change(screen.getByPlaceholderText(zhSync.pairing.pinPlaceholder), {
      target: { value: '123456' },
    });
    fireEvent.click(screen.getByTestId('generate-pairing-qr-btn'));
    expect(await screen.findByTestId('device-pairing-qr-panel')).toBeInTheDocument();

    // 2. Second generation fails -> stale QR panel MUST be cleared
    fireEvent.click(screen.getByTestId('generate-pairing-qr-btn'));
    expect(await screen.findByRole('alert')).toHaveTextContent('backend unavailable');
    expect(screen.queryByTestId('device-pairing-qr-panel')).not.toBeInTheDocument();

    // 3. data-governance:local-change clears stale error
    act(() => {
      window.dispatchEvent(new CustomEvent('data-governance:local-change'));
    });
    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    // 4. Trigger error again, then switch to receive mode -> error clears
    fireEvent.click(screen.getByTestId('generate-pairing-qr-btn'));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: zhSync.pairing.tabReceive }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // 5. Apply non-cloud pairing code with "接入并立即拉取云端数据" when cloud is NOT configured:
    // must NOT invoke onRunSync('download') and must NOT render pairing-run-bisync-btn
    fireEvent.change(screen.getByTestId('pairing-code-paste-input'), {
      target: { value: 'DSPAIR1:prefs_only_code' },
    });
    fireEvent.change(screen.getByPlaceholderText(zhSync.pairing.receivePinPlaceholder), {
      target: { value: '123456' },
    });
    fireEvent.click(screen.getByRole('button', { name: zhSync.pairing.applyAndPullBtn }));
    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('配置已接入');
    });
    expect(onRunSync).not.toHaveBeenCalled();
    expect(screen.queryByTestId('pairing-run-bisync-btn')).not.toBeInTheDocument();
  });

  it('P13 P2: UnsyncedItemsPanel refreshes when data-governance:cloud-config-changed fires', async () => {
    vi.mocked(cloudApi.resolveCloudStorageConfig).mockResolvedValueOnce(null);
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'data_governance_list_unsynced_items') {
        return {
          items: [],
          itemsTruncated: false,
          totalUnsynced: 0,
          blobEntriesTotal: 2,
          assetEntriesTotal: 0,
          encryptionEnabled: false,
          generatedAt: '2026-11-29T00:00:00Z',
        };
      }
      return null;
    });

    render(<UnsyncedItemsPanel />);
    expect(await screen.findByText(zhSync.unsynced.notConfigured)).toBeInTheDocument();

    vi.mocked(cloudApi.resolveCloudStorageConfig).mockResolvedValue({
      provider: 'webdav',
      webdav: { endpoint: 'https://dav.example.test', username: 'alice', password: '' },
      root: 'deep-student-sync',
      allowInsecure: false,
    });
    act(() => {
      window.dispatchEvent(new CustomEvent('data-governance:cloud-config-changed'));
    });

    expect(await screen.findByText(zhSync.unsynced.empty)).toBeInTheDocument();
  });

  it('P14 P1: SyncTab displays honest manifest-divergence banner and primary bidirectional sync CTA when 0 record conflicts exist', async () => {
    const onRunSync = vi.fn();
    const { rerender } = render(
      <SyncTab
        syncStatus={{
          partial: false,
          errors: [],
          has_pending_changes: false,
          total_pending_changes: 0,
          total_synced_changes: 5,
          databases: [],
          last_sync_at: '2026-11-29T00:00:00Z',
          device_id: 'dev-a',
        }}
        conflicts={{
          has_conflicts: true,
          needs_migration: false,
          database_conflicts: [
            {
              database_name: 'vfs',
              conflict_type: 'version_mismatch',
              local_version: 2,
              cloud_version: 3,
              local_schema_version: 1,
              cloud_schema_version: 1,
            },
          ],
          record_conflict_count: 0,
          local_manifest_json: '{}',
          cloud_manifest_json: '{}',
        }}
        loading={false}
        onRefresh={vi.fn()}
        onDetectConflicts={vi.fn()}
        cloudSyncConfigured
        cloudSyncSummary={{ provider: 'webdav', root: 'sync' }}
        syncRunning={false}
        syncProgress={null}
        syncStrategy="keep_local"
        onSyncStrategyChange={vi.fn()}
        showCloudSettingsEditor={false}
        onToggleCloudSettingsEditor={vi.fn()}
        onSetCloudSettingsEditorOpen={vi.fn()}
        onCloudConfigChanged={vi.fn()}
        onRunSync={onRunSync}
      />,
    );

    const card = screen.getByTestId('sync-conflict-summary-card');
    expect(card).toHaveTextContent(zhSync.manifestDivergence.title);
    expect(card).toHaveTextContent('共 1 个数据库存在版本差异，目前有 0 条未解决的记录级冲突。');
    expect(within(card).queryByTestId('sync-conflict-open-record-panel-btn')).not.toBeInTheDocument();

    const syncBtn = within(card).getByTestId('sync-conflict-run-bidirectional-btn');
    fireEvent.click(syncBtn);
    expect(onRunSync).toHaveBeenCalledWith('bidirectional', 'keep_local');

    // When actual record conflicts > 0 exist, show the record-conflicts panel jump CTA instead
    rerender(
      <SyncTab
        syncStatus={{
          partial: false,
          errors: [],
          has_pending_changes: false,
          total_pending_changes: 0,
          total_synced_changes: 5,
          databases: [],
          last_sync_at: '2026-11-29T00:00:00Z',
          device_id: 'dev-a',
        }}
        conflicts={{
          has_conflicts: true,
          needs_migration: false,
          database_conflicts: [
            {
              database_name: 'vfs',
              conflict_type: 'version_mismatch',
              local_version: 2,
              cloud_version: 3,
              local_schema_version: 1,
              cloud_schema_version: 1,
            },
          ],
          record_conflict_count: 2,
          local_manifest_json: '{}',
          cloud_manifest_json: '{}',
        }}
        loading={false}
        onRefresh={vi.fn()}
        onDetectConflicts={vi.fn()}
        cloudSyncConfigured
        cloudSyncSummary={{ provider: 'webdav', root: 'sync' }}
        syncRunning={false}
        syncProgress={null}
        syncStrategy="keep_local"
        onSyncStrategyChange={vi.fn()}
        showCloudSettingsEditor={false}
        onToggleCloudSettingsEditor={vi.fn()}
        onSetCloudSettingsEditorOpen={vi.fn()}
        onCloudConfigChanged={vi.fn()}
        onRunSync={onRunSync}
      />,
    );

    expect(screen.getByTestId('sync-conflict-open-record-panel-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('sync-conflict-run-bidirectional-btn')).not.toBeInTheDocument();
  });

  it('P14 P2: useGlobalSyncStore persists syncStrategy via sync.merge_strategy + localStorage mirror and CloudStorageSection consumes it', async () => {
    vi.mocked(cloudApi.resolveCloudStorageConfig).mockResolvedValue({
      provider: 'webdav',
      webdav: { endpoint: 'https://dav.example.test', username: 'alice', password: '' },
      root: 'deep-student-sync',
      allowInsecure: false,
    });
    let storedStrategy = 'use_cloud';
    let storedUpdatedAt = '2026-12-25T00:00:00Z';
    mockInvoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'get_setting' && args?.key === SYNC_MERGE_STRATEGY_SETTING_KEY) {
        return storedStrategy;
      }
      if (cmd === 'get_settings_by_prefix' && args?.prefix === SYNC_MERGE_STRATEGY_SETTING_KEY) {
        return [[SYNC_MERGE_STRATEGY_SETTING_KEY, storedStrategy, storedUpdatedAt]];
      }
      if (cmd === 'save_setting' && args?.key === SYNC_MERGE_STRATEGY_SETTING_KEY && typeof args.value === 'string') {
        storedStrategy = args.value;
        storedUpdatedAt = '2026-12-25T00:00:01Z';
        return true;
      }
      if (cmd === 'data_governance_apply_pairing_code') {
        return {
          summary: { cloudProvider: 'webdav', llmProviders: 0, includeSkills: true, includePlugins: true },
        };
      }
      return null;
    });

    // Hydrate from backend setting
    const hydrated = await useGlobalSyncStore.getState().hydrateSyncStrategy(true);
    expect(hydrated).toBe('use_cloud');
    expect(localStorage.getItem(SYNC_MERGE_STRATEGY_STORAGE_KEY)).toBe('use_cloud');

    // Update strategy -> updates store, localStorage mirror, and save_setting
    await useGlobalSyncStore.getState().setSyncStrategy('keep_local');
    expect(useGlobalSyncStore.getState().syncStrategy).toBe('keep_local');
    expect(localStorage.getItem(SYNC_MERGE_STRATEGY_STORAGE_KEY)).toBe('keep_local');
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith(
        'save_setting',
        expect.objectContaining({
          key: SYNC_MERGE_STRATEGY_SETTING_KEY,
          value: 'keep_local',
        }),
      );
    });

    // CloudStorageSection handlePairingRunSync uses persisted syncStrategy ('keep_local')
    render(<CloudStorageSection />);
    fireEvent.click(screen.getByRole('tab', { name: zhSync.pairing.tabReceive }));
    fireEvent.change(screen.getByTestId('pairing-code-paste-input'), {
      target: { value: 'DSPAIR1:mock_code' },
    });
    fireEvent.change(screen.getByPlaceholderText(zhSync.pairing.receivePinPlaceholder), {
      target: { value: '123456' },
    });
    fireEvent.click(screen.getByTestId('apply-pairing-code-btn'));

    const biSyncBtn = await screen.findByTestId('pairing-run-bisync-btn');
    fireEvent.click(biSyncBtn);

    await waitFor(() => {
      expect(mockRunSyncWithProgress).toHaveBeenCalledWith(
        'bidirectional',
        expect.objectContaining({ provider: 'webdav' }),
        'keep_local',
        undefined,
        expect.any(Function),
      );
    });
  });

  it('P14 P2: CloudStorageSection hydrates syncStatus & versions on mount and after saving with plaintext password clearing', async () => {
    vi.mocked(cloudApi.resolveCloudStorageConfig).mockResolvedValueOnce({
      provider: 'webdav',
      webdav: { endpoint: 'https://dav.example.test', username: 'alice', password: '' },
      root: 'deep-student-sync',
      allowInsecure: false,
    });
    vi.mocked(cloudApi.getCredentialStatus).mockResolvedValue({
      webdavPasswordConfigured: true,
      s3SecretAccessKeyConfigured: false,
      ftpPasswordConfigured: false,
      encryptionPasswordConfigured: false,
    });
    vi.mocked(cloudApi.getSyncStatus).mockResolvedValue({
      connected: true,
      cloudVersionCount: 3,
      latestVersion: {
        id: 'v-3',
        timestamp: 1_750_000_000_000,
        size: 4096,
        deviceId: 'dev-1',
      },
    } as never);
    vi.mocked(cloudApi.listVersions).mockResolvedValue([
      { id: 'v-3', timestamp: 1_750_000_000_000, size: 4096, deviceId: 'dev-1' },
      { id: 'v-2', timestamp: 1_749_999_000_000, size: 2048, deviceId: 'dev-1' },
      { id: 'v-1', timestamp: 1_749_998_000_000, size: 1024, deviceId: 'dev-1' },
    ] as never);

    render(<CloudStorageSection />);

    // Hydrates immediately on mount without clicking Test Connection
    await waitFor(() => {
      expect(cloudApi.getSyncStatus).toHaveBeenCalledTimes(1);
      expect(cloudApi.listVersions).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByText('3')).toBeInTheDocument();

    // Now edit password and save -> clearing plaintext password must NOT invalidate formRevisionRef
    vi.mocked(cloudApi.publishCloudConfig).mockResolvedValueOnce({
      ok: true,
      generation: 2,
      provider: 'webdav',
      root: 'deep-student-sync',
      config: {
        provider: 'webdav',
        webdav: { endpoint: 'https://dav.example.test', username: 'alice' },
        root: 'deep-student-sync',
      },
    });
    vi.mocked(cloudApi.getSyncStatus).mockResolvedValueOnce({
      connected: true,
      cloudVersionCount: 4,
    } as never);
    vi.mocked(cloudApi.listVersions).mockResolvedValueOnce([
      { id: 'v-4', timestamp: 1_750_001_000_000, size: 5120, deviceId: 'dev-1' },
      { id: 'v-3', timestamp: 1_750_000_000_000, size: 4096, deviceId: 'dev-1' },
      { id: 'v-2', timestamp: 1_749_999_000_000, size: 2048, deviceId: 'dev-1' },
      { id: 'v-1', timestamp: 1_749_998_000_000, size: 1024, deviceId: 'dev-1' },
    ] as never);

    const pwdInput = screen.getByPlaceholderText('cloudStorage:webdav.passwordPlaceholder');
    fireEvent.change(pwdInput, { target: { value: 'new-dav-secret' } });
    fireEvent.click(screen.getByRole('button', { name: 'cloudStorage:actions.save' }));

    await waitFor(() => {
      expect(cloudApi.getSyncStatus).toHaveBeenCalledTimes(2);
      expect(cloudApi.listVersions).toHaveBeenCalledTimes(2);
    });
    expect(await screen.findByText('4')).toBeInTheDocument();
  });
});
