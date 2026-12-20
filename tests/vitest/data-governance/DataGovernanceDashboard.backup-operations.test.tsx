/**
 * 数据治理 Dashboard - 备份操作集成测试
 *
 * 覆盖场景：
 * 1. 分层备份选择器交互（选择/取消层级、创建调用参数）
 * 2. 备份进度显示（onProgress、阶段名称、ETA）
 * 3. 备份完成回调处理（onComplete 通知、列表刷新）
 * 4. 备份失败处理（API 错误、按钮恢复）
 */
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, act } from '@testing-library/react';
import * as shellPlatform from '@/ui-kernel/services/shell-platform';
import * as platform from '@/utils/platform';

// ============================================================================
// Mocks
// ============================================================================

/** 捕获 useBackupJobListener 回调，用于在测试中模拟后台事件 */
let capturedListenerCallbacks: {
  onProgress?: (event: unknown) => void;
  onComplete?: (event: unknown) => void;
  onError?: (event: unknown) => void;
  onCancelled?: (event: unknown) => void;
} = {};

const mockStartListening = vi.hoisted(() => vi.fn());
const mockStopListening = vi.hoisted(() => vi.fn());
const mockSaveDialog = vi.hoisted(() => vi.fn());

const mockDataGovernanceApi = vi.hoisted(() => ({
  getMigrationStatus: vi.fn(),
  runHealthCheck: vi.fn(),
  getBackupList: vi.fn(),
  listBackupJobs: vi.fn(),
  listResumableJobs: vi.fn(),
  getMaintenanceStatus: vi.fn(),
  getAutoBackupStatus: vi.fn(),
  listenBackupProgress: vi.fn(),
  getSyncStatus: vi.fn(),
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
  checkDiskSpaceForRestore: vi.fn(),
}));
const mockGetBackupConfig = vi.hoisted(() => vi.fn());
const mockSetBackupConfig = vi.hoisted(() => vi.fn());
const mockTranslate = vi.hoisted(() => (key: string) => key);

vi.mock('@/api/dataGovernance', () => ({
  DataGovernanceApi: mockDataGovernanceApi,
  getBackupConfig: mockGetBackupConfig,
  setBackupConfig: mockSetBackupConfig,
  BACKUP_JOB_PROGRESS_EVENT: 'backup-job-progress',
  isBackupJobTerminal: (status: string) =>
    status === 'completed' || status === 'failed' || status === 'cancelled',
}));

// 保持 key-echo 语义：断言直接匹配 i18n key（与 restore-operations 测试一致）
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

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: vi.fn(),
  save: mockSaveDialog,
}));

vi.mock('@/features/settings/components/MediaCacheSection', () => ({
  MediaCacheSection: () => <div data-testid="media-cache-section">cache-section</div>,
}));

vi.mock('@/utils/tauriApi', () => ({
  TauriAPI: {
    restartApp: vi.fn(),
  },
}));

vi.mock('@/utils/cloudStorageApi', () => ({
  loadStoredCloudStorageConfigSafe: () => null,
  loadStoredCloudStorageConfigWithCredentials: vi.fn().mockResolvedValue(null),
  getCloudPlatformErrorI18nKey: () => undefined,
}));

vi.mock('@/features/settings/components/data-governance/OverviewTab', () => ({
  OverviewTab: () => <div data-testid="overview-tab" />,
}));
vi.mock('@/features/settings/components/data-governance/SyncTab', () => ({
  SyncTab: () => <div data-testid="sync-tab" />,
}));
vi.mock('@/features/settings/components/data-governance/AuditTab', () => ({
  AuditTab: () => <div data-testid="audit-tab" />,
}));
vi.mock('@/features/settings/components/data-governance/ChatSessionArchiveTab', () => ({
  ChatSessionArchiveTab: () => <div data-testid="archive-tab" />,
}));

// ⚠️ 从组件路径直接导入而非 '@/features/settings' barrel：
// barrel 会拉入整个设置树（AboutTab/@/version、ReactMarkdown 等），
// 在 vitest 中导致转换图爆炸并卡死 worker（CI 分片超时的根因之一）。
import { DataGovernanceDashboard } from '@/features/settings/components/DataGovernanceDashboard';

const exportBackupButtonName = /导出备份|data:governance\.export_backup/i;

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

const sampleBackupList = [
  {
    path: '20260207_120000',
    created_at: '2026-02-07T12:00:00Z',
    size: 1536000,
    backup_type: 'full' as const,
    databases: ['vfs', 'chat_v2'],
  },
];

// 文件级默认 mock：外层 beforeEach 先于各 describe 的 beforeEach 执行，
// vi.clearAllMocks 只清调用记录，不会清除这里设置的实现。
beforeEach(() => {
  mockDataGovernanceApi.listBackupJobs.mockResolvedValue([]);
  mockDataGovernanceApi.getAutoBackupStatus.mockResolvedValue({});
  mockDataGovernanceApi.listenBackupProgress.mockResolvedValue(() => undefined);
  mockDataGovernanceApi.getMaintenanceStatus.mockResolvedValue({
    is_in_maintenance_mode: false,
    operation: null,
  });
  mockGetBackupConfig.mockResolvedValue({
    backupDirectory: null,
    autoBackupEnabled: false,
    autoBackupIntervalHours: 24,
    maxBackupCount: null,
  });
});

/** 导航到备份 Tab 的辅助函数 */
async function navigateToBackupTab() {
  const backupTab = await screen.findByRole('tab', {
    name: /^(?:备份|data:governance\.tab_backup)$/i,
  });
  fireEvent.click(backupTab);
  await waitFor(() => {
    expect(mockDataGovernanceApi.getBackupList).toHaveBeenCalled();
  });
}

// ============================================================================
// 测试组 1：分层备份选择器交互
// ============================================================================

describe('DataGovernanceDashboard tiered backup selector', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedListenerCallbacks = {};
    mockDataGovernanceApi.getMigrationStatus.mockResolvedValue(healthyMigrationStatus);
    mockDataGovernanceApi.runHealthCheck.mockResolvedValue(healthyHealthCheck);
    mockDataGovernanceApi.getBackupList.mockResolvedValue([]);
    mockDataGovernanceApi.listResumableJobs.mockResolvedValue([]);
    mockDataGovernanceApi.getSyncStatus.mockResolvedValue(null);
    mockDataGovernanceApi.getAuditLogs.mockResolvedValue({ logs: [], total: 0 });
    mockDataGovernanceApi.checkDiskSpaceForRestore.mockResolvedValue({ has_enough_space: true, available_bytes: 10737418240, required_bytes: 2147483648, backup_size: 1536000 });
    mockSaveDialog.mockResolvedValue('/tmp/deep-student-backup.zip');
  });

  it.each([false, true])('hands mobile ZIP export to the correct picker when WebUI=%s', async (web) => {
    const shell = vi.spyOn(shellPlatform, 'readShellPlatform').mockReturnValue({
      kind: 'mobile',
    } as ReturnType<typeof shellPlatform.readShellPlatform>);
    const isWeb = vi.spyOn(platform, 'isWebUiShell').mockReturnValue(web);
    try {
      mockDataGovernanceApi.backupAndExportZip.mockResolvedValue({ job_id: 'mobile-export' });
      render(<DataGovernanceDashboard embedded />);
      await navigateToBackupTab();
      fireEvent.click(screen.getByRole('button', { name: exportBackupButtonName }));
      await waitFor(() => expect(mockDataGovernanceApi.backupAndExportZip).toHaveBeenCalledTimes(1));
      expect(mockSaveDialog).toHaveBeenCalledTimes(web ? 1 : 0);
      expect(mockDataGovernanceApi.backupAndExportZip.mock.calls[0][0]).toBe(
        web ? '/tmp/deep-student-backup.zip' : ''
      );
    } finally {
      shell.mockRestore();
      isWeb.mockRestore();
    }
  });

  it('opens only one save picker and allows a retry after cancellation', async () => {
    let choose!: (path: string | null) => void;
    mockSaveDialog.mockReturnValueOnce(new Promise(resolve => { choose = resolve; }));
    mockDataGovernanceApi.backupAndExportZip.mockResolvedValue({ job_id: 'retry' });
    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();
    const exportButton = screen.getByRole('button', { name: exportBackupButtonName });
    fireEvent.click(exportButton);
    fireEvent.click(exportButton);
    await act(async () => { choose(null); });
    expect(mockSaveDialog).toHaveBeenCalledTimes(1);
    expect(mockDataGovernanceApi.backupAndExportZip).not.toHaveBeenCalled();
    expect(exportButton).toBeEnabled();
    await act(async () => { fireEvent.click(exportButton); });
    expect(mockDataGovernanceApi.backupAndExportZip).toHaveBeenCalledTimes(1);
    expect(mockStartListening).toHaveBeenCalledWith('retry');
  });

  it('discards a save path returned after leaving the dashboard', async () => {
    let choose!: (path: string) => void;
    mockSaveDialog.mockReturnValueOnce(new Promise(resolve => { choose = resolve; }));
    const { unmount } = render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();
    fireEvent.click(screen.getByRole('button', { name: exportBackupButtonName }));
    unmount();
    await act(async () => { choose('/tmp/stale.zip'); });
    expect(mockDataGovernanceApi.backupAndExportZip).not.toHaveBeenCalled();
  });

  it('keeps the reattached job when the save picker returns after reconnect', async () => {
    let choose!: (path: string) => void;
    let jobs!: (list: unknown[]) => void;
    mockSaveDialog.mockReturnValueOnce(new Promise(resolve => { choose = resolve; }));
    mockDataGovernanceApi.listBackupJobs.mockReturnValueOnce(new Promise(resolve => { jobs = resolve; }));
    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();
    fireEvent.click(screen.getByRole('button', { name: exportBackupButtonName }));
    await act(async () => { jobs([{ job_id: 'current', kind: 'export', status: 'running', progress: 32, phase: 'writing' }]); });
    expect(mockStartListening).toHaveBeenCalledWith('current');
    await act(async () => { choose('/tmp/stale.zip'); });
    expect(mockDataGovernanceApi.backupAndExportZip).not.toHaveBeenCalled();
    expect(screen.getByTestId('active-backup-progress-panel')).toHaveTextContent('32%');
  });

  it('does not resurrect stale backup and resume entries after switching tabs', async () => {
    let list!: (items: unknown[]) => void;
    let resumable!: (items: unknown[]) => void;
    mockDataGovernanceApi.getBackupList.mockReturnValueOnce(new Promise(resolve => { list = resolve; }));
    mockDataGovernanceApi.listResumableJobs.mockReturnValueOnce(new Promise(resolve => { resumable = resolve; }));
    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();
    fireEvent.click(screen.getByRole('tab', { name: 'data:governance.tab_overview' }));
    await navigateToBackupTab();
    expect(mockDataGovernanceApi.getBackupList).toHaveBeenCalledTimes(2);
    await act(async () => {
      list(sampleBackupList);
      resumable([{ job_id: 'expired', kind: 'export', progress: 45, phase: 'writing' }]);
    });
    expect(screen.queryAllByTitle('data:governance.verify')).toHaveLength(0);
    expect(screen.queryByText('data:governance.resumable_jobs_title')).not.toBeInTheDocument();
  });

  it('renders tiered backup options after enabling tiered export', async () => {
    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();

    const tieredToggle = screen.getByRole('checkbox', {
      name: /使用分层备份|data:governance\.use_tiered_backup/i,
    });
    fireEvent.click(tieredToggle);

    expect(screen.getByText(/核心数据|settings:data_governance\.backup_tiers\.core_label/i)).toBeInTheDocument();
    expect(screen.getByText(/重要数据|settings:data_governance\.backup_tiers\.important_label/i)).toBeInTheDocument();
    expect(screen.getByText(/可重建数据|settings:data_governance\.backup_tiers\.rebuildable_label/i)).toBeInTheDocument();

    const exportBtn = screen.getByRole('button', {
      name: /导出备份|data:governance\.export_backup/i,
    });
    expect(exportBtn).toBeEnabled();
  });

  it('clicking "导出备份" with tiered mode calls backupAndExportZip with default core+important tiers and assets', async () => {
    mockDataGovernanceApi.backupAndExportZip.mockResolvedValue({
      job_id: 'tiered-job-001',
      kind: 'export',
      status: 'queued',
      message: 'started',
    });

    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();

    fireEvent.click(screen.getByRole('checkbox', {
      name: /使用分层备份|data:governance\.use_tiered_backup/i,
    }));

    const exportBtn = screen.getByRole('button', {
      name: /导出备份|data:governance\.export_backup/i,
    });

    await act(async () => {
      fireEvent.click(exportBtn);
    });

    await waitFor(() => {
      expect(mockDataGovernanceApi.backupAndExportZip).toHaveBeenCalledTimes(1);
    });

    const callArgs = mockDataGovernanceApi.backupAndExportZip.mock.calls[0];
    expect(callArgs[3]).toBe(true);
    // R04-backup-defaults：默认 core + important，保证默认导出覆盖 vfs_blobs
    expect(callArgs[4]).toEqual(expect.arrayContaining(['core', 'important']));
    expect(callArgs[4]).toHaveLength(2);
    // includeAssets 默认 true（important 层的 vfs_blobs 等资产目录默认纳入）
    expect(callArgs[5]).toBe(true);
  });

  it('toggling tier checkboxes changes selection state', async () => {
    mockDataGovernanceApi.backupAndExportZip.mockResolvedValue({
      job_id: 'tiered-job-002',
      kind: 'export',
      status: 'queued',
      message: 'started',
    });

    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();

    fireEvent.click(screen.getByRole('checkbox', {
      name: /使用分层备份|data:governance\.use_tiered_backup/i,
    }));

    // 找到 rebuildable 层级的可点击区域（core + important 已默认选中）
    const rebuildableTier = screen.getByText(
      /可重建数据|settings:data_governance\.backup_tiers\.rebuildable_label/i,
    );

    // 追加勾选 rebuildable 层级
    fireEvent.click(rebuildableTier.closest('[class*="cursor-pointer"]')!);

    const exportBtn = screen.getByRole('button', { name: exportBackupButtonName });

    await act(async () => {
      fireEvent.click(exportBtn);
    });

    await waitFor(() => {
      expect(mockDataGovernanceApi.backupAndExportZip).toHaveBeenCalledTimes(1);
    });

    const callArgs = mockDataGovernanceApi.backupAndExportZip.mock.calls[0];
    const tiers = callArgs[4] as string[];
    // 应包含 core + important（默认）+ rebuildable（新勾选）
    expect(tiers).toContain('core');
    expect(tiers).toContain('important');
    expect(tiers).toContain('rebuildable');
    expect(tiers).toHaveLength(3);
  });

  it('deselecting core tier and creating backup sends correct tiers', async () => {
    mockDataGovernanceApi.backupAndExportZip.mockResolvedValue({
      job_id: 'tiered-job-003',
      kind: 'export',
      status: 'queued',
      message: 'started',
    });

    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();

    fireEvent.click(screen.getByRole('checkbox', {
      name: /使用分层备份|data:governance\.use_tiered_backup/i,
    }));

    // 取消 core 层级选择（important 仍保持默认选中）
    const coreTier = screen.getByText(
      /核心数据|settings:data_governance\.backup_tiers\.core_label/i,
    );
    fireEvent.click(coreTier.closest('[class*="cursor-pointer"]')!);

    const exportBtn = screen.getByRole('button', { name: exportBackupButtonName });

    await act(async () => {
      fireEvent.click(exportBtn);
    });

    await waitFor(() => {
      expect(mockDataGovernanceApi.backupAndExportZip).toHaveBeenCalledTimes(1);
    });

    const tiers = mockDataGovernanceApi.backupAndExportZip.mock.calls[0][4] as string[];
    // core 被取消，只包含 important
    expect(tiers).not.toContain('core');
    expect(tiers).toContain('important');
    expect(tiers).toHaveLength(1);
  });

  it('does not export when tiered mode has no tiers selected', async () => {
    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();

    fireEvent.click(screen.getByRole('checkbox', {
      name: /使用分层备份|data:governance\.use_tiered_backup/i,
    }));

    // 取消默认选中的 core 与 important 层级
    const coreTier = screen.getByText(
      /核心数据|settings:data_governance\.backup_tiers\.core_label/i,
    );
    fireEvent.click(coreTier.closest('[class*="cursor-pointer"]')!);
    const importantTier = screen.getByText(
      /settings:data_governance\.backup_tiers\.important_label/i,
    );
    fireEvent.click(importantTier.closest('[class*="cursor-pointer"]')!);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: exportBackupButtonName }));
    });

    expect(mockDataGovernanceApi.backupAndExportZip).not.toHaveBeenCalled();
  });

  // ==========================================================================
  // R04-backup-defaults：vfs_blobs 覆盖警告
  // ==========================================================================

  const vfsBlobsWarningPattern = /data:governance\.tiered_backup_vfs_blobs_missing_warning/i;

  it('hides the vfs_blobs coverage warning with default tiers (core+important) and assets on', async () => {
    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();

    fireEvent.click(screen.getByRole('checkbox', {
      name: /data:governance\.use_tiered_backup/i,
    }));

    // 默认 core+important + 包含资产 → 覆盖 vfs_blobs，无警告
    expect(screen.queryByText(vfsBlobsWarningPattern)).not.toBeInTheDocument();
    // R02 的部分归档诚实提示保持展示
    expect(screen.getByText(/data:governance\.tiered_backup_honest_note/i)).toBeInTheDocument();
  });

  it('uses the actual asset selection to determine vfs_blobs coverage independently of database tiers', async () => {
    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();
    fireEvent.click(screen.getByRole('checkbox', { name: /data:governance\.use_tiered_backup/i }));
    fireEvent.click(screen.getByRole('checkbox', { name: /important_label/ }));
    expect(screen.queryByText(vfsBlobsWarningPattern)).not.toBeInTheDocument();
    const originalFiles = screen.getByRole('checkbox', { name: /asset_types.vfs_blobs/ });
    expect(originalFiles).toBeChecked();
    fireEvent.click(originalFiles);
    expect(screen.getByText(vfsBlobsWarningPattern)).toBeInTheDocument();
    fireEvent.click(originalFiles);
    expect(screen.queryByText(vfsBlobsWarningPattern)).not.toBeInTheDocument();
  });

  it('distinguishes fixed snapshot contents, ZIP exclusions and disabled assets', async () => {
    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();
    fireEvent.click(screen.getByRole('checkbox', { name: /use_tiered_backup/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /core_label/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /important_label/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /rebuildable_label/ }));
    fireEvent.click(screen.getByRole('switch', { name: /include_assets/ }));
    expect(screen.getByText(/tiered_backup_assets_disabled_warning/)).toBeInTheDocument();
    expect(screen.queryByText(/tiered_backup_select_originals/)).not.toBeInTheDocument();
    expect(screen.getByText(/tiered_backup_fixed_items/)).toBeInTheDocument();
    expect(screen.getByText(/tiered_backup_local_only/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: /add_to_backup_list/ }));
    expect(screen.queryByText(/tiered_backup_local_only/)).not.toBeInTheDocument();
  });

  it('does not convert an empty asset selection into all assets on export', async () => {
    mockDataGovernanceApi.backupAndExportZip.mockResolvedValue({ job_id: 'db-only', kind: 'export', status: 'queued' });
    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();
    fireEvent.click(screen.getByRole('checkbox', { name: /use_tiered_backup/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /all_asset_types/ }));
    fireEvent.click(screen.getByRole('button', { name: exportBackupButtonName }));
    await waitFor(() => expect(mockDataGovernanceApi.backupAndExportZip).toHaveBeenCalled());
    expect(mockDataGovernanceApi.backupAndExportZip.mock.calls[0][5]).toBe(false);
  });

  it('rolls back an unsaved schedule and lets the user retry the same change', async () => {
    mockSetBackupConfig.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined);
    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();
    const toggle = await screen.findByRole('switch', { name: /governance.auto_backup$/ });
    fireEvent.click(toggle);
    expect(toggle).toBeChecked();
    await screen.findByText(/backup_config_reverted/);
    expect(toggle).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: /common:actions.retry/ }));
    await waitFor(() => expect(toggle).toBeChecked());
    expect(mockSetBackupConfig.mock.calls[1][0]).toEqual(mockSetBackupConfig.mock.calls[0][0]);
  });

  it('shows the vfs_blobs warning when include-assets is switched off', async () => {
    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();

    fireEvent.click(screen.getByRole('checkbox', {
      name: /data:governance\.use_tiered_backup/i,
    }));

    // 关闭“包含资产文件”开关
    const includeAssetsSwitch = screen.getByRole('switch', {
      name: /data:governance\.include_assets/i,
    });
    fireEvent.click(includeAssetsSwitch);

    expect(screen.getByText(vfsBlobsWarningPattern)).toBeInTheDocument();
  });
});

// ============================================================================
// 测试组 2：备份进度显示
// ============================================================================

describe('DataGovernanceDashboard backup progress display', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedListenerCallbacks = {};
    mockDataGovernanceApi.getMigrationStatus.mockResolvedValue(healthyMigrationStatus);
    mockDataGovernanceApi.runHealthCheck.mockResolvedValue(healthyHealthCheck);
    mockDataGovernanceApi.getBackupList.mockResolvedValue(sampleBackupList);
    mockDataGovernanceApi.listResumableJobs.mockResolvedValue([]);
    mockDataGovernanceApi.getSyncStatus.mockResolvedValue(null);
    mockDataGovernanceApi.getAuditLogs.mockResolvedValue({ logs: [], total: 0 });
    mockDataGovernanceApi.checkDiskSpaceForRestore.mockResolvedValue({ has_enough_space: true, available_bytes: 10737418240, required_bytes: 2147483648, backup_size: 1536000 });
    mockSaveDialog.mockResolvedValue('/tmp/deep-student-backup.zip');
  });

  it('shows progress bar with percentage and phase when backup is running', async () => {
    mockDataGovernanceApi.backupAndExportZip.mockResolvedValue({
      job_id: 'progress-job-001',
      kind: 'export',
      status: 'queued',
      message: 'started',
    });

    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();

    const createBtn = screen.getByRole('button', { name: exportBackupButtonName });
    await act(async () => {
      fireEvent.click(createBtn);
    });

    await waitFor(() => {
      expect(mockDataGovernanceApi.backupAndExportZip).toHaveBeenCalled();
    });

    // 模拟 onProgress 回调（通过捕获的回调）
    expect(capturedListenerCallbacks.onProgress).toBeDefined();

    await act(async () => {
      capturedListenerCallbacks.onProgress!({
        job_id: 'progress-job-001',
        kind: 'export',
        status: 'running',
        phase: 'Backing up databases',
        progress: 45,
        message: 'Processing chat_v2.db',
        processed_items: 2,
        total_items: 4,
        eta_seconds: 30,
        cancellable: true,
        created_at: '2026-02-07T12:00:00Z',
      });
    });

    // 验证进度百分比显示
    expect(screen.getByText('45%')).toBeInTheDocument();
    // 验证阶段名称显示
    expect(screen.getByText('Backing up databases')).toBeInTheDocument();
    // 验证进度项计数
    expect(screen.getByText(/2 \/ 4/)).toBeInTheDocument();
    // 验证进度消息
    expect(screen.getByText(/Processing chat_v2\.db/)).toBeInTheDocument();
  });

  it('shows ETA when eta_seconds is available', async () => {
    mockDataGovernanceApi.backupAndExportZip.mockResolvedValue({
      job_id: 'progress-eta-001',
      kind: 'export',
      status: 'queued',
      message: 'started',
    });

    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();

    const createBtn = screen.getByRole('button', { name: exportBackupButtonName });
    await act(async () => {
      fireEvent.click(createBtn);
    });

    await waitFor(() => {
      expect(mockDataGovernanceApi.backupAndExportZip).toHaveBeenCalled();
    });

    await act(async () => {
      capturedListenerCallbacks.onProgress!({
        job_id: 'progress-eta-001',
        kind: 'export',
        status: 'running',
        phase: 'Compressing',
        progress: 60,
        processed_items: 3,
        total_items: 5,
        eta_seconds: 120,
        cancellable: true,
        created_at: '2026-02-07T12:00:00Z',
      });
    });

    // ETA 应该显示（formatDuration(120*1000) = "2.0min"）
    // 组件渲染: {formatDuration(backupProgress.eta_seconds * 1000)}
    await waitFor(() => {
      expect(screen.getByText(/预计剩余|data:governance\.eta/)).toBeInTheDocument();
    });
  });

  it('clears progress and shows success notification on onComplete', async () => {
    mockDataGovernanceApi.backupAndExportZip.mockResolvedValue({
      job_id: 'complete-job-001',
      kind: 'export',
      status: 'queued',
      message: 'started',
    });
    // 完成后刷新备份列表
    mockDataGovernanceApi.getBackupList.mockResolvedValue([
      ...sampleBackupList,
      {
        path: '20260207_130000',
        created_at: '2026-02-07T13:00:00Z',
        size: 2048000,
        backup_type: 'full' as const,
        databases: ['vfs', 'chat_v2', 'mistakes'],
      },
    ]);

    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();

    const createBtn = screen.getByRole('button', { name: exportBackupButtonName });
    await act(async () => {
      fireEvent.click(createBtn);
    });

    await waitFor(() => {
      expect(mockDataGovernanceApi.backupAndExportZip).toHaveBeenCalled();
    });

    // 先模拟进度
    await act(async () => {
      capturedListenerCallbacks.onProgress!({
        job_id: 'complete-job-001',
        kind: 'export',
        status: 'running',
        phase: 'Finalizing',
        progress: 99,
        processed_items: 4,
        total_items: 4,
        cancellable: false,
        created_at: '2026-02-07T12:00:00Z',
      });
    });

    // 确认进度区域可见
    expect(screen.getByText('99%')).toBeInTheDocument();

    // 触发 onComplete
    await act(async () => {
      capturedListenerCallbacks.onComplete!({
        job_id: 'complete-job-001',
        kind: 'export',
        status: 'completed',
        phase: 'done',
        progress: 100,
        processed_items: 4,
        total_items: 4,
        cancellable: false,
        created_at: '2026-02-07T12:00:00Z',
        result: { success: true, requires_restart: false },
      });
    });

    // 完成后按钮应恢复可用（isBackupRunning = false）
    await waitFor(() => {
      expect(
        screen.getByRole('button', {
          name: exportBackupButtonName,
        }),
      ).toBeEnabled();
    });

    // 备份列表应被刷新（getBackupList 被再次调用）
    await waitFor(() => {
      // 初始加载 1 次 + 完成后刷新至少 1 次
      expect(mockDataGovernanceApi.getBackupList.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
  });

  it('shows correct operation text for tiered backup in progress', async () => {
    mockDataGovernanceApi.backupAndExportZip.mockResolvedValue({
      job_id: 'tiered-progress-001',
      kind: 'export',
      status: 'queued',
      message: 'started',
    });

    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();

    fireEvent.click(screen.getByRole('checkbox', {
      name: /使用分层备份|data:governance\.use_tiered_backup/i,
    }));

    const createTieredBtn = screen.getByRole('button', { name: exportBackupButtonName });
    await act(async () => {
      fireEvent.click(createTieredBtn);
    });

    await waitFor(() => {
      expect(mockDataGovernanceApi.backupAndExportZip).toHaveBeenCalled();
    });

    // 模拟进度
    await act(async () => {
      capturedListenerCallbacks.onProgress!({
        job_id: 'tiered-progress-001',
        kind: 'export',
        status: 'running',
        phase: 'Copying core databases',
        progress: 30,
        processed_items: 1,
        total_items: 3,
        cancellable: true,
        created_at: '2026-02-07T12:00:00Z',
      });
    });

    // 备份进行中提示应可见（默认非 zip_export/zip_import/restore 都走"备份进行中"分支）
    expect(
      screen.getByText(/备份进行中|data:governance\.backup_in_progress/i),
    ).toBeInTheDocument();
    expect(screen.getByText('30%')).toBeInTheDocument();
  });
});

// ============================================================================
// 测试组 3：备份失败处理
// ============================================================================

describe('DataGovernanceDashboard backup failure handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedListenerCallbacks = {};
    mockDataGovernanceApi.getMigrationStatus.mockResolvedValue(healthyMigrationStatus);
    mockDataGovernanceApi.runHealthCheck.mockResolvedValue(healthyHealthCheck);
    mockDataGovernanceApi.getBackupList.mockResolvedValue(sampleBackupList);
    mockDataGovernanceApi.listResumableJobs.mockResolvedValue([]);
    mockDataGovernanceApi.getSyncStatus.mockResolvedValue(null);
    mockDataGovernanceApi.getAuditLogs.mockResolvedValue({ logs: [], total: 0 });
    mockDataGovernanceApi.checkDiskSpaceForRestore.mockResolvedValue({ has_enough_space: true, available_bytes: 10737418240, required_bytes: 2147483648, backup_size: 1536000 });
    mockSaveDialog.mockResolvedValue('/tmp/deep-student-backup.zip');
  });

  it('recovers button state when backupAndExportZip API rejects', async () => {
    mockDataGovernanceApi.backupAndExportZip.mockRejectedValue(new Error('Disk full'));

    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();

    const createBtn = screen.getByRole('button', { name: exportBackupButtonName });
    expect(createBtn).toBeEnabled();

    await act(async () => {
      fireEvent.click(createBtn);
    });

    await waitFor(() => {
      expect(mockDataGovernanceApi.backupAndExportZip).toHaveBeenCalled();
    });

    // 按钮应恢复为可用状态
    await waitFor(() => {
      expect(createBtn).toBeEnabled();
    });
  });

  it('recovers button state when tiered backup export rejects', async () => {
    mockDataGovernanceApi.backupAndExportZip.mockRejectedValue(
      new Error('Permission denied'),
    );

    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();

    fireEvent.click(screen.getByRole('checkbox', {
      name: /使用分层备份|data:governance\.use_tiered_backup/i,
    }));

    const createTieredBtn = screen.getByRole('button', { name: exportBackupButtonName });
    expect(createTieredBtn).toBeEnabled();

    await act(async () => {
      fireEvent.click(createTieredBtn);
    });

    await waitFor(() => {
      expect(mockDataGovernanceApi.backupAndExportZip).toHaveBeenCalled();
    });

    // 按钮应恢复为可用状态
    await waitFor(() => {
      expect(createTieredBtn).toBeEnabled();
    });
  });

  it('handles onError callback from backup job listener', async () => {
    mockDataGovernanceApi.backupAndExportZip.mockResolvedValue({
      job_id: 'fail-job-001',
      kind: 'export',
      status: 'queued',
      message: 'started',
    });

    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();

    const createBtn = screen.getByRole('button', { name: exportBackupButtonName });
    await act(async () => {
      fireEvent.click(createBtn);
    });

    await waitFor(() => {
      expect(mockDataGovernanceApi.backupAndExportZip).toHaveBeenCalled();
    });

    // 模拟 onError 回调
    expect(capturedListenerCallbacks.onError).toBeDefined();

    await act(async () => {
      capturedListenerCallbacks.onError!({
        job_id: 'fail-job-001',
        kind: 'export',
        status: 'failed',
        phase: 'failed',
        progress: 50,
        processed_items: 2,
        total_items: 4,
        cancellable: false,
        created_at: '2026-02-07T12:00:00Z',
        result: {
          success: false,
          error: 'Database write failed: disk full',
          requires_restart: false,
        },
        message: 'Backup failed at database copy phase',
      });
    });

    // 按钮应恢复为可用状态
    await waitFor(() => {
      expect(createBtn).toBeEnabled();
    });
  });

  it('handles onCancelled callback from backup job listener', async () => {
    mockDataGovernanceApi.backupAndExportZip.mockResolvedValue({
      job_id: 'cancel-job-001',
      kind: 'export',
      status: 'queued',
      message: 'started',
    });

    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();

    const createBtn = screen.getByRole('button', { name: exportBackupButtonName });
    await act(async () => {
      fireEvent.click(createBtn);
    });

    await waitFor(() => {
      expect(mockDataGovernanceApi.backupAndExportZip).toHaveBeenCalled();
    });

    // 模拟 onCancelled 回调
    expect(capturedListenerCallbacks.onCancelled).toBeDefined();

    await act(async () => {
      capturedListenerCallbacks.onCancelled!({
        job_id: 'cancel-job-001',
        kind: 'export',
        status: 'cancelled',
        phase: 'cancelled',
        progress: 30,
        processed_items: 1,
        total_items: 4,
        cancellable: false,
        created_at: '2026-02-07T12:00:00Z',
      });
    });

    // 按钮应恢复为可用状态
    await waitFor(() => {
      expect(createBtn).toBeEnabled();
    });
  });

  it('cancel button calls cancelBackup API when backup is running', async () => {
    mockDataGovernanceApi.backupAndExportZip.mockResolvedValue({
      job_id: 'cancel-test-001',
      kind: 'export',
      status: 'queued',
      message: 'started',
    });
    mockDataGovernanceApi.cancelBackup.mockResolvedValue(true);

    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();

    // 开始备份
    const createBtn = screen.getByRole('button', { name: exportBackupButtonName });
    await act(async () => {
      fireEvent.click(createBtn);
    });

    await waitFor(() => {
      expect(mockDataGovernanceApi.backupAndExportZip).toHaveBeenCalled();
    });

    // 模拟运行中的进度（含 cancellable: true）
    await act(async () => {
      capturedListenerCallbacks.onProgress!({
        job_id: 'cancel-test-001',
        kind: 'export',
        status: 'running',
        phase: 'Backing up',
        progress: 50,
        processed_items: 2,
        total_items: 4,
        cancellable: true,
        created_at: '2026-02-07T12:00:00Z',
      });
    });

    // 取消按钮应出现
    const cancelBtn = screen.getByRole('button', {
      name: /取消|common:cancel/i,
    });
    expect(cancelBtn).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(cancelBtn);
    });

    // cancelBackup API 应被调用
    await waitFor(() => {
      expect(mockDataGovernanceApi.cancelBackup).toHaveBeenCalledWith('cancel-test-001');
    });
  });
});

// ============================================================================
// 测试组 4：备份按钮在运行中被禁用
// ============================================================================

describe('DataGovernanceDashboard backup buttons disabled while running', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedListenerCallbacks = {};
    mockDataGovernanceApi.getMigrationStatus.mockResolvedValue(healthyMigrationStatus);
    mockDataGovernanceApi.runHealthCheck.mockResolvedValue(healthyHealthCheck);
    mockDataGovernanceApi.getBackupList.mockResolvedValue(sampleBackupList);
    mockDataGovernanceApi.listResumableJobs.mockResolvedValue([]);
    mockDataGovernanceApi.getSyncStatus.mockResolvedValue(null);
    mockDataGovernanceApi.getAuditLogs.mockResolvedValue({ logs: [], total: 0 });
    mockDataGovernanceApi.checkDiskSpaceForRestore.mockResolvedValue({ has_enough_space: true, available_bytes: 10737418240, required_bytes: 2147483648, backup_size: 1536000 });
    mockSaveDialog.mockResolvedValue('/tmp/deep-student-backup.zip');
  });

  it('disables backup buttons while a backup job is running', async () => {
    mockDataGovernanceApi.backupAndExportZip.mockResolvedValue({
      job_id: 'running-job-001',
      kind: 'export',
      status: 'queued',
      message: 'started',
    });

    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();

    const fullBackupBtn = screen.getByRole('button', { name: exportBackupButtonName });

    // 开始备份
    await act(async () => {
      fireEvent.click(fullBackupBtn);
    });

    await waitFor(() => {
      expect(mockDataGovernanceApi.backupAndExportZip).toHaveBeenCalled();
    });

    // 模拟运行中
    await act(async () => {
      capturedListenerCallbacks.onProgress!({
        job_id: 'running-job-001',
        kind: 'export',
        status: 'running',
        phase: 'Running',
        progress: 10,
        processed_items: 1,
        total_items: 4,
        cancellable: true,
        created_at: '2026-02-07T12:00:00Z',
      });
    });

    // 导出按钮和分层开关都应被禁用
    expect(fullBackupBtn).toBeDisabled();
    expect(
      screen.getByRole('checkbox', {
        name: /使用分层备份|data:governance\.use_tiered_backup/i,
      }),
    ).toBeDisabled();

    // 导入按钮也应被禁用
    expect(
      screen.getByRole('button', {
        name: /导入|data:governance\.import_button/i,
      }),
    ).toBeDisabled();
  });
});
