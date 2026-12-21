/**
 * 数据治理 Dashboard - 备份配置功能测试
 *
 * 覆盖场景：
 * 1. 备份设置面板渲染（默认展示）
 * 2. 自动备份开关切换
 * 3. 备份间隔选择
 * 4. 最大备份数设置
 * 5. 精简备份模式已移除的守护（自动备份始终全量）
 * 6. 配置保存失败处理
 * 7. 配置加载失败处理
 * 8. 加载状态显示
 * 9. 保存中状态指示器
 * 10. 自动备份关闭时隐藏间隔选择器
 * 11. 最大备份数边界值处理
 * 12. 进入页面后自动加载配置
 */
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within, act } from '@testing-library/react';

// ============================================================================
// Mocks
// ============================================================================

const mockGetBackupConfig = vi.hoisted(() => vi.fn());
const mockSetBackupConfig = vi.hoisted(() => vi.fn());
const mockTranslate = vi.hoisted(() => (key: string) => key);

const mockDataGovernanceApi = vi.hoisted(() => ({
  getAutoBackupStatus: vi.fn(),
  listenBackupProgress: vi.fn(),
  isBackupJobTerminal: (status: string) => ['failed', 'completed', 'cancelled'].includes(status),
  getMigrationStatus: vi.fn(),
  runHealthCheck: vi.fn(),
  getBackupList: vi.fn(),
  listBackupJobs: vi.fn(),
  listResumableJobs: vi.fn(),
  getMaintenanceStatus: vi.fn(),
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

const mockStartListening = vi.hoisted(() => vi.fn());
const mockStopListening = vi.hoisted(() => vi.fn());

vi.mock('@/api/dataGovernance', () => ({
  DataGovernanceApi: mockDataGovernanceApi,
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

vi.mock('@/utils/cloudStorageApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/cloudStorageApi')>()),
  loadStoredCloudStorageConfigSafe: () => null,
  loadStoredCloudStorageConfigWithCredentials: vi.fn().mockResolvedValue(null),
  getCloudPlatformErrorI18nKey: () => undefined,
}));

vi.mock('@/hooks/useBackupJobListener', () => ({
  useBackupJobListener: () => ({
    startListening: mockStartListening,
    stopListening: mockStopListening,
  }),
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

const defaultBackupConfig = {
  backupDirectory: null,
  autoBackupEnabled: false,
  autoBackupIntervalHours: 24,
  maxBackupCount: null,
  slimBackup: false,
};

beforeEach(() => {
  mockDataGovernanceApi.getAutoBackupStatus.mockResolvedValue({ lastAttemptAt: null, lastSuccessAt: null });
  mockDataGovernanceApi.listenBackupProgress.mockResolvedValue(() => undefined);
  mockDataGovernanceApi.listBackupJobs.mockResolvedValue([]);
  mockDataGovernanceApi.getMaintenanceStatus.mockResolvedValue({
    is_in_maintenance_mode: false,
    operation: null,
  });
});

const enabledAutoBackupConfig = {
  backupDirectory: null,
  autoBackupEnabled: true,
  autoBackupIntervalHours: 12,
  maxBackupCount: 10,
  slimBackup: false,
};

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

/** 兼容旧流程：设置区改为默认展示后，此函数保留为无操作兼容 */
async function expandSettingsPanel() {
  const settingsBtn = screen.queryByRole('button', {
    name: /备份设置|data:governance\.backup_settings/i,
  });
  if (settingsBtn) {
    await act(async () => {
      fireEvent.click(settingsBtn);
    });
  }
}

/** 配置加载完成的哨兵：自动备份标签仅在 backupConfig 就绪后渲染 */
const autoBackupLabel = /^(?:自动备份|data:governance\.auto_backup)$/i;

/**
 * 定位自动备份开关：按标签所在行作用域查找，
 * 避免依赖全局 switch 顺序（导出区还有 includeAssets 开关）。
 */
function getAutoBackupSwitch() {
  const row = screen.getByText(autoBackupLabel).closest('div.justify-between');
  if (!row) throw new Error('auto backup row not found');
  return within(row as HTMLElement).getByRole('switch');
}

// ============================================================================
// 测试组 1：备份设置面板渲染
// ============================================================================

describe('DataGovernanceDashboard backup settings panel rendering', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetBackupConfig.mockResolvedValue(defaultBackupConfig);
    mockDataGovernanceApi.getMigrationStatus.mockResolvedValue(healthyMigrationStatus);
    mockDataGovernanceApi.runHealthCheck.mockResolvedValue(healthyHealthCheck);
    mockDataGovernanceApi.getBackupList.mockResolvedValue([]);
    mockDataGovernanceApi.listResumableJobs.mockResolvedValue([]);
    mockDataGovernanceApi.getSyncStatus.mockResolvedValue(null);
    mockDataGovernanceApi.getAuditLogs.mockResolvedValue({ logs: [], total: 0 });
    mockDataGovernanceApi.checkDiskSpaceForRestore.mockResolvedValue({
      has_enough_space: true,
      available_bytes: 10737418240,
      required_bytes: 2147483648,
      backup_size: 1536000,
    });
  });

  it('renders backup settings panel by default and auto-loads config', async () => {
    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();

    // 备份设置标题可见（非折叠按钮）
    expect(
      screen.getByText(/备份设置$|data:governance\.backup_settings$/i),
    ).toBeInTheDocument();

    // 进入页面后会自动加载配置
    await waitFor(() => {
      expect(mockGetBackupConfig).toHaveBeenCalledTimes(1);
    });
    expect(mockDataGovernanceApi.getAutoBackupStatus).not.toHaveBeenCalled();
  });

  it('distinguishes failed and successful automatic jobs while the panel is open', async () => {
    mockGetBackupConfig.mockResolvedValue(enabledAutoBackupConfig);
    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();
    expect(await screen.findByText('data:governance.auto_status_waiting')).toBeInTheDocument();
    const onProgress = mockDataGovernanceApi.listenBackupProgress.mock.calls.at(-1)![1];
    mockDataGovernanceApi.getAutoBackupStatus.mockResolvedValueOnce({
      lastError: 'destination not mounted', lastAttemptAt: '2026-12-19T12:00:00Z', nextDueAt: '2026-12-19T13:00:00Z',
    });
    act(() => onProgress({ kind: 'export', status: 'failed' }));
    expect(await screen.findByText('data:governance.auto_status_failed')).toBeInTheDocument();
    expect(screen.queryByText('data:governance.auto_status_success')).not.toBeInTheDocument();
    expect(screen.getByText(/destination not mounted/)).toBeInTheDocument();
    const before = mockDataGovernanceApi.getBackupList.mock.calls.length;
    mockDataGovernanceApi.getAutoBackupStatus.mockResolvedValueOnce({
      lastSuccessAt: '2026-12-19T13:00:00Z', nextDueAt: '2026-12-20T13:00:00Z',
    });
    act(() => onProgress({ kind: 'export', status: 'completed', result: { stats: { automatic: true } } }));
    expect(await screen.findByText('data:governance.auto_status_success')).toBeInTheDocument();
    expect(screen.queryByText('data:governance.auto_status_failed')).not.toBeInTheDocument();
    expect(mockDataGovernanceApi.getBackupList).toHaveBeenCalledTimes(before + 1);
  });

  it('shows the scheduled retry after a cancelled attempt, without treating it as a new success', async () => {
    mockGetBackupConfig.mockResolvedValue(enabledAutoBackupConfig);
    mockDataGovernanceApi.getAutoBackupStatus.mockResolvedValueOnce({
      lastAttemptAt: '2026-12-21T01:00:00Z', lastSuccessAt: null, lastError: null,
      nextDueAt: '2026-12-21T02:00:00Z',
    });
    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();
    expect(await screen.findByText('data:governance.auto_status_attempt')).toBeVisible();
    expect(screen.getByText('data:governance.auto_status_next')).toBeVisible();
    expect(screen.queryByText('data:governance.auto_status_success')).not.toBeInTheDocument();
  });

  it('does not claim a new backup succeeded when the last attempt is unresolved or status is unavailable', async () => {
    mockGetBackupConfig.mockResolvedValue(enabledAutoBackupConfig);
    mockDataGovernanceApi.getAutoBackupStatus
      .mockRejectedValueOnce(new Error('status unavailable'))
      .mockResolvedValueOnce({ lastAttemptAt: '2026-12-20T10:00:00Z', lastSuccessAt: null });
    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();
    expect(await screen.findByText('data:governance.auto_status_unavailable')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'common:actions.retry' }));
    expect(await screen.findByText('data:governance.auto_status_attempt')).toBeInTheDocument();
    expect(screen.queryByText('data:governance.auto_status_success')).not.toBeInTheDocument();
  });

  it('expands settings panel and loads config when clicked', async () => {
    mockGetBackupConfig.mockResolvedValue(defaultBackupConfig);

    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();

    // 展开面板
    await expandSettingsPanel();

    // getBackupConfig 应被调用
    await waitFor(() => {
      expect(mockGetBackupConfig).toHaveBeenCalledTimes(1);
    });

    // 配置加载后，自动备份开关标签应可见
    await waitFor(() => {
      expect(screen.getByText(autoBackupLabel)).toBeInTheDocument();
    });
  });

  it('shows loading indicator while config is being loaded', async () => {
    // 让 getBackupConfig 延迟响应
    let resolveConfig: (value: unknown) => void;
    mockGetBackupConfig.mockReturnValue(
      new Promise((resolve) => {
        resolveConfig = resolve;
      }),
    );

    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();

    await expandSettingsPanel();

    // 加载中应该显示加载指示器
    await waitFor(() => {
      expect(
        screen.getByText(/加载中|common:status\.loading/i),
      ).toBeInTheDocument();
    });

    // 完成加载
    await act(async () => {
      resolveConfig!(defaultBackupConfig);
    });

    // 加载完成后，配置项应可见
    await waitFor(() => {
      expect(screen.getByText(autoBackupLabel)).toBeInTheDocument();
    });
  });
});

// ============================================================================
// 测试组 2：自动备份开关切换
// ============================================================================

describe('DataGovernanceDashboard auto backup toggle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetBackupConfig.mockResolvedValue(defaultBackupConfig);
    mockDataGovernanceApi.getMigrationStatus.mockResolvedValue(healthyMigrationStatus);
    mockDataGovernanceApi.runHealthCheck.mockResolvedValue(healthyHealthCheck);
    mockDataGovernanceApi.getBackupList.mockResolvedValue([]);
    mockDataGovernanceApi.listResumableJobs.mockResolvedValue([]);
    mockDataGovernanceApi.getSyncStatus.mockResolvedValue(null);
    mockDataGovernanceApi.getAuditLogs.mockResolvedValue({ logs: [], total: 0 });
    mockDataGovernanceApi.checkDiskSpaceForRestore.mockResolvedValue({
      has_enough_space: true,
      available_bytes: 10737418240,
      required_bytes: 2147483648,
      backup_size: 1536000,
    });
  });

  it('toggles auto backup switch from off to on and saves config', async () => {
    mockGetBackupConfig.mockResolvedValue(defaultBackupConfig);
    mockSetBackupConfig.mockResolvedValue(undefined);

    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();
    await expandSettingsPanel();

    // 等待配置加载
    await waitFor(() => {
      expect(screen.getByText(autoBackupLabel)).toBeInTheDocument();
    });

    // 按标签行定位自动备份开关（导出区还有 includeAssets 开关，不能按顺序取）
    const autoBackupSwitch = getAutoBackupSwitch();
    expect(autoBackupSwitch).not.toBeChecked();

    // 切换开关
    await act(async () => {
      fireEvent.click(autoBackupSwitch);
    });

    // setBackupConfig 应被调用，且 autoBackupEnabled 为 true
    await waitFor(() => {
      expect(mockSetBackupConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          autoBackupEnabled: true,
        }),
      );
    });
  });

  it('shows backup interval selector when auto backup is enabled', async () => {
    mockGetBackupConfig.mockResolvedValue(enabledAutoBackupConfig);
    mockSetBackupConfig.mockResolvedValue(undefined);

    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();
    await expandSettingsPanel();

    // 等待配置加载
    await waitFor(() => {
      expect(
        screen.getByText(/备份间隔|data:governance\.auto_backup_interval$/i),
      ).toBeInTheDocument();
    });
  });

  it('hides backup interval selector when auto backup is disabled', async () => {
    mockGetBackupConfig.mockResolvedValue(defaultBackupConfig);

    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();
    await expandSettingsPanel();

    // 等待配置加载
    await waitFor(() => {
      expect(screen.getByText(autoBackupLabel)).toBeInTheDocument();
    });

    // 自动备份关闭时，间隔选择器不应该显示
    expect(
      screen.queryByText(/备份间隔|data:governance\.auto_backup_interval$/i),
    ).not.toBeInTheDocument();
  });
});

// ============================================================================
// 测试组 3：最大备份数设置
// ============================================================================

describe('DataGovernanceDashboard max backup count', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetBackupConfig.mockResolvedValue(defaultBackupConfig);
    mockDataGovernanceApi.getMigrationStatus.mockResolvedValue(healthyMigrationStatus);
    mockDataGovernanceApi.runHealthCheck.mockResolvedValue(healthyHealthCheck);
    mockDataGovernanceApi.getBackupList.mockResolvedValue([]);
    mockDataGovernanceApi.listResumableJobs.mockResolvedValue([]);
    mockDataGovernanceApi.getSyncStatus.mockResolvedValue(null);
    mockDataGovernanceApi.getAuditLogs.mockResolvedValue({ logs: [], total: 0 });
    mockDataGovernanceApi.checkDiskSpaceForRestore.mockResolvedValue({
      has_enough_space: true,
      available_bytes: 10737418240,
      required_bytes: 2147483648,
      backup_size: 1536000,
    });
  });

  it('renders max backup count input with current value', async () => {
    mockGetBackupConfig.mockResolvedValue(enabledAutoBackupConfig);

    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();
    await expandSettingsPanel();

    await waitFor(() => {
      expect(
        screen.getByText(/最大备份保留数|data:governance\.max_backup_count$/i),
      ).toBeInTheDocument();
    });

    // 输入框应显示当前值 10
    const input = screen.getByRole('spinbutton');
    expect(input).toHaveValue(10);
  });

  it('updates the maximum on blur without saving an intermediate value', async () => {
    mockGetBackupConfig.mockResolvedValue(enabledAutoBackupConfig);
    mockSetBackupConfig.mockResolvedValue(undefined);

    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();
    await expandSettingsPanel();

    await waitFor(() => {
      expect(screen.getByRole('spinbutton')).toBeInTheDocument();
    });

    const input = screen.getByRole('spinbutton');

    await act(async () => {
      fireEvent.change(input, { target: { value: '2' } });
      await new Promise(resolve => setTimeout(resolve, 550));
      expect(mockSetBackupConfig).not.toHaveBeenCalled();
      fireEvent.change(input, { target: { value: '20' } });
      fireEvent.blur(input);
    });

    // setBackupConfig 应被调用，且 maxBackupCount 为 20
    await waitFor(() => {
      expect(mockSetBackupConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          maxBackupCount: 20,
        }),
      );
    });
  });

  it('rejects invalid counts and commits the complete numeric value, including 1e2', async () => {
    mockGetBackupConfig.mockResolvedValue(enabledAutoBackupConfig);
    mockSetBackupConfig.mockResolvedValue(undefined);

    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();
    await expandSettingsPanel();

    await waitFor(() => {
      expect(screen.getByRole('spinbutton')).toBeInTheDocument();
    });

    const input = screen.getByRole('spinbutton');

    for (const value of ['200', '0', '-1', '1.5']) {
      fireEvent.change(input, { target: { value } });
      fireEvent.blur(input);
      expect(screen.getByText(/max_backup_count_invalid/)).toBeInTheDocument();
      expect(input).toHaveValue(10);
    }
    expect(mockSetBackupConfig).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '1e2' } });
    fireEvent.blur(input);

    await waitFor(() => {
      expect(mockSetBackupConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          maxBackupCount: 100,
        }),
      );
    });
  });

  it('leaves the saved limit unchanged until a reduction is confirmed', async () => {
    mockGetBackupConfig.mockResolvedValue(enabledAutoBackupConfig);
    mockSetBackupConfig.mockResolvedValue(undefined);
    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();
    await expandSettingsPanel();
    const input = await screen.findByRole('spinbutton');
    const lower = () => {
      fireEvent.change(input, { target: { value: '3' } });
      fireEvent.blur(input);
    };
    lower();
    fireEvent.click(await screen.findByRole('button', { name: /common:actions.cancel/ }));
    expect(input).toHaveValue(10);
    expect(mockSetBackupConfig).not.toHaveBeenCalled();
    lower();
    fireEvent.click(await screen.findByRole('button', { name: /max_backup_count_confirm$/ }));
    await waitFor(() => expect(mockSetBackupConfig).toHaveBeenCalledWith(
      expect.objectContaining({ maxBackupCount: 3 }),
    ));
  });

  it('sets maxBackupCount to null when input is cleared', async () => {
    mockGetBackupConfig.mockResolvedValue(enabledAutoBackupConfig);
    mockSetBackupConfig.mockResolvedValue(undefined);

    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();
    await expandSettingsPanel();

    await waitFor(() => {
      expect(screen.getByRole('spinbutton')).toBeInTheDocument();
    });

    const input = screen.getByRole('spinbutton');

    // 清空输入框表示无限制
    await act(async () => {
      fireEvent.change(input, { target: { value: '' } });
      fireEvent.blur(input);
    });

    await waitFor(() => {
      expect(mockSetBackupConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          maxBackupCount: null,
        }),
      );
    });
  });
});

// ============================================================================
// 测试组 4：精简备份模式
// ============================================================================

describe('DataGovernanceDashboard slim backup mode', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetBackupConfig.mockResolvedValue(defaultBackupConfig);
    mockDataGovernanceApi.getMigrationStatus.mockResolvedValue(healthyMigrationStatus);
    mockDataGovernanceApi.runHealthCheck.mockResolvedValue(healthyHealthCheck);
    mockDataGovernanceApi.getBackupList.mockResolvedValue([]);
    mockDataGovernanceApi.listResumableJobs.mockResolvedValue([]);
    mockDataGovernanceApi.getSyncStatus.mockResolvedValue(null);
    mockDataGovernanceApi.getAuditLogs.mockResolvedValue({ logs: [], total: 0 });
    mockDataGovernanceApi.checkDiskSpaceForRestore.mockResolvedValue({
      has_enough_space: true,
      available_bytes: 10737418240,
      required_bytes: 2147483648,
      backup_size: 1536000,
    });
  });

  it('no longer renders a slim backup toggle (auto backups are always full snapshots)', async () => {
    mockGetBackupConfig.mockResolvedValue(defaultBackupConfig);
    mockSetBackupConfig.mockResolvedValue(undefined);

    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();
    await expandSettingsPanel();

    // 等待配置加载
    await waitFor(() => {
      expect(screen.getByText(autoBackupLabel)).toBeInTheDocument();
    });

    // 精简备份开关已从产品中移除（自动备份始终创建完整快照），
    // 设置面板不应再出现 slim_backup 相关文案或第二个设置开关。
    expect(
      screen.queryByText(/精简备份模式|data:governance\.slim_backup/i),
    ).not.toBeInTheDocument();
  });
});

// ============================================================================
// 测试组 5：配置保存/加载失败处理
// ============================================================================

describe('DataGovernanceDashboard backup config error handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetBackupConfig.mockResolvedValue(defaultBackupConfig);
    mockDataGovernanceApi.getMigrationStatus.mockResolvedValue(healthyMigrationStatus);
    mockDataGovernanceApi.runHealthCheck.mockResolvedValue(healthyHealthCheck);
    mockDataGovernanceApi.getBackupList.mockResolvedValue([]);
    mockDataGovernanceApi.listResumableJobs.mockResolvedValue([]);
    mockDataGovernanceApi.getSyncStatus.mockResolvedValue(null);
    mockDataGovernanceApi.getAuditLogs.mockResolvedValue({ logs: [], total: 0 });
    mockDataGovernanceApi.checkDiskSpaceForRestore.mockResolvedValue({
      has_enough_space: true,
      available_bytes: 10737418240,
      required_bytes: 2147483648,
      backup_size: 1536000,
    });
  });

  it('stops automatic retries after a permanent load failure and retries manually', async () => {
    mockGetBackupConfig
      .mockRejectedValueOnce(new Error('Config file corrupted'))
      .mockResolvedValue(defaultBackupConfig);

    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();
    await expandSettingsPanel();

    await waitFor(() => {
      expect(mockGetBackupConfig).toHaveBeenCalledTimes(1);
    });

    // 即使后端随后可用，effect 也不能因 null 配置自动形成请求循环。
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mockGetBackupConfig).toHaveBeenCalledTimes(1);

    fireEvent.click(
      screen.getByRole('button', { name: /重试|retry|common:actions\.retry/i }),
    );

    await waitFor(() => {
      expect(mockGetBackupConfig).toHaveBeenCalledTimes(2);
      expect(screen.getByText(autoBackupLabel)).toBeInTheDocument();
    });
  });

  it('handles config save failure gracefully', async () => {
    mockGetBackupConfig.mockResolvedValue(defaultBackupConfig);
    mockSetBackupConfig.mockRejectedValue(new Error('Permission denied: cannot write config'));

    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();
    await expandSettingsPanel();

    // 等待配置加载
    await waitFor(() => {
      expect(screen.getByText(autoBackupLabel)).toBeInTheDocument();
    });

    // 切换自动备份开关触发保存
    await act(async () => {
      fireEvent.click(getAutoBackupSwitch());
    });

    // setBackupConfig 应被调用
    await waitFor(() => {
      expect(mockSetBackupConfig).toHaveBeenCalled();
    });

    // 组件不应崩溃，面板应保持显示
    expect(screen.getByText(autoBackupLabel)).toBeInTheDocument();
  });

  it('does not call getBackupConfig again if already loaded', async () => {
    mockGetBackupConfig.mockResolvedValue(defaultBackupConfig);

    render(<DataGovernanceDashboard embedded />);
    await navigateToBackupTab();

    // 进入页面后首次加载
    await waitFor(() => {
      expect(mockGetBackupConfig).toHaveBeenCalledTimes(1);
    });

    // 后续重渲染不应重复加载（配置已缓存）
    expect(mockGetBackupConfig).toHaveBeenCalledTimes(1);
  });
});
