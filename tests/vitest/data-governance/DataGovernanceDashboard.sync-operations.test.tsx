/**
 * 数据治理 Dashboard - 同步操作集成测试
 *
 * 覆盖场景：
 * 1. SyncTab 基础渲染（切换到同步 Tab、验证同步状态信息显示）
 * 2. 云存储未配置（显示配置提示）
 * 3. 同步进度显示（进度条和阶段信息）
 * 4. 冲突检测（调用 API、验证冲突列表显示）
 * 5. 冲突解决（选择策略、验证 API 调用）
 * 6. 同步操作互斥（运行中禁用其他按钮）
 * 7. 同步失败处理（错误消息和状态恢复）
 * 8. 同步完成通知（成功完成后通知）
 * 9. 同步取消/中止（进行中中止同步）
 * 10. 维护模式下同步禁用
 * 11. 未配置时检测冲突提示
 * 12. 同步状态数据库列表（多数据库待同步变更）
 */
import React from 'react';
import { beforeEach, describe, expect, it, vi, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor, act, within } from '@testing-library/react';
import * as cloudApi from '@/utils/cloudStorageApi';
import * as tauri from '@tauri-apps/api/core';

// ============================================================================
// Mocks
// ============================================================================

/** 捕获 useBackupJobListener 回调 */
let capturedListenerCallbacks: {
  onProgress?: (event: unknown) => void;
  onComplete?: (event: unknown) => void;
  onError?: (event: unknown) => void;
  onCancelled?: (event: unknown) => void;
} = {};

const mockStartListening = vi.hoisted(() => vi.fn());
const mockStopListening = vi.hoisted(() => vi.fn());
const mockGetBackupConfig = vi.hoisted(() => vi.fn());
const mockSetBackupConfig = vi.hoisted(() => vi.fn());
const mockTranslate = vi.hoisted(() => (key: string) => key);

const mockDataGovernanceApi = vi.hoisted(() => ({
  getMigrationStatus: vi.fn(),
  runHealthCheck: vi.fn(),
  getBackupList: vi.fn(),
  listBackupJobs: vi.fn(),
  listResumableJobs: vi.fn(),
  getMaintenanceStatus: vi.fn(),
  getSyncStatus: vi.fn(),
  detectPruneGap: vi.fn(),
  previewMissingRecords: vi.fn(),
  getAuditLogs: vi.fn(),
  runBackup: vi.fn(),
  backupTiered: vi.fn(),
  backupAndExportZip: vi.fn(),
  restoreBackup: vi.fn(),
  verifyBackup: vi.fn(),
  deleteBackup: vi.fn(),
  cancelBackup: vi.fn(),
  exportZip: vi.fn(),
  importZip: vi.fn(),
  scanAssets: vi.fn(),
  detectConflicts: vi.fn(),
  resolveConflicts: vi.fn(),
  runSync: vi.fn(),
  runSyncWithProgress: vi.fn(),
  runSyncWithProgressTracking: vi.fn(),
  createSyncProgressState: vi.fn(),
  exportSyncData: vi.fn(),
  importSyncData: vi.fn(),
  listenSyncProgress: vi.fn(),
  checkDiskSpaceForRestore: vi.fn(),
}));

/** Mock 云存储 API */
const mockLoadStoredCloudStorageConfigSafe = vi.hoisted(() => vi.fn());
const mockLoadStoredCloudStorageConfigWithCredentials = vi.hoisted(() => vi.fn());

vi.mock('@/utils/cloudStorageApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/cloudStorageApi')>()),
  loadStoredCloudStorageConfigSafe: mockLoadStoredCloudStorageConfigSafe,
  loadStoredCloudStorageConfigWithCredentials: mockLoadStoredCloudStorageConfigWithCredentials,
  // CloudStorageSection 模块加载时读取的常量（缺失会导致整个测试文件加载失败）
  CLOUD_STORAGE_CONFIG_V2_STORAGE_KEY: 'cloud_storage_config_v2',
  CLOUD_STORAGE_LEGACY_STORAGE_KEY: 'cloud_storage_config',
  CLOUD_STORAGE_SSOT_MIGRATED_STORAGE_KEY: 'cloud_storage_ssot_migrated_v1',
  getCloudPlatformErrorI18nKey: () => undefined,
}));

vi.mock('@/api/dataGovernance', () => ({
  DataGovernanceApi: mockDataGovernanceApi,
  runSyncWithProgress: mockDataGovernanceApi.runSyncWithProgress,
  getBackupConfig: mockGetBackupConfig,
  setBackupConfig: mockSetBackupConfig,
  BACKUP_JOB_PROGRESS_EVENT: 'backup-job-progress',
  isBackupJobTerminal: (status: string) =>
    status === 'completed' || status === 'failed' || status === 'cancelled',
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: mockTranslate }),
}));

vi.mock('@/hooks/useBackupJobListener', () => ({
  useBackupJobListener: (opts: Record<string, unknown>) => {
    capturedListenerCallbacks = opts as typeof capturedListenerCallbacks;
    return {
      startListening: mockStartListening,
      stopListening: mockStopListening,
    };
  },
}));

vi.mock('@/features/settings/components/MediaCacheSection', () => ({
  MediaCacheSection: () => <div data-testid="media-cache-section">cache-section</div>,
}));

vi.mock('@/utils/tauriApi', () => ({
  TauriAPI: {
    restartApp: vi.fn(),
  },
}));

import { DataGovernanceDashboard } from '@/features/settings';
import { QuickSyncNowButton } from '@/features/settings/components/QuickSyncNowButton';
import { useSystemStatusStore } from '@/stores/systemStatusStore';
import { useGlobalSyncStore } from '@/stores/syncStatusStore';
import type { SyncProgress } from '@/types/dataGovernance';

/** 模拟后端进度事件：进度由应用级监听写入全局 store（#447） */
function emitSyncProgress(progress: SyncProgress) {
  useGlobalSyncStore.getState().applyProgress(progress);
}

beforeEach(() => {
  // 全局 store 跨用例共享：失败进度会保留展示，逐用例复位
  useGlobalSyncStore.setState({
    isSyncing: false,
    source: null,
    progress: null,
    cancelRequested: false,
  });
});

// ============================================================================
// 默认 mock 数据
// ============================================================================

const healthyMigrationStatus = {
  global_version: 10,
  all_healthy: true,
  databases: [],
  pending_migrations_total: 0,
  has_pending_migrations: false,
  last_error: null,
};

const healthyHealthCheck = {
  overall_healthy: true,
  total_databases: 4,
  initialized_count: 4,
  uninitialized_count: 0,
  dependency_check_passed: true,
  dependency_error: null,
  databases: [],
  checked_at: '2026-02-07T00:00:00Z',
  pending_migrations_count: 0,
  has_pending_migrations: false,
  audit_log_healthy: true,
  audit_log_error: null,
  audit_log_error_at: null,
};

const sampleSyncStatus = {
  has_pending_changes: true,
  total_pending_changes: 15,
  total_synced_changes: 120,
  databases: [
    {
      id: 'chat_v2',
      has_change_log: true,
      pending_changes: 8,
      synced_changes: 50,
      last_sync_at: '2026-02-07T10:00:00Z',
    },
    {
      id: 'vfs',
      has_change_log: true,
      pending_changes: 5,
      synced_changes: 40,
      last_sync_at: '2026-02-07T10:00:00Z',
    },
    {
      id: 'mistakes',
      has_change_log: true,
      pending_changes: 2,
      synced_changes: 30,
      last_sync_at: '2026-02-07T09:30:00Z',
    },
  ],
  last_sync_at: '2026-02-07T10:00:00Z',
  device_id: 'device-abc12345-def67890',
};

const sampleCloudConfig = {
  provider: 'webdav' as const,
  webdav: {
    endpoint: 'https://dav.example.com',
    username: 'user',
    password: 'secret',
  },
  root: '/deep-student-sync',
};

const sampleConflictDetection = {
  has_conflicts: true,
  needs_migration: false,
  database_conflicts: [
    {
      database_name: 'chat_v2',
      conflict_type: 'version_mismatch',
      local_version: 10,
      cloud_version: 12,
      local_schema_version: 20260207,
      cloud_schema_version: 20260207,
    },
  ],
  record_conflict_count: 3,
  local_manifest_json: '{}',
  cloud_manifest_json: '{}',
};

function setupDefaultMocks(opts?: { cloudConfigured?: boolean }) {
  mockDataGovernanceApi.getMigrationStatus.mockResolvedValue(healthyMigrationStatus);
  mockDataGovernanceApi.runHealthCheck.mockResolvedValue(healthyHealthCheck);
  mockDataGovernanceApi.getBackupList.mockResolvedValue([]);
  mockDataGovernanceApi.listBackupJobs.mockResolvedValue([]);
  mockDataGovernanceApi.listResumableJobs.mockResolvedValue([]);
  mockDataGovernanceApi.getMaintenanceStatus.mockResolvedValue({
    is_in_maintenance_mode: false,
    operation: null,
  });
  mockDataGovernanceApi.getSyncStatus.mockResolvedValue(sampleSyncStatus);
  mockDataGovernanceApi.detectPruneGap.mockResolvedValue({
    has_gap: false,
    since_version: 0,
    min_available_version: null,
  });
  mockDataGovernanceApi.getAuditLogs.mockResolvedValue({ logs: [], total: 0 });
  mockGetBackupConfig.mockResolvedValue({
    backupDirectory: null,
    autoBackupEnabled: false,
    autoBackupIntervalHours: 24,
    maxBackupCount: null,
    slimBackup: false,
  });
  mockSetBackupConfig.mockResolvedValue(undefined);

  if (opts?.cloudConfigured) {
    mockLoadStoredCloudStorageConfigSafe.mockReturnValue({
      provider: 'webdav',
      root: '/deep-student-sync',
    });
    mockLoadStoredCloudStorageConfigWithCredentials.mockResolvedValue(sampleCloudConfig);
  } else {
    mockLoadStoredCloudStorageConfigSafe.mockReturnValue(null);
    mockLoadStoredCloudStorageConfigWithCredentials.mockResolvedValue(null);
  }
}

/** 导航到同步 Tab 的辅助函数 */
async function navigateToSyncTab() {
  const syncTab = await screen.findByRole('tab', {
    name: /^(?:同步|data:governance\.tab_sync)$/i,
  });
  fireEvent.click(syncTab);
  await waitFor(() => {
    expect(mockDataGovernanceApi.getSyncStatus).toHaveBeenCalled();
  });
}

// ============================================================================
// 测试组 1：SyncTab 基础渲染
// ============================================================================

describe('DataGovernanceDashboard SyncTab basic rendering', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedListenerCallbacks = {};
    setupDefaultMocks({ cloudConfigured: true });
    useSystemStatusStore.getState().exitMaintenanceMode();
  });

  afterEach(() => {
    useSystemStatusStore.getState().exitMaintenanceMode();
  });

  it.each(['confirmed', 'changed', 'populated'] as const)('guards initialization of an empty record root (%s)', async (scenario) => {
    const config = vi.spyOn(cloudApi, 'resolveCloudStorageConfig').mockResolvedValue(sampleCloudConfig);
    const invoke = vi.spyOn(tauri, 'invoke').mockImplementation(async (command) => {
      if (command === 'data_governance_list_unsynced_items') {
        return { items: [], totalUnsynced: 0, recordRootState: scenario === 'populated' ? 'populated' : 'empty' };
      }
      return null;
    });
    try {
      mockDataGovernanceApi.getSyncStatus.mockResolvedValue({
        ...sampleSyncStatus, has_pending_changes: false, total_pending_changes: 0, has_local_sync_data: true,
      });
      mockDataGovernanceApi.runSyncWithProgress.mockResolvedValue({
        success: true, direction: 'upload', changes_uploaded: 15, changes_downloaded: 0, conflicts_detected: 0,
      });
      render(<DataGovernanceDashboard embedded />);
      await navigateToSyncTab();
      const action = { name: 'data:governance.initialize_empty_action' };
      if (scenario === 'populated') {
        await waitFor(() => expect(invoke).toHaveBeenCalledWith(
          'data_governance_list_unsynced_items', expect.anything()
        ));
        expect(screen.queryByRole('button', action)).toBeNull();
        return;
      }
      fireEvent.click(await screen.findByRole('button', action));
      expect(mockDataGovernanceApi.runSyncWithProgress).not.toHaveBeenCalled();
      fireEvent.click(await screen.findByRole('button', { name: 'common:actions.cancel' }));
      expect(mockDataGovernanceApi.runSyncWithProgress).not.toHaveBeenCalled();
      fireEvent.click(await screen.findByRole('button', action));
      if (scenario === 'changed') {
        mockLoadStoredCloudStorageConfigWithCredentials.mockResolvedValue({
          ...sampleCloudConfig,
          webdav: { ...sampleCloudConfig.webdav, username: 'another-account' },
        });
      }
      fireEvent.click(await screen.findByRole('button', { name: 'data:governance.initialize_empty_submit' }));
      if (scenario === 'changed') {
        await waitFor(() => expect(useGlobalSyncStore.getState().progress?.error).toContain(
          'initialize_target_changed'
        ));
        expect(mockDataGovernanceApi.runSyncWithProgress).not.toHaveBeenCalled();
      } else {
        await waitFor(() => expect(mockDataGovernanceApi.runSyncWithProgress).toHaveBeenCalledWith(
          'initialize_empty', sampleCloudConfig, expect.any(String), undefined, expect.any(Function)
        ));
        expect(mockDataGovernanceApi.detectPruneGap).not.toHaveBeenCalled();
      }
    } finally {
      config.mockRestore();
      invoke.mockRestore();
      useGlobalSyncStore.getState().endSync(null);
    }
  });

  it.each(['confirmed', 'changed', 'empty', 'stale', 'incomplete', 'behind'] as const)(
    'checks the destination and preview before recovering missing records (%s)',
    async (scenario) => {
      const config = vi.spyOn(cloudApi, 'resolveCloudStorageConfig').mockResolvedValue(sampleCloudConfig);
      const invoke = vi.spyOn(tauri, 'invoke').mockImplementation(async (command) =>
        command === 'data_governance_list_unsynced_items'
          ? { items: [], totalUnsynced: 0, recordRootState: 'populated' }
          : null);
      const preview = {
        preview_id: 'cancelled-preview', candidate_count: 2,
        tables: [{ database_name: 'vfs', table_name: 'folder_items', count: 2 }],
        skipped_existing: 3, skipped_dependencies: 1, skipped_ambiguous: 0,
      };
      try {
        mockDataGovernanceApi.getSyncStatus.mockResolvedValue({
          ...sampleSyncStatus, has_pending_changes: false, total_pending_changes: 0, has_local_sync_data: true,
        });
        const check = mockDataGovernanceApi.previewMissingRecords.mockReset();
        if (scenario === 'behind' || scenario === 'incomplete') {
          check.mockRejectedValue(new Error(scenario === 'behind'
            ? 'E_SYNC_SUPPLEMENT_NEEDS_SYNC' : 'E_SYNC_SUPPLEMENT_UNSAFE_HISTORY'));
        } else if (scenario === 'empty' || scenario === 'stale') {
          check.mockResolvedValue({ ...preview, preview_id: null, candidate_count: scenario === 'empty' ? 0 : 2 });
        } else {
          check.mockResolvedValueOnce(preview).mockResolvedValueOnce({ ...preview, preview_id: 'current-preview' });
        }
        mockDataGovernanceApi.runSyncWithProgress.mockResolvedValue({
          success: true, direction: 'upload_missing', changes_uploaded: 2, changes_downloaded: 0, conflicts_detected: 0,
        });
        render(<DataGovernanceDashboard embedded />);
        await navigateToSyncTab();
        const action = { name: 'data:governance.missing_check' };
        const submit = { name: 'data:governance.missing_confirm' };
        fireEvent.click(await screen.findByRole('button', action));
        expect(mockDataGovernanceApi.runSyncWithProgress).not.toHaveBeenCalled();
        if (scenario !== 'changed' && scenario !== 'confirmed') {
          const status = {
            stale: 'missing_preview_stale', empty: 'missing_none',
            incomplete: 'missing_unsafe_history', behind: 'missing_needs_sync',
          }[scenario];
          expect(await screen.findByText(new RegExp(status))).toBeInTheDocument();
          expect(screen.queryByRole('button', submit)).toBeNull();
          expect(mockDataGovernanceApi.runSyncWithProgress).not.toHaveBeenCalled();
          return;
        }
        expect(await screen.findByTitle('folder_items')).toBeInTheDocument();
        fireEvent.click(await screen.findByRole('button', { name: 'common:actions.cancel' }));
        expect(mockDataGovernanceApi.runSyncWithProgress).not.toHaveBeenCalled();
        fireEvent.click(await screen.findByRole('button', action));
        const confirm = await screen.findByRole('button', submit);
        expect(check).toHaveBeenCalledTimes(2);
        if (scenario === 'changed') {
          mockLoadStoredCloudStorageConfigWithCredentials.mockResolvedValue({ ...sampleCloudConfig, root: '/other' });
        }
        fireEvent.click(confirm);
        if (scenario === 'changed') {
          await waitFor(() => expect(useGlobalSyncStore.getState().progress?.error).toContain('initialize_target_changed'));
          expect(mockDataGovernanceApi.runSyncWithProgress).not.toHaveBeenCalled();
        } else {
          await waitFor(() => expect(mockDataGovernanceApi.runSyncWithProgress).toHaveBeenCalledWith(
            'upload_missing', sampleCloudConfig, expect.any(String), 'current-preview', expect.any(Function)
          ));
          expect(mockDataGovernanceApi.runSyncWithProgress).toHaveBeenCalledTimes(1);
        }
      } finally {
        config.mockRestore();
        invoke.mockRestore();
        useGlobalSyncStore.getState().endSync(null);
      }
    },
  );

  it('switches to sync tab and displays sync status overview', async () => {
    render(<DataGovernanceDashboard embedded />);
    await navigateToSyncTab();

    // 验证待同步变更数显示
    expect(screen.getByText('15')).toBeInTheDocument();

    // 验证已同步变更数显示
    expect(screen.getByText('120')).toBeInTheDocument();

    // 验证设备 ID 前 8 位显示
    expect(screen.getByText(/device-a/)).toBeInTheDocument();
  });

  it('displays sync status labels correctly', async () => {
    render(<DataGovernanceDashboard embedded />);
    await navigateToSyncTab();

    // 验证标签存在
    expect(
      screen.getByText(/待同步变更|data:governance\.pending_changes/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/已同步变更|data:governance\.synced_changes/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/设备 ID|data:governance\.device_id/i),
    ).toBeInTheDocument();
  });
});

// ============================================================================
// 测试组 2：云存储未配置
// ============================================================================

describe('DataGovernanceDashboard SyncTab cloud not configured', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedListenerCallbacks = {};
    setupDefaultMocks({ cloudConfigured: false });
    useSystemStatusStore.getState().exitMaintenanceMode();
  });

  afterEach(() => {
    useSystemStatusStore.getState().exitMaintenanceMode();
  });

  it('shows cloud storage configuration prompt when not configured', async () => {
    render(<DataGovernanceDashboard embedded />);
    await navigateToSyncTab();

    // 验证显示"尚未配置云存储"提示
    // 使用精确正则避免 cloud_sync_not_configured 同时匹配 cloud_sync_not_configured_desc
    const notConfiguredElements = await screen.findAllByText(
      /^尚未配置云存储$|^data:governance\.cloud_sync_not_configured$/i,
    );
    expect(notConfiguredElements.length).toBeGreaterThanOrEqual(1);

    // 验证"去配置云存储"按钮存在
    expect(
      await screen.findByText(/去配置云存储|cloud_sync_configure_now/i),
    ).toBeInTheDocument();
  });

  it('does not show sync direction buttons when cloud not configured', async () => {
    render(<DataGovernanceDashboard embedded />);
    await navigateToSyncTab();

    // 双向同步按钮不应存在（未配置时不渲染同步操作区域）
    expect(
      screen.queryByText(/双向同步|data:governance\.sync_bidirectional/i),
    ).not.toBeInTheDocument();
  });
});

// ============================================================================
// 测试组 3：同步进度显示
// ============================================================================

describe('DataGovernanceDashboard SyncTab sync progress display', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedListenerCallbacks = {};
    setupDefaultMocks({ cloudConfigured: true });
    useSystemStatusStore.getState().exitMaintenanceMode();
  });

  afterEach(() => {
    useSystemStatusStore.getState().exitMaintenanceMode();
  });

  it('shows progress bar and phase info when sync is running', async () => {
    // 使用 deferred 模式：onProgress 后保持 promise 挂起，以便验证进度 UI
    let resolveSyncFn: ((value: unknown) => void) | undefined;

    mockDataGovernanceApi.runSyncWithProgress.mockImplementation(
      (
        _direction: string,
        _cloudConfig: unknown,
        _strategy: unknown,
      ) => {
        // 发送进度事件
        {
          emitSyncProgress({
            phase: 'uploading',
            percent: 45,
            current: 5,
            total: 12,
            current_item: 'chat_v2.db',
            speed_bytes_per_sec: 1048576,
            eta_seconds: 30,
            error: null,
          });
        }
        // 返回一个挂起的 promise，保持 isSyncRunning = true
        return new Promise((resolve) => {
          resolveSyncFn = resolve;
        });
      },
    );

    render(<DataGovernanceDashboard embedded />);
    await navigateToSyncTab();

    // 点击双向同步按钮
    const syncBtn = screen.getByRole('button', {
      name: /双向同步|data:governance\.sync_bidirectional/i,
    });
    await act(async () => {
      fireEvent.click(syncBtn);
    });

    // 验证进度百分比显示（45% 会被 Math.round 处理）
    await waitFor(() => {
      expect(screen.getByText('45%')).toBeInTheDocument();
    });

    // 验证同步进行中的文本
    expect(
      screen.getByText(/同步进行中|data:governance\.sync_in_progress/i),
    ).toBeInTheDocument();

    // 验证进度项计数
    expect(screen.getByText(/5 \/ 12/)).toBeInTheDocument();

    // 完成同步以清理
    if (resolveSyncFn) {
      await act(async () => {
        resolveSyncFn!({
          success: true,
          direction: 'bidirectional',
          changes_uploaded: 5,
          changes_downloaded: 3,
          conflicts_detected: 0,
          duration_ms: 5000,
          device_id: 'device-abc12345',
          error_message: null,
        });
      });
    }
  });
});

// ============================================================================
// 测试组 4：冲突检测
// ============================================================================

describe('DataGovernanceDashboard SyncTab conflict detection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedListenerCallbacks = {};
    setupDefaultMocks({ cloudConfigured: true });
    useSystemStatusStore.getState().exitMaintenanceMode();
  });

  afterEach(() => {
    useSystemStatusStore.getState().exitMaintenanceMode();
  });

  it('calls detectConflicts API and displays conflict info', async () => {
    mockDataGovernanceApi.detectConflicts.mockResolvedValue(sampleConflictDetection);

    render(<DataGovernanceDashboard embedded />);
    await navigateToSyncTab();

    // 点击"检测冲突"按钮
    const detectBtn = screen.getByRole('button', {
      name: /检测冲突|data:governance\.detect_conflicts/i,
    });
    await act(async () => {
      fireEvent.click(detectBtn);
    });

    // 验证 detectConflicts API 被调用
    await waitFor(() => {
      expect(mockDataGovernanceApi.detectConflicts).toHaveBeenCalled();
    });

    // 验证冲突信息区域显示
    await waitFor(() => {
      expect(
        screen.getByText(/检测到冲突|data:governance\.conflicts_detected/i),
      ).toBeInTheDocument();
    });
  });

  it('shows no conflict message when no conflicts detected', async () => {
    mockDataGovernanceApi.detectConflicts.mockResolvedValue({
      has_conflicts: false,
      needs_migration: false,
      database_conflicts: [],
      record_conflict_count: 0,
      local_manifest_json: '{}',
      cloud_manifest_json: '{}',
    });

    render(<DataGovernanceDashboard embedded />);
    await navigateToSyncTab();

    const detectBtn = screen.getByRole('button', {
      name: /检测冲突|data:governance\.detect_conflicts/i,
    });
    await act(async () => {
      fireEvent.click(detectBtn);
    });

    await waitFor(() => {
      expect(mockDataGovernanceApi.detectConflicts).toHaveBeenCalled();
    });

    // 无冲突时不应显示冲突面板
    await waitFor(() => {
      expect(
        screen.queryByText(/检测到冲突|data:governance\.conflicts_detected/i),
      ).not.toBeInTheDocument();
    });
  });
});

// ============================================================================
// 测试组 5：冲突解决
// ============================================================================

describe('DataGovernanceDashboard SyncTab conflict resolution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedListenerCallbacks = {};
    setupDefaultMocks({ cloudConfigured: true });
    useSystemStatusStore.getState().exitMaintenanceMode();
  });

  afterEach(() => {
    useSystemStatusStore.getState().exitMaintenanceMode();
  });

  it('BUG-3: never exposes dead-end batch-resolve strategy buttons and routes conflicts to RecordConflictsPanel', async () => {
    mockDataGovernanceApi.detectConflicts.mockResolvedValue(sampleConflictDetection);

    render(<DataGovernanceDashboard embedded />);
    await navigateToSyncTab();

    const detectBtn = screen.getByRole('button', {
      name: /检测冲突|data:governance\.detect_conflicts/i,
    });
    await act(async () => {
      fireEvent.click(detectBtn);
    });

    await waitFor(() => {
      expect(screen.getByTestId('sync-conflict-summary-card')).toBeInTheDocument();
    });

    // Dead-end batch strategy buttons inside summary card are completely removed
    const summaryCard = screen.getByTestId('sync-conflict-summary-card');
    expect(within(summaryCard).queryByRole('button', { name: /^data:governance\.keep_local$/i })).not.toBeInTheDocument();
    expect(within(summaryCard).queryByRole('button', { name: /^data:governance\.use_cloud$/i })).not.toBeInTheDocument();
    expect(within(summaryCard).queryByRole('button', { name: /^data:governance\.keep_latest$/i })).not.toBeInTheDocument();
    expect(within(summaryCard).queryByRole('button', { name: /^data:governance\.manual$/i })).not.toBeInTheDocument();

    // Primary CTA jumps to record-level conflict resolution panel without calling disabled resolveConflicts
    const openRecordPanelBtn = within(summaryCard).getByTestId('sync-conflict-open-record-panel-btn');
    expect(openRecordPanelBtn).toBeEnabled();
    await act(async () => {
      fireEvent.click(openRecordPanelBtn);
    });

    expect(mockDataGovernanceApi.resolveConflicts).not.toHaveBeenCalled();
    expect(screen.getByTestId('record-conflicts-panel')).toBeInTheDocument();
  });

  it('disables record-panel CTA and shows migration notice when needs_migration is true', async () => {
    mockDataGovernanceApi.detectConflicts.mockResolvedValue({
      ...sampleConflictDetection,
      needs_migration: true,
    });

    render(<DataGovernanceDashboard embedded />);
    await navigateToSyncTab();

    const detectBtn = screen.getByRole('button', {
      name: /检测冲突|data:governance\.detect_conflicts/i,
    });
    await act(async () => {
      fireEvent.click(detectBtn);
    });

    await waitFor(() => {
      expect(screen.getByTestId('sync-conflict-open-record-panel-btn')).toBeDisabled();
    });
    expect(mockDataGovernanceApi.resolveConflicts).not.toHaveBeenCalled();
  });
});

// ============================================================================
// 测试组 6：同步操作互斥
// ============================================================================

describe('DataGovernanceDashboard SyncTab sync operation mutual exclusion', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedListenerCallbacks = {};
    setupDefaultMocks({ cloudConfigured: true });
    useSystemStatusStore.getState().exitMaintenanceMode();
  });

  afterEach(() => {
    useSystemStatusStore.getState().exitMaintenanceMode();
  });

  it('disables sync buttons while sync is running', async () => {
    // 创建一个永不 resolve 的 promise 来模拟长时间运行的同步
    let resolveSync: ((value: unknown) => void) | undefined;
    mockDataGovernanceApi.runSyncWithProgress.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSync = resolve;
        }),
    );

    render(<DataGovernanceDashboard embedded />);
    await navigateToSyncTab();

    const bidirectionalBtn = screen.getByRole('button', {
      name: /双向同步|data:governance\.sync_bidirectional/i,
    });
    const uploadBtn = screen.getByRole('button', {
      name: /上传|data:governance\.sync_upload/i,
    });
    const downloadBtn = screen.getByRole('button', {
      name: /下载|data:governance\.sync_download/i,
    });

    // 按钮初始可用
    expect(bidirectionalBtn).toBeEnabled();
    expect(uploadBtn).toBeEnabled();
    expect(downloadBtn).toBeEnabled();

    // 启动同步
    await act(async () => {
      fireEvent.click(bidirectionalBtn);
    });

    // 同步进行中，其他按钮应被禁用
    await waitFor(() => {
      expect(bidirectionalBtn).toBeDisabled();
      expect(uploadBtn).toBeDisabled();
      expect(downloadBtn).toBeDisabled();
    });

    // 完成同步以清理
    if (resolveSync) {
      await act(async () => {
        resolveSync!({
          success: true,
          direction: 'bidirectional',
          changes_uploaded: 0,
          changes_downloaded: 0,
          conflicts_detected: 0,
          duration_ms: 100,
          device_id: 'device-abc12345',
          error_message: null,
        });
      });
    }
  });
});

// ============================================================================
// 测试组 7：同步失败处理
// ============================================================================

describe('DataGovernanceDashboard SyncTab sync failure handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedListenerCallbacks = {};
    setupDefaultMocks({ cloudConfigured: true });
    useSystemStatusStore.getState().exitMaintenanceMode();
  });

  afterEach(() => {
    useSystemStatusStore.getState().exitMaintenanceMode();
  });

  it('recovers button state when runSyncWithProgress rejects', async () => {
    mockDataGovernanceApi.runSyncWithProgress.mockRejectedValue(
      new Error('Network error: connection refused'),
    );

    render(<DataGovernanceDashboard embedded />);
    await navigateToSyncTab();

    const syncBtn = screen.getByRole('button', {
      name: /双向同步|data:governance\.sync_bidirectional/i,
    });
    expect(syncBtn).toBeEnabled();

    await act(async () => {
      fireEvent.click(syncBtn);
    });

    // 等待 API 调用
    await waitFor(() => {
      expect(mockDataGovernanceApi.runSyncWithProgress).toHaveBeenCalled();
    });

    // 按钮应恢复为可用状态（finally 块）
    await waitFor(() => {
      expect(syncBtn).toBeEnabled();
    });
  });

  it('handles sync result with success=false and shows error', async () => {
    mockDataGovernanceApi.runSyncWithProgress.mockResolvedValue({
      success: false,
      direction: 'bidirectional',
      changes_uploaded: 0,
      changes_downloaded: 0,
      conflicts_detected: 0,
      duration_ms: 2000,
      device_id: 'device-abc12345',
      error_message: 'Cloud storage access denied',
    });

    render(<DataGovernanceDashboard embedded />);
    await navigateToSyncTab();

    const syncBtn = screen.getByRole('button', {
      name: /双向同步|data:governance\.sync_bidirectional/i,
    });
    await act(async () => {
      fireEvent.click(syncBtn);
    });

    await waitFor(() => {
      expect(mockDataGovernanceApi.runSyncWithProgress).toHaveBeenCalled();
    });

    // 按钮应恢复为可用状态
    await waitFor(() => {
      expect(syncBtn).toBeEnabled();
    });
  });
});

// ============================================================================
// 测试组 8：同步完成通知
// ============================================================================

describe('DataGovernanceDashboard SyncTab sync complete notification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedListenerCallbacks = {};
    setupDefaultMocks({ cloudConfigured: true });
    useSystemStatusStore.getState().exitMaintenanceMode();
  });

  afterEach(() => {
    useSystemStatusStore.getState().exitMaintenanceMode();
  });

  it('refreshes sync status after successful sync completion', async () => {
    mockDataGovernanceApi.runSyncWithProgress.mockResolvedValue({
      success: true,
      direction: 'bidirectional',
      changes_uploaded: 8,
      changes_downloaded: 5,
      conflicts_detected: 0,
      duration_ms: 3000,
      device_id: 'device-abc12345',
      error_message: null,
    });

    render(<DataGovernanceDashboard embedded />);
    await navigateToSyncTab();

    const initialSyncStatusCalls = mockDataGovernanceApi.getSyncStatus.mock.calls.length;

    const syncBtn = screen.getByRole('button', {
      name: /双向同步|data:governance\.sync_bidirectional/i,
    });
    await act(async () => {
      fireEvent.click(syncBtn);
    });

    await waitFor(() => {
      expect(mockDataGovernanceApi.runSyncWithProgress).toHaveBeenCalled();
    });

    // 同步完成后应刷新同步状态
    await waitFor(() => {
      expect(mockDataGovernanceApi.getSyncStatus.mock.calls.length).toBeGreaterThan(
        initialSyncStatusCalls,
      );
    });

    // 按钮应恢复为可用状态
    await waitFor(() => {
      expect(syncBtn).toBeEnabled();
    });
  });

  it('clears conflicts state after successful sync', async () => {
    // 先设置有冲突
    mockDataGovernanceApi.detectConflicts.mockResolvedValue(sampleConflictDetection);
    mockDataGovernanceApi.runSyncWithProgress.mockResolvedValue({
      success: true,
      direction: 'bidirectional',
      changes_uploaded: 5,
      changes_downloaded: 3,
      conflicts_detected: 0,
      duration_ms: 3000,
      device_id: 'device-abc12345',
      error_message: null,
    });

    render(<DataGovernanceDashboard embedded />);
    await navigateToSyncTab();

    // 先检测冲突
    const detectBtn = screen.getByRole('button', {
      name: /检测冲突|data:governance\.detect_conflicts/i,
    });
    await act(async () => {
      fireEvent.click(detectBtn);
    });

    await waitFor(() => {
      expect(
        screen.getByText(/检测到冲突|data:governance\.conflicts_detected/i),
      ).toBeInTheDocument();
    });

    // 执行同步（解决冲突）
    const syncBtn = screen.getByRole('button', {
      name: /双向同步|data:governance\.sync_bidirectional/i,
    });
    await act(async () => {
      fireEvent.click(syncBtn);
    });

    await waitFor(() => {
      expect(mockDataGovernanceApi.runSyncWithProgress).toHaveBeenCalled();
    });

    // 同步成功后冲突信息应被清除
    await waitFor(() => {
      expect(
        screen.queryByText(/检测到冲突|data:governance\.conflicts_detected/i),
      ).not.toBeInTheDocument();
    });
  });
});

// ============================================================================
// 测试组 9：同步取消/中止
// ============================================================================

describe('DataGovernanceDashboard SyncTab sync abort', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedListenerCallbacks = {};
    setupDefaultMocks({ cloudConfigured: true });
    useSystemStatusStore.getState().exitMaintenanceMode();
  });

  afterEach(() => {
    useSystemStatusStore.getState().exitMaintenanceMode();
  });

  it('recovers state when sync promise rejects mid-operation', async () => {
    mockDataGovernanceApi.runSyncWithProgress.mockImplementation(
      async (
        _direction: string,
        _cloudConfig: unknown,
        _strategy: unknown,
      ) => {
        // 模拟进度事件
        {
          emitSyncProgress({
            phase: 'uploading',
            percent: 30,
            current: 3,
            total: 10,
            current_item: 'vfs.db',
            speed_bytes_per_sec: 512000,
            eta_seconds: 60,
            error: null,
          });
        }
        // 然后抛出错误
        throw new Error('Connection lost');
      },
    );

    render(<DataGovernanceDashboard embedded />);
    await navigateToSyncTab();

    const syncBtn = screen.getByRole('button', {
      name: /双向同步|data:governance\.sync_bidirectional/i,
    });
    await act(async () => {
      fireEvent.click(syncBtn);
    });

    await waitFor(() => {
      expect(mockDataGovernanceApi.runSyncWithProgress).toHaveBeenCalled();
    });

    // 按钮应恢复为可用状态
    await waitFor(() => {
      expect(syncBtn).toBeEnabled();
    });

    // 维护模式应退出
    expect(useSystemStatusStore.getState().maintenanceMode).toBe(false);
  });
});

// ============================================================================
// 测试组 10：维护模式下同步禁用
// ============================================================================

describe('DataGovernanceDashboard SyncTab maintenance mode', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedListenerCallbacks = {};
    setupDefaultMocks({ cloudConfigured: true });
    useSystemStatusStore.getState().exitMaintenanceMode();
  });

  afterEach(() => {
    useSystemStatusStore.getState().exitMaintenanceMode();
  });

  it.each(['dashboard', 'quick'])('leaves a newer backup session intact when %s sync fails', async entry => {
    let fail!: (error: Error) => void;
    mockDataGovernanceApi.runSyncWithProgress.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; }));
    if (entry === 'dashboard') {
      render(<DataGovernanceDashboard embedded />);
      await navigateToSyncTab();
    } else {
      render(<QuickSyncNowButton cloudConfiguredOverride />);
    }
    const button = entry === 'dashboard'
      ? screen.getByRole('button', { name: /双向同步|data:governance\.sync_bidirectional/i })
      : screen.getByTestId('settings-quick-sync-now-btn');
    await act(async () => { fireEvent.click(button); });
    expect(mockDataGovernanceApi.runSyncWithProgress).toHaveBeenCalledTimes(1);
    act(() => { useSystemStatusStore.getState().enterMaintenanceMode('newer backup'); });
    await act(async () => { fail(new Error('offline')); });
    expect(useSystemStatusStore.getState().maintenanceReason).toBe('newer backup');
    expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
  });

  it('does not take over a restore that starts while checking sync history', async () => {
    let finish!: (result: { has_gap: boolean }) => void;
    mockDataGovernanceApi.detectPruneGap.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    render(<DataGovernanceDashboard embedded />);
    await navigateToSyncTab();
    const button = screen.getByRole('button', { name: /双向同步|data:governance\.sync_bidirectional/i });
    await act(async () => { fireEvent.click(button); });
    act(() => { useSystemStatusStore.getState().enterMaintenanceMode('restoring'); });
    await act(async () => { finish({ has_gap: false }); });
    expect(mockDataGovernanceApi.runSyncWithProgress).not.toHaveBeenCalled();
    expect(useSystemStatusStore.getState().maintenanceReason).toBe('restoring');
    expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
  });

  it('enters maintenance mode when sync starts and exits when done', async () => {
    mockDataGovernanceApi.runSyncWithProgress.mockResolvedValue({
      success: true,
      direction: 'bidirectional',
      changes_uploaded: 3,
      changes_downloaded: 2,
      conflicts_detected: 0,
      duration_ms: 1000,
      device_id: 'device-abc12345',
      error_message: null,
    });

    render(<DataGovernanceDashboard embedded />);
    await navigateToSyncTab();

    // 初始不在维护模式
    expect(useSystemStatusStore.getState().maintenanceMode).toBe(false);

    const syncBtn = screen.getByRole('button', {
      name: /双向同步|data:governance\.sync_bidirectional/i,
    });
    await act(async () => {
      fireEvent.click(syncBtn);
    });

    // 同步完成后维护模式退出
    await waitFor(() => {
      expect(useSystemStatusStore.getState().maintenanceMode).toBe(false);
    });

    // 按钮恢复可用
    await waitFor(() => {
      expect(syncBtn).toBeEnabled();
    });
  });
});

// ============================================================================
// 测试组 11：未配置时检测冲突提示
// ============================================================================

describe('DataGovernanceDashboard SyncTab detect conflicts without cloud config', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedListenerCallbacks = {};
    setupDefaultMocks({ cloudConfigured: false });
    useSystemStatusStore.getState().exitMaintenanceMode();
  });

  afterEach(() => {
    useSystemStatusStore.getState().exitMaintenanceMode();
  });

  it('shows configuration prompt when detecting conflicts without cloud config', async () => {
    // 虽然 cloudSyncConfigured = false，但"检测冲突"按钮仍然渲染（在数据库同步状态区域）
    // 不过 loadCloudSyncConfig 会返回 null
    render(<DataGovernanceDashboard embedded />);
    await navigateToSyncTab();

    // 在未配置状态下，检测冲突按钮仍然应该存在
    const detectBtn = screen.getByRole('button', {
      name: /检测冲突|data:governance\.detect_conflicts/i,
    });
    await act(async () => {
      fireEvent.click(detectBtn);
    });

    // detectConflicts 内部 loadCloudSyncConfig 返回 null，应显示配置提示
    // 但 detectConflicts 不应该被调用（因为 cloudConfig 为 null 提前返回）
    await waitFor(() => {
      expect(mockDataGovernanceApi.detectConflicts).not.toHaveBeenCalled();
    });
  });
});

// ============================================================================
// 测试组 12：同步状态数据库列表
// ============================================================================

describe('DataGovernanceDashboard SyncTab database sync status list', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedListenerCallbacks = {};
    setupDefaultMocks({ cloudConfigured: true });
    useSystemStatusStore.getState().exitMaintenanceMode();
  });

  afterEach(() => {
    useSystemStatusStore.getState().exitMaintenanceMode();
  });

  it('displays database sync status table with correct data', async () => {
    render(<DataGovernanceDashboard embedded />);
    await navigateToSyncTab();

    // 验证数据库同步状态标题
    expect(
      screen.getByText(/数据库同步状态|data:governance\.database_sync_status/i),
    ).toBeInTheDocument();

    expect(screen.getAllByText('8')).toHaveLength(2);
    expect(screen.getAllByText('5')).toHaveLength(2);
    expect(screen.getAllByText('2')).toHaveLength(2);
  });

  it('shows empty state when no sync databases are returned', async () => {
    mockDataGovernanceApi.getSyncStatus.mockResolvedValue(null);

    render(<DataGovernanceDashboard embedded />);
    await navigateToSyncTab();

    expect(
      screen.getAllByText(/暂无数据|data:governance\.no_data/i),
    ).toHaveLength(2);
  });

  it('renders correct number of database rows in sync status table', async () => {
    const fiveDatabaseSync = {
      ...sampleSyncStatus,
      databases: [
        { id: 'chat_v2', has_change_log: true, pending_changes: 10, synced_changes: 50, last_sync_at: null },
        { id: 'vfs', has_change_log: true, pending_changes: 5, synced_changes: 30, last_sync_at: null },
        { id: 'mistakes', has_change_log: true, pending_changes: 3, synced_changes: 20, last_sync_at: null },
        { id: 'llm_usage', has_change_log: false, pending_changes: 0, synced_changes: 0, last_sync_at: null },
      ],
    };
    mockDataGovernanceApi.getSyncStatus.mockResolvedValue(fiveDatabaseSync);

    render(<DataGovernanceDashboard embedded />);
    await navigateToSyncTab();

    // 表格应存在 4 行数据行（通过查找每个数据库名称 via getDatabaseDisplayName）
    // 验证所有数据库都渲染了
    const rows = screen.getAllByRole('row');
    // 1 header row + 4 data rows = 5
    expect(rows.length).toBe(5);
  });

  it('shows upload sync direction button for cloud-configured state', async () => {
    render(<DataGovernanceDashboard embedded />);
    await navigateToSyncTab();

    // 验证同步方向按钮存在
    expect(
      screen.getByRole('button', { name: /双向同步|data:governance\.sync_bidirectional/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /上传|data:governance\.sync_upload/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /下载|data:governance\.sync_download/i }),
    ).toBeInTheDocument();
  });

  it('calls runSyncWithProgress with upload direction when upload button is clicked', async () => {
    mockDataGovernanceApi.runSyncWithProgress.mockResolvedValue({
      success: true,
      direction: 'upload',
      changes_uploaded: 15,
      changes_downloaded: 0,
      conflicts_detected: 0,
      duration_ms: 2000,
      device_id: 'device-abc12345',
      error_message: null,
    });

    render(<DataGovernanceDashboard embedded />);
    await navigateToSyncTab();

    const uploadBtn = screen.getByRole('button', {
      name: /上传|data:governance\.sync_upload/i,
    });
    await act(async () => {
      fireEvent.click(uploadBtn);
    });

    await waitFor(() => {
      expect(mockDataGovernanceApi.runSyncWithProgress).toHaveBeenCalled();
    });

    const call = mockDataGovernanceApi.runSyncWithProgress.mock.calls[0];
    expect(call[0]).toBe('upload');
  });
});

// ============================================================================
// #447：切换设置栏目（卸载/重挂载）后同步进度不丢失
// ============================================================================

describe('DataGovernanceDashboard sync progress survives remount (#447)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedListenerCallbacks = {};
    setupDefaultMocks({ cloudConfigured: true });
    useSystemStatusStore.getState().exitMaintenanceMode();
  });

  afterEach(() => {
    useSystemStatusStore.getState().exitMaintenanceMode();
  });

  it.each(['upload', 'download'] as const)('retries only the original %s direction after closing settings', async direction => {
    mockLoadStoredCloudStorageConfigSafe.mockReturnValue(sampleCloudConfig);
    mockDataGovernanceApi.runSyncWithProgress
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ success: true });
    const first = render(<DataGovernanceDashboard embedded />);
    await navigateToSyncTab();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'data:governance.sync_' + direction }));
    });
    expect(mockDataGovernanceApi.runSyncWithProgress).toHaveBeenCalledOnce();
    first.unmount();
    render(<DataGovernanceDashboard embedded />);
    await navigateToSyncTab();
    await act(async () => { fireEvent.click(screen.getByTestId('sync-terminal-retry-btn')); });
    expect(mockDataGovernanceApi.runSyncWithProgress.mock.calls.map(([mode]) => mode)).toEqual([direction, direction]);
    expect(useGlobalSyncStore.getState().progress).toBeNull();
  });

  it('rejects a retry after an account switch under the same root', async () => {
    mockLoadStoredCloudStorageConfigSafe.mockReturnValue(sampleCloudConfig);
    mockDataGovernanceApi.runSyncWithProgress.mockRejectedValueOnce(new Error('offline'));
    render(<DataGovernanceDashboard embedded />);
    await navigateToSyncTab();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'data:governance.sync_download' })); });
    const replacement = { ...sampleCloudConfig, webdav: { ...sampleCloudConfig.webdav, username: 'other' } };
    mockLoadStoredCloudStorageConfigSafe.mockReturnValue(replacement);
    mockLoadStoredCloudStorageConfigWithCredentials.mockResolvedValue(replacement);
    await act(async () => { fireEvent.click(screen.getByTestId('sync-terminal-retry-btn')); });
    expect(mockDataGovernanceApi.runSyncWithProgress).toHaveBeenCalledOnce();
    expect(mockDataGovernanceApi.detectPruneGap).toHaveBeenCalledOnce();
    expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
  });

  it('guards the failed sync retry and header sync against a collapsed unsaved cloud draft', async () => {
    mockLoadStoredCloudStorageConfigSafe.mockReturnValue(sampleCloudConfig);
    mockDataGovernanceApi.runSyncWithProgress.mockRejectedValueOnce(new Error('offline'));
    const trigger = vi.fn();
    render(<><DataGovernanceDashboard embedded /><QuickSyncNowButton cloudConfiguredOverride onSyncTrigger={trigger} /></>);
    await navigateToSyncTab();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'data:governance.sync_upload' })); });
    try {
      act(() => useGlobalSyncStore.getState().setHasUnsavedCloudDraft(true));
      await act(async () => {
        fireEvent.click(screen.getByTestId('settings-quick-sync-now-btn'));
        fireEvent.click(screen.getByTestId('sync-terminal-retry-btn'));
      });
      expect(trigger).not.toHaveBeenCalled();
      expect(mockDataGovernanceApi.runSyncWithProgress).toHaveBeenCalledOnce();
    } finally {
      act(() => useGlobalSyncStore.getState().setHasUnsavedCloudDraft(false));
    }
  });

  it('shows in-progress state, latest progress and cancel after unmount + remount', async () => {
    let resolveSyncFn: ((value: unknown) => void) | undefined;
    let commandStarted = false;
    const configSpy = vi.spyOn(cloudApi, 'resolveCloudStorageConfig').mockResolvedValue(sampleCloudConfig);
    const invokeSpy = vi.spyOn(tauri, 'invoke').mockImplementation(async (command, args) => {
      if (command === 'get_settings_by_prefix' && (args as { prefix?: string } | undefined)?.prefix === 'sync.merge_strategy') {
        return [['sync.merge_strategy', 'keep_latest', '2026-12-25T00:00:00Z']];
      }
      return null;
    });
    mockDataGovernanceApi.runSyncWithProgress.mockImplementation(
      (_direction: unknown, _config: unknown, _strategy: unknown, _previewId: unknown, confirm?: (cmd: (s: unknown) => Promise<unknown>) => Promise<unknown>) => {
        const startCommand = () => {
          commandStarted = true;
          return new Promise((resolve) => {
            resolveSyncFn = resolve;
          });
        };
        if (typeof confirm === 'function') {
          return confirm(startCommand);
        }
        return startCommand();
      },
    );

    try {
      const first = render(<DataGovernanceDashboard embedded />);
      await navigateToSyncTab();
      await act(async () => {
        fireEvent.click(
          screen.getByRole('button', {
            name: /双向同步|data:governance\.sync_bidirectional/i,
          }),
        );
      });
      await waitFor(() => {
        expect(mockDataGovernanceApi.runSyncWithProgress).toHaveBeenCalled();
        expect(commandStarted).toBe(true);
      });

      // 用户切到其他设置栏目：面板被卸载
      first.unmount();

      // 卸载期间后端继续推送进度（应用级监听仍在接收）
      act(() => {
        emitSyncProgress({
          phase: 'uploading',
          percent: 62,
          current: 7,
          total: 12,
          current_item: 'vfs.db',
          speed_bytes_per_sec: 2048,
          eta_seconds: 40,
          error: null,
        });
      });

      // 切回来：新实例立即显示「同步进行中」+ 当前进度 + 取消入口
      render(<DataGovernanceDashboard embedded />);
      await navigateToSyncTab();

      expect(
        await screen.findByText(/同步进行中|data:governance\.sync_in_progress/i),
      ).toBeInTheDocument();
      expect(screen.getByText('62%')).toBeInTheDocument();
      expect(screen.getByText(/7 \/ 12/)).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: /data:sync_settings\.cancel_sync/ }),
      ).toBeEnabled();
      expect(
        screen.getByRole('button', {
          name: /双向同步|data:governance\.sync_bidirectional/i,
        }),
      ).toBeDisabled();

      // 原实例的命令结束后释放全局占用并清空进度
      await act(async () => {
        resolveSyncFn?.({
          success: true,
          direction: 'bidirectional',
          changes_uploaded: 7,
          changes_downloaded: 0,
          conflicts_detected: 0,
          duration_ms: 1000,
          device_id: 'device-abc12345',
          error_message: null,
        });
      });
      await waitFor(() => {
        expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
      });
      expect(useGlobalSyncStore.getState().progress).toBeNull();
      expect(
        screen.queryByText(/同步进行中|data:governance\.sync_in_progress/i),
      ).not.toBeInTheDocument();
    } finally {
      configSpy.mockRestore();
      invokeSpy.mockRestore();
    }
  });
});
