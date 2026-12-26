/**
 * CloudStorageSection 云同步 UI 契约测试（R02-cloud-ui）
 *
 * 覆盖：
 * 1. 「清除配置」必须经 danger 确认框确认后才执行；
 * 2. Android/移动端不展示可用的 FTP 选项（复用 S3 禁用卡片模式）；
 * 3. 源码契约：失败重试按钮、「关闭」走 i18n、恢复重启预告文案。
 */
import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, test, vi } from 'vitest';

// 全局 react-i18next mock 每次渲染都会创建新的 t 函数，而 CloudStorageSection 的
// 加载 useEffect 依赖 t，会造成无限重渲染。这里用稳定身份的 t 覆盖，行为等价于
// 真实 react-i18next（t 引用跨渲染稳定），断言使用原始 key。
vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  const translation = { t, i18n: { language: 'zh-CN', changeLanguage: () => Promise.resolve(), t } };
  return {
    useTranslation: () => translation,
    initReactI18next: { type: '3rdParty', init: () => {} },
  };
});

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

vi.mock('@/api/tauriClient', () => ({
  parseCommandErrorEnvelope: vi.fn(() => null),
}));

vi.mock('@/utils/tauriApi', () => ({
  TauriAPI: {
    getAppVersion: vi.fn(async () => '0.0.0-test'),
    getAppDataDir: vi.fn(async () => '/tmp/app-data'),
    restartApp: vi.fn(async () => undefined),
  },
}));

vi.mock('@/api/dataGovernance', () => ({
  DataGovernanceApi: {
    backupTiered: vi.fn(),
    exportZip: vi.fn(),
    importZip: vi.fn(),
    restoreBackup: vi.fn(),
    checkDiskSpaceForRestore: vi.fn(),
    getBackupJob: vi.fn(),
    cancelBackup: vi.fn(),
  },
}));

vi.mock('@/hooks/useBreakpoint', () => ({
  useBreakpoint: () => ({ isSmallScreen: false }),
}));

const platformState = { mobile: false, web: false };
vi.mock('@/utils/platform', () => ({
  isAndroid: vi.fn(() => platformState.mobile),
  isMobilePlatform: vi.fn(() => platformState.mobile),
  isWebUiShell: vi.fn(() => platformState.web),
}));

vi.mock('@/utils/cloudStorageApi', () => ({
  CLOUD_STORAGE_CONFIG_V2_STORAGE_KEY: 'cloud_storage_config_v2',
  CLOUD_STORAGE_LEGACY_STORAGE_KEY: 'cloud_storage_config',
  CLOUD_STORAGE_SSOT_MIGRATED_STORAGE_KEY: 'cloud_storage_ssot_migrated',
  isS3Enabled: vi.fn(async () => true),
  resolveCloudStorageConfig: vi.fn(async () => null),
  toRuntimeCloudStorageConfig: (config: unknown) => config,
  getCredentialStatus: vi.fn(async () => ({
    webdavPasswordConfigured: false,
    s3SecretAccessKeyConfigured: false,
    ftpPasswordConfigured: false,
    encryptionPasswordConfigured: false,
  })),
  getDeviceId: vi.fn(async () => 'device-test'),
  clearCloudConfigSsot: vi.fn(async () => undefined),
  clearEncryptionPassword: vi.fn(async () => ({
    webdavPasswordConfigured: false,
    s3SecretAccessKeyConfigured: false,
    ftpPasswordConfigured: false,
    encryptionPasswordConfigured: false,
  })),
  saveCredentials: vi.fn(),
  saveCloudConfigSsot: vi.fn(),
  testConnectionDraft: vi.fn(),
  publishCloudConfig: vi.fn(),
  checkConnection: vi.fn(),
  getSyncStatus: vi.fn(),
  listVersions: vi.fn(),
  uploadBackup: vi.fn(),
  downloadBackup: vi.fn(),
  recoverBackupObject: vi.fn(),
  releaseTransfer: vi.fn(async () => false),
  deleteVersion: vi.fn(),
  getCloudStorageErrorCode: (error: Error & { code?: string }) => error.code ?? /\[(E_[A-Z_0-9]+)\]/.exec(error.message)?.[1],
  requiresInsecureTransportOptIn: vi.fn(() => false),
  isPublicHttpEndpoint: vi.fn(() => false),
  formatFileSize: (n: number) => `${n}B`,
  formatTimestamp: (n: number) => String(n),
  getCloudPlatformErrorI18nKey: () => undefined,
  findCloudBackupVersion: (id: string, versions: { id: string }[], latest?: { id: string }) =>
    versions.find(version => version.id === id) ?? (latest?.id === id ? latest : undefined),
  isKnownPortableCloudBackup: (version?: { recoveryKind?: string }) => version?.recoveryKind === 'partial_archive',
  isImportedArchiveSlotRestorable: (stats?: { recovery_kind?: string; restorable?: boolean }) =>
    stats?.recovery_kind !== 'partial_archive' && stats?.restorable !== false,
}));

// 轻量 DsAlertDialog 桩：只验证「打开才渲染 + 确认才回调」的行为契约
vi.mock('@/components/ui/DsDialog', () => ({
  DsAlertDialog: ({ open, title, description, confirmText, onConfirm, children }: any) =>
    open ? (
      <div role="alertdialog">
        <div>{title}</div>
        <div>{description}</div>
        {children}
        <button type="button" onClick={onConfirm}>{confirmText}</button>
      </div>
    ) : null,
}));

import { showGlobalNotification } from '@/components/UnifiedNotification';
import { DataGovernanceApi } from '@/api/dataGovernance';
import { addTypedEventListener } from '@/events/registry';
import { TauriAPI } from '@/utils/tauriApi';
import { useSystemStatusStore } from '@/stores/systemStatusStore';
import { useAutoSyncStore, useGlobalSyncStore } from '@/stores/syncStatusStore';
import * as cloudTypes from '../cloud-sync/types';
import { useCloudConfigController } from '../cloud-sync/useCloudConfigController';
import { useCloudBackupRestore } from '../cloud-sync/useCloudBackupRestore';
import { CloudStorageSection } from '../CloudStorageSection';
import * as cloudApi from '@/utils/cloudStorageApi';

import { readCloudStorageSectionSource } from '../../../../../tests/vitest/data-governance/readCloudStorageSectionSource';

const componentSource = readCloudStorageSectionSource();
const zhLocale = JSON.parse(
  readFileSync(resolve(process.cwd(), 'src/locales/zh-CN/cloudStorage.json'), 'utf-8'),
);
const enLocale = JSON.parse(
  readFileSync(resolve(process.cwd(), 'src/locales/en-US/cloudStorage.json'), 'utf-8'),
);

describe('CloudStorageSection cloud UI guarantees', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    platformState.mobile = false;
    platformState.web = false;
    localStorage.clear();
  });

  function renderBackup(encrypted: boolean, recoveryKind?: string, getConfigRevision = () => 1) {
    return renderHook(() => {
      const [opProgress, setOpProgress] = React.useState<cloudTypes.SyncOpProgress | null>(null);
      const backup = useCloudBackupRestore({
        t: ((s: string) => s) as never,
        configPhase: 'published', connectionStatus: 'connected', hasSavedConfig: true,
        pairingRevision: 1, historyState: 'ready', getConfigRevision,
        encryptionPassword: '', encryptionPasswordConfigured: encrypted,
        syncStatus: { lastSyncTime: '2026-12-19T11:00:00Z' } as never,
        versions: [{ id: 'other-device', recoveryKind }] as never,
        latestIncrementalSyncAt: '2026-12-10T10:00:00Z',
        buildConfig: () => ({ provider: 'webdav', root: 'A' }),
        localizeCloudError: String, refreshStatus: async () => {}, opProgress, setOpProgress,
      });
      return { ...backup, opProgress };
    });
  }

  test.each(['unlistedBackup', 'orphanObject'] as const)('recovers %s only from the current report and never activates a slot', async kind => {
    const item = { kind, versionId: 'secondary-copy', objectKey: 'backups/secondary-copy.zip', detail: 'secondary' };
    const check = vi.spyOn(cloudTypes, 'runCloudRepoCheck').mockResolvedValueOnce({ problems: [item] } as never);
    try {
      const { result } = renderBackup(true);
      await act(async () => result.current.handleRepoCheck());
      act(() => result.current.setPendingRecovery({ ...item, objectKey: 'backups/other.zip' }));
      await act(async () => result.current.handleRecover());
      expect(cloudApi.recoverBackupObject).not.toHaveBeenCalled();
      vi.mocked(cloudApi.recoverBackupObject).mockResolvedValueOnce({
        localPath: '/stage/recovered.zip', manifestChecksumVerified: kind === 'unlistedBackup',
      });
      vi.mocked(DataGovernanceApi.importZip).mockResolvedValueOnce({ job_id: 'recover' } as never);
      vi.mocked(DataGovernanceApi.getBackupJob).mockResolvedValueOnce({
        status: 'completed', result: { success: true, stats: { backup_id: 'B', restorable: true } },
      } as never);
      act(() => result.current.setPendingRecovery(item));
      await act(async () => result.current.handleRecover());
      expect(cloudApi.recoverBackupObject).toHaveBeenCalledWith(expect.objectContaining({ root: 'A' }), item.objectKey);
      expect(cloudApi.downloadBackup).not.toHaveBeenCalled();
      expect(DataGovernanceApi.importZip).toHaveBeenCalledWith('/stage/recovered.zip', undefined, undefined, true);
      expect(cloudApi.releaseTransfer).toHaveBeenCalledWith('/stage/recovered.zip');
      expect(DataGovernanceApi.restoreBackup).not.toHaveBeenCalled();
      expect(TauriAPI.restartApp).not.toHaveBeenCalled();
      expect(result.current.opProgress).toBeNull();
      if (kind === 'orphanObject') expect(showGlobalNotification).toHaveBeenCalledWith(
        'warning', 'cloudStorage:history.imported', 'cloudStorage:repoCheck.recoveredWithoutChecksum',
      );
    } finally { check.mockRestore(); }
  });

  test.each(['before', 'during'] as const)('abandons recovery when the saved target changes %s the download', async when => {
    let revision = 1;
    const item = { kind: 'orphanObject' as const, versionId: 'file', objectKey: 'backups/file.zip', detail: '' };
    const check = vi.spyOn(cloudTypes, 'runCloudRepoCheck').mockResolvedValueOnce({ problems: [item] } as never);
    try {
      const { result } = renderBackup(true, undefined, () => revision);
      await act(async () => result.current.handleRepoCheck());
      act(() => result.current.setPendingRecovery(item));
      if (when === 'before') revision++;
      else vi.mocked(cloudApi.recoverBackupObject).mockImplementationOnce(async () => {
        revision++;
        return { localPath: '/stale.zip', manifestChecksumVerified: true };
      });
      await act(async () => result.current.handleRecover());
      expect(cloudApi.recoverBackupObject).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
      if (when === 'during') expect(cloudApi.releaseTransfer).toHaveBeenCalledWith('/stale.zip');
      else expect(cloudApi.releaseTransfer).not.toHaveBeenCalled();
      expect(result.current.opProgress).toBeNull();
      expect(DataGovernanceApi.importZip).not.toHaveBeenCalled();
      expect(DataGovernanceApi.restoreBackup).not.toHaveBeenCalled();
    } finally { check.mockRestore(); }
  });

  test('an expired import job ends polling without guessing a backup id or scheduling a restore', async () => {
    vi.mocked(cloudApi.downloadBackup).mockResolvedValueOnce({ localPath: '/stage/old.zip' } as never);
    vi.mocked(DataGovernanceApi.importZip).mockResolvedValueOnce({ job_id: 'expired' } as never);
    vi.mocked(DataGovernanceApi.getBackupJob).mockResolvedValueOnce(null);
    const { result } = renderBackup(true);
    act(() => result.current.openRestoreConfirm('other-device'));
    await act(async () => result.current.handleRestore());
    expect(DataGovernanceApi.getBackupJob).toHaveBeenCalledOnce();
    expect(result.current.opProgress?.error).toBeTruthy();
    expect(DataGovernanceApi.restoreBackup).not.toHaveBeenCalled();
    expect(TauriAPI.restartApp).not.toHaveBeenCalled();
  });

  test.each([
    { web: false, encrypted: true, stats: { restorable: true }, kind: 'disaster_recovery' },
    { web: true, encrypted: false, stats: {}, kind: 'partial_archive' },
    { web: true, encrypted: true, stats: {}, kind: null },
    { web: false, encrypted: true, stats: { restorable: false, recovery_kind: 'partial_archive' }, kind: null },
  ])('uses a host-owned temporary archive and confirms recovery before upload $web $encrypted $kind', async ({ web, encrypted, stats, kind }) => {
    vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'android' });
    platformState.web = web;
    const path = web ? '/web/stage/export.zip' : '/tmp/app-data/tmp/backups/stage/export.zip';
    try {
      vi.mocked(DataGovernanceApi.backupTiered).mockResolvedValueOnce({ job_id: 'snapshot' } as never);
      vi.mocked(DataGovernanceApi.exportZip).mockResolvedValueOnce({ job_id: 'zip' } as never);
      vi.mocked(DataGovernanceApi.getBackupJob)
        .mockResolvedValueOnce({ status: 'completed', result: { success: true, stats: { backup_id: 'local-01' } } } as never)
        .mockResolvedValueOnce({ status: 'completed', result: { success: true, resolved_path: path, stats } } as never);
      if (kind) vi.mocked(cloudApi.uploadBackup).mockResolvedValueOnce({ version: { id: 'test' }, prunedVersions: [] } as never);
      const { result } = renderBackup(encrypted);
      expect(result.current.effectiveDeviceLastSyncTime).toBe('2026-12-10T10:00:00Z');
      await act(async () => result.current.handleBackupAndUpload());
      expect(DataGovernanceApi.exportZip).toHaveBeenCalledWith(
        'local-01', undefined, undefined, undefined, undefined, encrypted || undefined, { forCloudUpload: true },
      );
      expect(cloudApi.releaseTransfer).toHaveBeenCalledWith(path);
      if (kind) {
        expect(cloudApi.uploadBackup).toHaveBeenCalledWith(expect.anything(), path, '0.0.0-test', undefined, kind);
      } else {
        expect(cloudApi.uploadBackup).not.toHaveBeenCalled();
        expect(result.current.opProgress?.error).toBeTruthy();
        act(() => result.current.retryFailedOperation());
        expect(result.current.uploadConfirmOpen).toBe(true);
        expect(DataGovernanceApi.backupTiered).toHaveBeenCalledOnce();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test.each([
    ['partial_archive', false, false],
    ['partial_archive', false, true],
    ['partial_archive', true, true],
    ['disaster_recovery', false, false],
    ['disaster_recovery', true, false],
  ] as const)('import only never activates a %s package, even on retry (legacy ZIP %s, missing media %s)', async (recoveryKind, legacy, missing) => {
    vi.mocked(cloudApi.downloadBackup)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ localPath: '/downloaded.zip' } as never);
    vi.mocked(DataGovernanceApi.importZip).mockResolvedValueOnce({ job_id: 'check' } as never);
    vi.mocked(DataGovernanceApi.getBackupJob).mockResolvedValueOnce({
      status: 'completed', result: { success: true, stats: {
        backup_id: 'local-B', recovery_kind: recoveryKind, ...(legacy ? { legacy_partial_encryption: true } : {}),
        ...(missing ? { legacy_anki_media_missing: true } : {}),
      } },
    } as never);
    const { result } = renderBackup(true, 'partial_archive');
    act(() => result.current.openRestoreConfirm('other-device'));
    expect(result.current.restoreConfirmOpen).toBe(false);
    act(() => result.current.openRestoreConfirm('other-device', 'import'));
    await act(async () => result.current.handleRestore());
    act(() => result.current.retryFailedOperation());
    expect(result.current.restoreConfirmOpen).toBe(true);
    expect(result.current.downloadAction).toBe('import');
    await act(async () => result.current.handleRestore());
    expect(DataGovernanceApi.importZip).toHaveBeenCalledWith('/downloaded.zip', undefined, undefined, true);
    expect(DataGovernanceApi.checkDiskSpaceForRestore).not.toHaveBeenCalled();
    expect(DataGovernanceApi.restoreBackup).not.toHaveBeenCalled();
    expect(TauriAPI.restartApp).not.toHaveBeenCalled();
    const message = recoveryKind === 'partial_archive' ? 'cloudStorage:history.importedPortable' : 'cloudStorage:history.imported';
    if (missing) expect(showGlobalNotification).toHaveBeenCalledWith('warning', message, legacy
      ? 'data:governance.anki_media_missing data:governance.legacy_zip_partial_encryption'
      : 'data:governance.anki_media_missing');
    else if (legacy) expect(showGlobalNotification).toHaveBeenCalledWith('warning', message, 'data:governance.legacy_zip_partial_encryption');
    else expect(showGlobalNotification).toHaveBeenCalledWith('success', message);
  });

  test('a different target after import stops the cutover and offers no stale retry', async () => {
    vi.mocked(cloudApi.downloadBackup).mockResolvedValueOnce({ localPath: '/stage/imported.zip' } as never);
    vi.mocked(DataGovernanceApi.importZip).mockResolvedValueOnce({ job_id: 'import' } as never);
    vi.mocked(DataGovernanceApi.checkDiskSpaceForRestore).mockResolvedValueOnce({ has_enough_space: true } as never);
    vi.mocked(DataGovernanceApi.restoreBackup).mockResolvedValueOnce({ job_id: 'restore' } as never);
    vi.mocked(DataGovernanceApi.getBackupJob)
      .mockResolvedValueOnce({ status: 'completed', result: { success: true, stats: { backup_id: 'B' } } } as never)
      .mockResolvedValueOnce({ status: 'failed', message: '[E_CLOUD_CONFIG_TARGET_CHANGED] account changed' } as never);
    const { result } = renderBackup(true);
    act(() => result.current.openRestoreConfirm('other-device'));
    await act(async () => result.current.handleRestore());
    expect(DataGovernanceApi.restoreBackup).toHaveBeenCalledWith('B', undefined, { provider: 'webdav', root: 'A' });
    expect(result.current.opProgress).toMatchObject({ error: 'cloudStorage:errors.restoreTargetChanged', retryable: false });
    act(() => result.current.retryFailedOperation());
    expect(result.current.restoreConfirmOpen).toBe(false);
    expect(TauriAPI.restartApp).not.toHaveBeenCalled();
  });

  test('reconfirms retry and keeps the write barrier when the restored app cannot restart', async () => {
    const initial = useSystemStatusStore.getState();
    const auto = useAutoSyncStore.getState();
    useAutoSyncStore.setState({ enabled: true, enabledForDevice: 'before-restore' });
    try {
      vi.mocked(cloudApi.downloadBackup)
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValueOnce({ localPath: '/local.zip' } as never);
      vi.mocked(DataGovernanceApi.importZip).mockResolvedValueOnce({ job_id: 'import' } as never);
      vi.mocked(DataGovernanceApi.checkDiskSpaceForRestore).mockResolvedValueOnce({ has_enough_space: true } as never);
      vi.mocked(DataGovernanceApi.restoreBackup).mockResolvedValueOnce({ job_id: 'restore' } as never);
      vi.mocked(DataGovernanceApi.getBackupJob)
        .mockResolvedValueOnce({ status: 'completed', result: { success: true, stats: { backup_id: 'B' } } } as never)
        .mockResolvedValueOnce({ status: 'completed', result: { success: true, stats: { pre_restore_restorable: false } } } as never);
      vi.mocked(TauriAPI.restartApp).mockRejectedValueOnce(new Error('restart unavailable'));
      const { result } = renderBackup(true);
      act(() => result.current.openRestoreConfirm('other-device'));
      await act(async () => result.current.handleRestore());
      act(() => result.current.retryFailedOperation());
      expect(result.current.restoreConfirmOpen).toBe(true);
      expect(cloudApi.downloadBackup).toHaveBeenCalledOnce();
      expect(useAutoSyncStore.getState().enabled).toBe(true);
      await act(async () => result.current.handleRestore());
      expect(useSystemStatusStore.getState().maintenanceRequiresRestart).toBe(true);
      expect(DataGovernanceApi.restoreBackup).toHaveBeenCalledWith('B', undefined, { provider: 'webdav', root: 'A' });
      expect(useAutoSyncStore.getState().enabled).toBe(false);
      expect(showGlobalNotification).toHaveBeenCalledWith('warning', 'data:governance.pre_restore_incomplete');
      expect(showGlobalNotification).toHaveBeenCalledWith('warning', 'cloudStorage:download.restartManually');
      expect(result.current.opProgress).toBeNull();
      act(() => result.current.retryFailedOperation());
      expect(DataGovernanceApi.restoreBackup).toHaveBeenCalledOnce();
    } finally {
      act(() => useSystemStatusStore.setState(initial));
      act(() => useAutoSyncStore.setState(auto));
    }
  });

  test('closing settings during an accepted restore keeps polling until the restart barrier is set', async () => {
    const initial = useSystemStatusStore.getState();
    const auto = useAutoSyncStore.getState();
    useAutoSyncStore.setState({ enabled: true });
    try {
      vi.mocked(cloudApi.downloadBackup).mockResolvedValueOnce({ localPath: '/stage/current.zip' } as never);
      vi.mocked(DataGovernanceApi.importZip).mockResolvedValueOnce({ job_id: 'import' } as never);
      vi.mocked(DataGovernanceApi.checkDiskSpaceForRestore).mockResolvedValueOnce({ has_enough_space: true } as never);
      vi.mocked(DataGovernanceApi.restoreBackup).mockResolvedValueOnce({ job_id: 'restore' } as never);
      vi.mocked(DataGovernanceApi.getBackupJob)
        .mockResolvedValueOnce({ status: 'completed', result: { success: true, stats: { backup_id: 'B' } } } as never)
        .mockResolvedValueOnce({ status: 'running' } as never)
        .mockResolvedValueOnce({ status: 'completed', result: { success: true } } as never);
      vi.mocked(TauriAPI.restartApp).mockRejectedValueOnce(new Error('manual restart'));
      const { result, unmount } = renderBackup(true);
      act(() => result.current.openRestoreConfirm('other-device'));
      let restoring!: Promise<void>;
      await act(async () => { restoring = result.current.handleRestore(); });
      expect(DataGovernanceApi.getBackupJob).toHaveBeenLastCalledWith('restore');
      unmount();
      await restoring;
      expect(useSystemStatusStore.getState().maintenanceRequiresRestart).toBe(true);
      expect(useAutoSyncStore.getState().enabled).toBe(false);
      expect(TauriAPI.restartApp).toHaveBeenCalledOnce();
      expect(DataGovernanceApi.restoreBackup).toHaveBeenCalledOnce();
      expect(DataGovernanceApi.cancelBackup).not.toHaveBeenCalled();
    } finally {
      useSystemStatusStore.setState(initial);
      useAutoSyncStore.setState(auto);
    }
  });

  test('a sync started while the restore confirmation is open prevents the download', async () => {
    const { result } = renderBackup(false);
    act(() => result.current.openRestoreConfirm('other-device'));
    useGlobalSyncStore.getState().beginSync('auto-sync');
    try {
      await act(async () => result.current.handleRestore());
      expect(cloudApi.downloadBackup).not.toHaveBeenCalled();
      expect(useGlobalSyncStore.getState().source).toBe('auto-sync');
      expect(useSystemStatusStore.getState().maintenanceMode).toBe(false);
    } finally {
      useGlobalSyncStore.getState().endSync();
    }
  });

  test('a failed upload cannot close a later maintenance session', async () => {
    const initial = useSystemStatusStore.getState();
    try {
      vi.mocked(DataGovernanceApi.backupTiered).mockImplementationOnce(async () => {
        useSystemStatusStore.getState().enterMaintenanceMode('another operation');
        throw new Error('offline');
      });
      const { result } = renderBackup(false);
      await act(async () => result.current.handleBackupAndUpload());
      expect(useSystemStatusStore.getState().maintenanceReason).toBe('another operation');
      expect(cloudApi.uploadBackup).not.toHaveBeenCalled();
    } finally {
      useSystemStatusStore.setState(initial);
    }
  });

  test('a new maintenance owner during disk preflight prevents restore cutover', async () => {
    const initial = useSystemStatusStore.getState();
    try {
      vi.mocked(cloudApi.downloadBackup).mockResolvedValueOnce({ localPath: '/stage/current.zip' } as never);
      vi.mocked(DataGovernanceApi.importZip).mockResolvedValueOnce({ job_id: 'import' } as never);
      vi.mocked(DataGovernanceApi.getBackupJob).mockResolvedValueOnce({
        status: 'completed', result: { success: true, stats: { backup_id: 'B' } },
      } as never);
      vi.mocked(DataGovernanceApi.checkDiskSpaceForRestore).mockImplementationOnce(async () => {
        useSystemStatusStore.getState().enterMaintenanceMode('other task');
        return { has_enough_space: true } as never;
      });
      const { result } = renderBackup(false);
      act(() => result.current.openRestoreConfirm('other-device'));
      await act(async () => result.current.handleRestore());
      expect(DataGovernanceApi.restoreBackup).not.toHaveBeenCalled();
      expect(useSystemStatusStore.getState().maintenanceReason).toBe('other task');
      expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
    } finally {
      useSystemStatusStore.setState(initial);
    }
  });

  test.each(['clear', 'download'] as const)('a late %s response for A leaves paired directory B active', async operation => {
    const config = {
      provider: 'webdav' as const,
      webdav: { endpoint: 'https://dav.example.test', username: 'test', password: '' },
      root: 'A',
    };
    vi.mocked(cloudApi.resolveCloudStorageConfig)
      .mockResolvedValueOnce(config)
      .mockResolvedValueOnce({ ...config, root: 'B' });
    vi.mocked(cloudApi.getSyncStatus).mockResolvedValue({ connected: true } as never);
    vi.mocked(cloudApi.listVersions).mockImplementation(async target => [
      { id: 'same', note: target.root, size: 123 },
    ] as never);
    let release!: () => void;
    render(<CloudStorageSection isDialog />);
    await screen.findByText(/same \(123B\)/);
    if (operation === 'clear') {
      vi.mocked(cloudApi.clearCloudConfigSsot).mockReturnValueOnce(new Promise(resolve => {
        release = () => resolve({ configured: false } as never);
      }));
      fireEvent.click(screen.getByRole('button', { name: 'cloudStorage:actions.clearConfig' }));
      fireEvent.click(screen.getByRole('button', { name: 'cloudStorage:clearConfirm.confirm' }));
      expect(cloudApi.clearCloudConfigSsot).toHaveBeenCalledOnce();
    } else {
      vi.mocked(cloudApi.downloadBackup).mockReturnValueOnce(new Promise((_, reject) => {
        release = () => reject(new Error('[E_CLOUD_CONFIG_TARGET_CHANGED] directory changed'));
      }));
      fireEvent.click(screen.getByRole('button', { name: 'cloudStorage:actions.downloadLatest' }));
      fireEvent.click(screen.getByRole('button', { name: 'cloudStorage:download.confirm' }));
      await waitFor(() => expect(cloudApi.downloadBackup).toHaveBeenCalledOnce());
    }
    localStorage.setItem(cloudTypes.CONFIG_STORAGE_KEY, 'paired-B');
    await act(async () => { window.dispatchEvent(new CustomEvent('data-governance:cloud-config-changed')); });
    await screen.findByDisplayValue('B');
    await act(async () => release());
    expect(localStorage.getItem(cloudTypes.CONFIG_STORAGE_KEY)).toBe('paired-B');
    expect(screen.queryByTestId('cloud-access-issue')).toBeNull();
    expect(screen.getByDisplayValue('B')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'cloudStorage:actions.downloadLatest' })).toBeEnabled();
    expect(DataGovernanceApi.importZip).not.toHaveBeenCalled();
  });

  test('shows pending credential status instead of a plaintext warning, and explains contradictory versions', async () => {
    let finish!: (status: Awaited<ReturnType<typeof cloudApi.getCredentialStatus>>) => void;
    vi.mocked(cloudApi.getCredentialStatus).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    vi.mocked(cloudApi.resolveCloudStorageConfig).mockResolvedValueOnce({
      provider: 'webdav', root: 'A', webdav: { endpoint: 'https://dav.example.test', username: 'test', password: '' },
    });
    vi.mocked(cloudApi.getSyncStatus).mockResolvedValueOnce({ connected: true } as never);
    vi.mocked(cloudApi.listVersions).mockRejectedValueOnce(Object.assign(new Error('conflict'), { code: 'E_CLOUD_MANIFEST_CONFLICT' }));
    render(<CloudStorageSection />);
    expect(await screen.findByText('cloudStorage:encryption.statusChecking')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'cloudStorage:actions.clearConfig' })).toBeDisabled();
    expect(screen.queryByText('cloudStorage:encryption.statusNotConfigured')).not.toBeInTheDocument();
    expect(await screen.findByTestId('cloud-backup-upload-now-btn')).toBeDisabled();
    expect(await screen.findByText(/cloudStorage:errors.conflictingManifest/)).toBeInTheDocument();
    await act(async () => finish({ webdavPasswordConfigured: true, encryptionPasswordConfigured: true,
      s3SecretAccessKeyConfigured: false, ftpPasswordConfigured: false }));
    expect(await screen.findByText('cloudStorage:encryption.statusConfigured')).toBeInTheDocument();
  });

  test('a missing folder has no history until a successful read and cannot show a stale latest backup', async () => {
    vi.mocked(cloudApi.resolveCloudStorageConfig).mockResolvedValueOnce({
      provider: 'webdav', root: 'A', webdav: { endpoint: 'https://dav.example.test', username: 'test', password: '' },
    });
    vi.mocked(cloudApi.getSyncStatus)
      .mockResolvedValueOnce({ connected: false, cloudVersionCount: 0, error: 'missing' })
      .mockResolvedValueOnce({ connected: true, cloudVersionCount: 1, latestVersion: { id: 'removed-by-another-device' } } as never);
    vi.mocked(cloudApi.listVersions).mockResolvedValueOnce([]);
    const { result } = renderHook(() => useCloudConfigController({
      t: ((s: string) => s) as never, pairingRevision: 0, setOpProgress: vi.fn(),
    }));
    await waitFor(() => expect(result.current.historyState).toBe('failed'));
    expect(result.current.historyErrorCode).toBe('CLOUD_FOLDER_UNAVAILABLE');
    expect(cloudApi.checkConnection).not.toHaveBeenCalled();
    expect(cloudApi.listVersions).not.toHaveBeenCalled();
    await act(async () => { await result.current.refreshStatus(); });
    expect(result.current.historyState).toBe('ready');
    expect(result.current.syncStatus?.latestVersion).toBeUndefined();
    expect(result.current.syncStatus?.cloudVersionCount).toBe(0);
  });

  test('drops directory A history before a failed refresh of B and retries B', async () => {
    const config = {
      provider: 'webdav' as const,
      webdav: { endpoint: 'https://dav.example.test', username: 'student', password: '' },
      root: 'A',
    };
    vi.mocked(cloudApi.resolveCloudStorageConfig).mockResolvedValueOnce(config);
    vi.mocked(cloudApi.getSyncStatus).mockResolvedValue({ connected: true } as never);
    vi.mocked(cloudApi.listVersions)
      .mockResolvedValueOnce([{ id: 'version-A' }] as never)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce([{ id: 'version-B' }] as never);
    vi.mocked(cloudApi.publishCloudConfig).mockResolvedValueOnce({
      ok: true, generation: 2, provider: 'webdav', config: { ...config, root: 'B' },
    } as never);
    const notifications: unknown[] = [];
    const options = {
      t: ((s: string) => s) as never, pairingRevision: 0, setOpProgress: vi.fn(),
      onConfigChanged: () => notifications.push('callback'),
    };
    const { result } = renderHook(() => useCloudConfigController(options));
    await waitFor(() => expect(result.current.versions[0]?.id).toBe('version-A'));
    act(() => result.current.setRoot('B'));
    expect(result.current.versions).toEqual([]);
    const stop = addTypedEventListener('data-governance:cloud-config-changed', detail => notifications.push(detail));
    try {
      await act(async () => { await result.current.doSaveConfig(false); });
      expect(notifications).toEqual([{ source: 'cloud-storage-section' }, 'callback']);
    } finally {
      stop();
    }
    expect(result.current.versions).toEqual([]);
    expect(result.current.historyState).toBe('failed');
    await act(async () => { await result.current.refreshStatus(); });
    expect(vi.mocked(cloudApi.listVersions).mock.calls.at(-1)?.[0]?.root).toBe('B');
    expect(result.current.versions[0]?.id).toBe('version-B');
    expect(showGlobalNotification).toHaveBeenCalledWith('success', 'cloudStorage:messages.configSaved');
  });

  test('a delayed publish cannot announce success for a draft or overwrite the paired cache', async () => {
    const config = {
      provider: 'webdav' as const,
      webdav: { endpoint: 'https://dav.example.test', username: 'test', password: '' },
      root: 'A',
    };
    vi.mocked(cloudApi.resolveCloudStorageConfig)
      .mockResolvedValueOnce(config)
      .mockResolvedValueOnce({ ...config, root: 'B' });
    let release!: () => void;
    vi.mocked(cloudApi.publishCloudConfig).mockReturnValueOnce(new Promise(resolve => {
      release = () => resolve({ config: { ...config, root: 'C' } } as never);
    }));
    const t = ((s: string) => s) as never;
    const { result, rerender } = renderHook((pairingRevision: number) =>
      useCloudConfigController({ t, pairingRevision, setOpProgress: vi.fn() }), { initialProps: 0 });
    await waitFor(() => expect(result.current.root).toBe('A'));
    act(() => result.current.setRoot('C'));
    act(() => { void result.current.doSaveConfig(false); });
    expect(result.current.saving).toBe(true);
    rerender(1);
    await waitFor(() => expect(result.current.hasSavedConfig).toBe(true));
    localStorage.setItem(cloudTypes.CONFIG_STORAGE_KEY, 'paired-B');
    await act(async () => { release(); });
    expect(result.current.saving).toBe(false);
    expect(result.current.root).toBe('C');
    expect(result.current.configPhase).toBe('draft');
    expect(localStorage.getItem(cloudTypes.CONFIG_STORAGE_KEY)).toBe('paired-B');
    expect(showGlobalNotification).not.toHaveBeenCalledWith('success', 'cloudStorage:messages.configSaved');
  });

  test('pairing revokes old retry, confirmations and delayed connection even for identical version IDs', async () => {
    const config = {
      provider: 'webdav' as const,
      webdav: { endpoint: 'https://dav.example.test', username: 'test', password: '' },
      root: 'A',
    };
    vi.mocked(cloudApi.resolveCloudStorageConfig)
      .mockResolvedValueOnce(config)
      .mockResolvedValueOnce({ ...config, root: 'B' });
    vi.mocked(cloudApi.getCredentialStatus).mockResolvedValueOnce({
      webdavPasswordConfigured: true, ftpPasswordConfigured: false,
      s3SecretAccessKeyConfigured: false, encryptionPasswordConfigured: false,
    });
    vi.mocked(cloudApi.getSyncStatus).mockResolvedValue({ connected: true } as never);
    vi.mocked(cloudApi.listVersions).mockImplementation(async config => [
      { id: 'same', note: config.root },
    ] as never);
    vi.mocked(cloudApi.downloadBackup).mockRejectedValueOnce(new Error('download offline'));
    let finishConnection!: (connected: boolean) => void;
    vi.mocked(cloudApi.checkConnection).mockReturnValueOnce(
      new Promise<boolean>(resolve => { finishConnection = resolve; }),
    );
    const t = ((key: string) => key) as never;
    const { result, rerender } = renderHook((pairingRevision: number) => {
      const [opProgress, setOpProgress] = React.useState<import('../cloud-sync/types').SyncOpProgress | null>(null);
      const cfg = useCloudConfigController({ t, pairingRevision, setOpProgress });
      const ops = useCloudBackupRestore({
        ...cfg, t, pairingRevision, opProgress, setOpProgress,
        encryptionPasswordConfigured: false, latestIncrementalSyncAt: null,
      });
      return { ...cfg, ...ops, opProgress };
    }, { initialProps: 0 });
    await waitFor(() => expect(result.current.versions[0]?.note).toBe('A'));
    act(() => result.current.openRestoreConfirm('same'));
    await act(async () => result.current.handleRestore());
    expect(result.current.opProgress?.error).toBeTruthy();
    act(() => {
      result.current.openDeleteConfirm('same');
      void result.current.testConnection();
    });
    expect(result.current.deleteConfirmOpen).toBe(true);
    expect(cloudApi.checkConnection).toHaveBeenCalledOnce();
    rerender(1);
    await waitFor(() => expect(result.current.versions[0]?.note).toBe('B'));
    await act(async () => { finishConnection(true); });
    expect(result.current.versions[0]?.note).toBe('B');
    expect(result.current.opProgress).toBeNull();
    expect(result.current.deleteConfirmOpen).toBe(false);
    await act(async () => {
      result.current.retryFailedOperation();
      await result.current.handleDeleteVersion();
    });
    expect(cloudApi.deleteVersion).not.toHaveBeenCalled();
    expect(cloudApi.downloadBackup).toHaveBeenCalledOnce();
  });

  test('combines unremoved files, isolates directories and only resolves versions already checked', async () => {
    const refreshStatus = vi.fn(async () => {});
    const partial = Object.assign(new Error('file cleanup failed'), { code: 'E_CLOUD_VERSION_FILE_REMAINS' });
    vi.mocked(cloudApi.deleteVersion).mockRejectedValueOnce(partial).mockRejectedValueOnce(partial);
    const { result, rerender } = renderHook((pairingRevision: number) => useCloudBackupRestore({
      t: ((s: string) => s) as never,
      configPhase: 'published', connectionStatus: 'connected', hasSavedConfig: true,
      pairingRevision, historyState: 'ready', getConfigRevision: () => pairingRevision,
      encryptionPassword: '', encryptionPasswordConfigured: false, syncStatus: null,
      versions: [{ id: 'A1' }, { id: 'A2' }] as never, latestIncrementalSyncAt: null,
      buildConfig: () => ({ provider: 'webdav', root: pairingRevision ? 'B' : 'A' }),
      localizeCloudError: String, refreshStatus, opProgress: null, setOpProgress: vi.fn(),
    }), { initialProps: 0 });
    const remove = async (id: string) => {
      act(() => result.current.openDeleteConfirm(id));
      await act(async () => { await result.current.handleDeleteVersion(); });
    };
    await remove('A1');
    expect(result.current.unremovedVersions).toEqual(['A1']);
    expect(refreshStatus).toHaveBeenCalledOnce();
    let release!: () => void;
    const check = vi.spyOn(cloudTypes, 'runCloudRepoCheck').mockReturnValueOnce(new Promise(resolve => {
      release = () => resolve({ status: 'ok', listingTruncated: false, problemsTruncated: false } as never);
    })).mockResolvedValueOnce({ status: 'incomplete', listingTruncated: true } as never);
    try {
      act(() => { void result.current.handleRepoCheck(); });
      await remove('A2');
      expect(result.current.unremovedVersions).toEqual(['A1', 'A2']);
      expect(refreshStatus).toHaveBeenCalledTimes(2);
      await act(async () => { release(); });
      expect(result.current.unremovedVersions).toEqual(['A2']);
      expect(result.current.repoCheckReport).toBeNull();
      await act(async () => { await result.current.handleRepoCheck(); });
      expect(result.current.unremovedVersions).toEqual(['A2']);
      rerender(1);
      expect(result.current.unremovedVersions).toEqual([]);
      rerender(0);
      expect(result.current.unremovedVersions).toEqual(['A2']);
    } finally {
      check.mockRestore();
    }
  });

  test('clearing the configuration requires explicit confirmation in a danger dialog', async () => {
    render(<CloudStorageSection />);

    const clearButton = await screen.findByRole('button', {
      name: 'cloudStorage:actions.clearConfig',
    });
    await waitFor(() => expect(clearButton).toBeEnabled());
    fireEvent.click(clearButton);

    // 第一次点击只打开确认框，绝不直接清除
    expect(cloudApi.clearCloudConfigSsot).not.toHaveBeenCalled();

    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('cloudStorage:clearConfirm.title');
    expect(dialog).toHaveTextContent('cloudStorage:clearConfirm.description');
    expect(dialog).toHaveTextContent('cloudStorage:clearConfirm.encryptionWarning');
    expect(dialog).toHaveTextContent('cloudStorage:clearConfirm.cloudFilesKept');

    fireEvent.click(
      screen.getByRole('button', { name: 'cloudStorage:clearConfirm.confirm' }),
    );

    await waitFor(() => {
      expect(cloudApi.clearCloudConfigSsot).toHaveBeenCalledTimes(1);
    });
  });

  test('encryption status is surfaced and the disable action is hidden when not configured', async () => {
    render(<CloudStorageSection />);

    // 默认（未加密）：展示未加密徽标，不提供停用入口
    expect(
      await screen.findByText('cloudStorage:encryption.statusNotConfigured'),
    ).toBeInTheDocument();
    expect(
      screen.queryByText('cloudStorage:encryption.statusConfigured'),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'cloudStorage:encryption.disableAction' }),
    ).not.toBeInTheDocument();
    // placeholder 与真实语义一致：未配置时提示输入以启用
    expect(
      screen.getByPlaceholderText('cloudStorage:encryption.placeholderUnset'),
    ).toBeInTheDocument();
  });

  test('an old unbound key is preserved until the user enters a password or disables encryption', async () => {
    vi.mocked(cloudApi.getCredentialStatus).mockResolvedValueOnce({
      webdavPasswordConfigured: true, s3SecretAccessKeyConfigured: false, ftpPasswordConfigured: false,
      encryptionPasswordConfigured: true, generation: 4,
    });
    render(<CloudStorageSection />);
    expect(await screen.findByText('cloudStorage:encryption.statusUnbound')).toBeInTheDocument();
    expect(screen.getByText('cloudStorage:errors.encryptionAccountRequired')).toBeInTheDocument();
    expect(screen.queryByPlaceholderText('cloudStorage:encryption.placeholderConfigured')).toBeNull();
    const setField = (id: string, value: string) =>
      fireEvent.change(document.getElementById(id)!, { target: { value } });
    setField('webdav-endpoint', 'https://dav.example.test/');
    setField('webdav-username', 'another');
    setField('webdav-password', 'second password');
    const save = screen.getByRole('button', { name: 'cloudStorage:actions.save' });
    expect(save).toBeDisabled();
    expect(screen.getByRole('button', { name: 'cloudStorage:actions.testConnection' })).toBeEnabled();
    setField('cloud-encryption-password', 'old or new archive key');
    expect(save).toBeEnabled();
    setField('cloud-encryption-password', '  ');
    expect(save).toBeDisabled();
    expect(cloudApi.clearEncryptionPassword).not.toHaveBeenCalled();
    expect(cloudApi.publishCloudConfig).not.toHaveBeenCalled();
  });

  test('disabling e2ee requires explicit confirmation and only clears the encryption password', async () => {
    vi.mocked(cloudApi.resolveCloudStorageConfig).mockResolvedValueOnce({
      provider: 'webdav', root: 'A', webdav: { endpoint: 'https://dav.example.test', username: 'test', password: '' },
    });
    vi.mocked(cloudApi.getCredentialStatus).mockResolvedValueOnce({
      webdavPasswordConfigured: true,
      s3SecretAccessKeyConfigured: false,
      ftpPasswordConfigured: false,
      encryptionPasswordConfigured: true,
    });
    render(<CloudStorageSection />);

    // 已配置：展示已配置徽标 + 「留空保持不变」的 placeholder
    expect(
      await screen.findByText('cloudStorage:encryption.statusConfigured'),
    ).toBeInTheDocument();
    expect(
      screen.getByPlaceholderText('cloudStorage:encryption.placeholderConfigured'),
    ).toBeInTheDocument();

    const disableButton = screen.getByRole('button', {
      name: 'cloudStorage:encryption.disableAction',
    });
    fireEvent.click(disableButton);

    // 第一次点击只打开确认框，绝不直接删除加密密码
    expect(cloudApi.clearEncryptionPassword).not.toHaveBeenCalled();

    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('cloudStorage:encryption.disableConfirm.title');
    expect(dialog).toHaveTextContent(
      'cloudStorage:encryption.disableConfirm.existingBackupsWarning',
    );
    expect(dialog).toHaveTextContent(
      'cloudStorage:encryption.disableConfirm.futureUploadsPlaintext',
    );

    fireEvent.click(
      screen.getByRole('button', { name: 'cloudStorage:encryption.disableConfirm.confirm' }),
    );

    await waitFor(() => {
      expect(cloudApi.clearEncryptionPassword).toHaveBeenCalledTimes(1);
    });
    // 停用走专用 API，绝不通过「清除全部配置」误伤传输凭据
    expect(cloudApi.clearCloudConfigSsot).not.toHaveBeenCalled();

    // 状态回落为未加密，停用按钮消失
    await waitFor(() => {
      expect(
        screen.getByText('cloudStorage:encryption.statusNotConfigured'),
      ).toBeInTheDocument();
    });
    expect(
      screen.queryByRole('button', { name: 'cloudStorage:encryption.disableAction' }),
    ).not.toBeInTheDocument();
  });

  test('encryption placeholder copy matches the merge-save semantics', () => {
    // 已配置态必须说明「留空 = 保留现有密码」，未配置态说明「输入以启用」；
    // 旧的单一 placeholder（"留空则不加密"）在已配置态下是错误语义，禁止回归。
    expect(componentSource).not.toContain("t('cloudStorage:encryption.placeholder')");
    expect(componentSource).toContain('encryptionPasswordConfigured');
    for (const locale of [zhLocale, enLocale]) {
      expect(String(locale.encryption.placeholderConfigured).length).toBeGreaterThan(0);
      expect(String(locale.encryption.placeholderUnset).length).toBeGreaterThan(0);
      expect(locale.encryption.placeholder).toBeUndefined();
    }
    expect(zhLocale.encryption.placeholderConfigured).toContain('留空保持');
    expect(zhLocale.encryption.placeholderUnset).toContain('启用');
    expect(zhLocale.encryption.disableConfirm.existingBackupsWarning).toContain('无法解密');
    expect(zhLocale.encryption.disableConfirm.description).toContain('不受影响');
    expect(enLocale.encryption.placeholderConfigured).toMatch(/keep/i);
    expect(enLocale.encryption.disableConfirm.existingBackupsWarning).toMatch(/undecryptable|cannot/i);
  });

  test('mobile platforms do not expose a usable FTP provider option', async () => {
    platformState.mobile = true;
    render(<CloudStorageSection />);

    const ftpCard = await screen.findByRole('button', {
      name: /cloudStorage:provider\.ftpDisabledMobile/,
    });
    expect(ftpCard).toBeDisabled();
    // 禁用态展示移动端说明，而非实验性描述
    expect(
      screen.queryByText('cloudStorage:provider.ftpDescExperimental'),
    ).not.toBeInTheDocument();
  });

  test('desktop platforms keep the FTP option selectable', async () => {
    render(<CloudStorageSection />);

    const ftpCard = await screen.findByRole('button', {
      name: /cloudStorage:provider\.ftpDescExperimental/,
    });
    expect(ftpCard).toBeEnabled();
    expect(
      screen.queryByText('cloudStorage:provider.ftpDisabledMobile'),
    ).not.toBeInTheDocument();
  });

  test('failure panel offers retry and uses i18n for the close action', () => {
    // 硬编码「关闭」按钮已替换为 i18n；错误面板必须提供重试入口
    expect(componentSource).toContain("t('common:actions.retry')");
    expect(componentSource).toContain("t('common:actions.close')");
    expect(componentSource).not.toMatch(/>\s*关闭\s*</);
    expect(componentSource).toContain('retryFailedOperation');
    expect(componentSource).toContain('lastRestoreVersionIdRef');
  });

  test('restore flow announces the automatic restart before and after confirmation', () => {
    expect(componentSource).toContain("t('cloudStorage:download.restartNotice')");
    expect(componentSource).toContain("t('cloudStorage:download.successRestart')");
    for (const locale of [zhLocale, enLocale]) {
      expect(String(locale.download.restartNotice).length).toBeGreaterThan(0);
      expect(String(locale.download.successRestart)).toMatch(/重启|restart/i);
    }
    expect(zhLocale.download.restartNotice).toContain('重启');
    expect(zhLocale.download.successRestart).toContain('重启');
  });

  test('a short encryption password asks for preexisting confirmation instead of hard-blocking the save', async () => {
    // clearAllMocks 不会还原 mockResolvedValue 的实现，显式回到未配置态
    vi.mocked(cloudApi.getCredentialStatus).mockResolvedValue({
      webdavPasswordConfigured: false,
      s3SecretAccessKeyConfigured: false,
      ftpPasswordConfigured: false,
      encryptionPasswordConfigured: false,
    });
    // [R2 配置事务边界] 保存改走 cloud_config_publish 单逻辑提交；
    // 返回形状与后端 CloudConfigPublishResponse 对齐（无 secret、无旗标，
    // 凭据存在旗标由前端另行只读刷新）。
    vi.mocked(cloudApi.publishCloudConfig).mockResolvedValue({
      ok: true,
      generation: 1,
      provider: 'webdav',
      config: {
        provider: 'webdav',
        webdav: { endpoint: 'https://dav.example.test', username: 'student' },
      },
    } as never);
    // 发布成功后的状态/版本刷新
    vi.mocked(cloudApi.getSyncStatus).mockResolvedValue({
      connected: true,
      cloudVersionCount: 0,
    } as never);
    vi.mocked(cloudApi.listVersions).mockResolvedValue([] as never);
    render(<CloudStorageSection />);

    fireEvent.change(
      await screen.findByPlaceholderText('cloudStorage:webdav.endpointPlaceholder'),
      { target: { value: 'https://dav.example.test' } },
    );
    fireEvent.change(
      screen.getByPlaceholderText('cloudStorage:webdav.usernamePlaceholder'),
      { target: { value: 'student' } },
    );
    fireEvent.change(
      screen.getByPlaceholderText('cloudStorage:webdav.passwordPlaceholder'),
      { target: { value: 'webdav-secret' } },
    );
    // v0.9.44 时代的 6 位存量口令
    fireEvent.change(
      screen.getByPlaceholderText('cloudStorage:encryption.placeholderUnset'),
      { target: { value: 'short6' } },
    );

    fireEvent.click(screen.getByRole('button', { name: 'cloudStorage:actions.save' }));

    // 不再硬拒绝：先弹「这是旧口令吗」确认框，且尚未提交任何凭据/发布
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('cloudStorage:encryption.preexistingShortConfirm.title');
    expect(cloudApi.publishCloudConfig).not.toHaveBeenCalled();
    expect(cloudApi.saveCredentials).not.toHaveBeenCalled();

    fireEvent.click(
      screen.getByRole('button', {
        name: 'cloudStorage:encryption.preexistingShortConfirm.confirm',
      }),
    );

    // 确认后按「存量口令」发布，绕过新设口令的最小长度准入。
    // 发布是 cloud_config_publish 单逻辑提交：配置+凭据+preexisting 旗标
    // 一次上送，不再经过旧的两段写（saveCredentials → saveCloudConfigSsot）。
    await waitFor(() => {
      expect(cloudApi.publishCloudConfig).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'webdav', encryptionPassword: 'short6' }),
        expect.objectContaining({
          webdavPassword: 'webdav-secret',
          encryptionPassword: 'short6',
        }),
        { encryptionPasswordIsPreexisting: true, expected: { config: null } },
      );
    });
    expect(cloudApi.saveCredentials).not.toHaveBeenCalled();
    expect(cloudApi.saveCloudConfigSsot).not.toHaveBeenCalled();
  });

  test('testing a connection goes through the draft command and never persists, even on failure', async () => {
    vi.mocked(cloudApi.getCredentialStatus).mockResolvedValue({
      webdavPasswordConfigured: false,
      s3SecretAccessKeyConfigured: false,
      ftpPasswordConfigured: false,
      encryptionPasswordConfigured: false,
    });
    // 草稿试连被后端拒绝（如凭据错误 / 服务器不可达）
    vi.mocked(cloudApi.testConnectionDraft).mockRejectedValue(new Error('draft refused'));
    render(<CloudStorageSection />);

    fireEvent.change(
      await screen.findByPlaceholderText('cloudStorage:webdav.endpointPlaceholder'),
      { target: { value: 'https://dav.example.test' } },
    );
    fireEvent.change(
      screen.getByPlaceholderText('cloudStorage:webdav.usernamePlaceholder'),
      { target: { value: 'student' } },
    );
    fireEvent.change(
      screen.getByPlaceholderText('cloudStorage:webdav.passwordPlaceholder'),
      { target: { value: 'webdav-secret' } },
    );

    fireEvent.click(
      screen.getByRole('button', { name: 'cloudStorage:actions.testConnection' }),
    );

    await waitFor(() => {
      expect(cloudApi.testConnectionDraft).toHaveBeenCalledTimes(1);
    });
    expect(cloudApi.testConnectionDraft).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'webdav' }),
      expect.objectContaining({ webdavPassword: 'webdav-secret' }),
      { encryptionPasswordIsPreexisting: false },
    );

    // 测试失败必须保持「草稿」：不写安全存储、不发布 SSOT、不走旧的
    // 已发布凭据 hydrate 路径，也不把失败配置写进本地 SSOT 缓存/迁移标记
    expect(cloudApi.saveCredentials).not.toHaveBeenCalled();
    expect(cloudApi.saveCloudConfigSsot).not.toHaveBeenCalled();
    expect(cloudApi.publishCloudConfig).not.toHaveBeenCalled();
    expect(cloudApi.checkConnection).not.toHaveBeenCalled();
    expect(localStorage.getItem('cloud_storage_config_v2')).toBeNull();
    expect(localStorage.getItem('cloud_storage_ssot_migrated')).toBeNull();

    // 表单草稿原样保留，可继续修改后重试
    expect(
      screen.getByPlaceholderText('cloudStorage:webdav.endpointPlaceholder'),
    ).toHaveValue('https://dav.example.test');
    // 无已保存配置时测试失败，不应误报「已发布配置未受影响」，应显示测试失败原因与错误横幅
    expect(screen.getByTestId('cloud-config-phase')).toHaveTextContent(
      'cloudStorage:phase.unsavedTestFailedWithReason',
    );
    expect(screen.getByTestId('cloud-draft-test-error-banner')).toHaveTextContent(
      'cloudStorage:phase.unsavedTestFailed',
    );
  });

  test('restore decrypt path no longer gates legacy short passwords', () => {
    // 恢复是对既有密文的解密：v0.9.44 从未限制口令长度，最小长度校验
    // 只能管「新设」口令。此契约防止换机/重装恢复再次被锁死。
    const restoreStart = componentSource.indexOf('const performRestore = useCallback');
    const restoreEnd = componentSource.indexOf('const handleRestore = useCallback', restoreStart);
    expect(restoreStart).toBeGreaterThan(-1);
    expect(restoreEnd).toBeGreaterThan(restoreStart);
    const restoreBlock = componentSource.slice(restoreStart, restoreEnd);
    expect(restoreBlock).not.toContain('isExplicitCloudEncryptionPasswordTooShort');
    expect(restoreBlock).not.toContain('encryption.tooShort');
    // 云下载已经用 secure-store SSOT 解掉外层 DSBK。导入阶段不得再次透传
    // 输入框里的显式短口令：v0.9.44 解密后是无 portable_secrets.dsbk 的旧 ZIP，
    // 显式口令会被该 ZIP 正确判为“不适用”并导致恢复失败。stored 开关则只在
    // 0824 密封 ZIP 上生效，旧 ZIP 会忽略。
    expect(restoreBlock).not.toContain('const zipArgs = resolveCloudZipEncryptionArgs()');
    expect(restoreBlock).toContain('credentialStatus.encryptionPasswordConfigured || undefined');

    // 上传（新设密文）仍保留最小长度门
    const uploadStart = componentSource.indexOf('const handleBackupAndUpload = useCallback');
    const uploadEnd = componentSource.indexOf('const openRestoreConfirm', uploadStart);
    const uploadBlock = componentSource.slice(uploadStart, uploadEnd);
    expect(uploadBlock).toContain('isExplicitCloudEncryptionPasswordTooShort');

    // 本地加密 ZIP 导入入口同样放行（解密由解封层 fail-closed）
    const backupTabSource = readFileSync(
      resolve(process.cwd(), 'src/features/settings/components/data-governance/BackupTab.tsx'),
      'utf-8',
    );
    const importDialogSource = readFileSync(
      resolve(process.cwd(), 'src/features/settings/components/data-governance/BackupImportDialog.tsx'),
      'utf-8',
    );
    const importStart = importDialogSource.indexOf('const handleImportConfirm');
    const importEnd = importDialogSource.indexOf('return (', importStart);
    const importBlock = importDialogSource.slice(importStart, importEnd);
    expect(backupTabSource).toContain('<BackupImportDialog');
    expect(importStart).toBeGreaterThan(-1);
    expect(importBlock).not.toContain('validateOptionalPassword');
    // 导出（新设密文）仍保留校验
    expect(backupTabSource).toContain('validateOptionalPassword(encryptionPassword)');
  });

  test('locale copy explains clear consequences and avoids compile-feature jargon', () => {
    // 清除确认文案必须写明：服务器地址/账号密码/加密密码会删、备份不可解密、云端文件保留
    expect(zhLocale.clearConfirm.description).toContain('服务器地址');
    expect(zhLocale.clearConfirm.description).toContain('密码');
    expect(zhLocale.clearConfirm.encryptionWarning).toContain('无法解密');
    expect(zhLocale.clearConfirm.cloudFilesKept).toContain('不会被删除');
    // s3Disabled 文案面向用户：给出 WebDAV / 桌面 ZIP 导出替代方案，不提「编译 feature」
    expect(zhLocale.provider.s3Disabled).toContain('WebDAV');
    expect(zhLocale.provider.s3Disabled).toContain('ZIP');
    expect(zhLocale.provider.s3Disabled).not.toContain('编译');
    expect(zhLocale.provider.s3Disabled).not.toContain('feature');
    expect(enLocale.provider.s3Disabled).not.toMatch(/compile|feature/i);
    // 移动端 FTP 禁用文案存在且给出 WebDAV 替代
    expect(zhLocale.provider.ftpDisabledMobile).toContain('WebDAV');
    expect(String(enLocale.provider.ftpDisabledMobile)).toContain('WebDAV');
  });
});
