import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import zhData from '@/locales/zh-CN/data.json';
import enData from '@/locales/en-US/data.json';
import type { BackupInfoResponse } from '@/types/dataGovernance';

const mockNotify = vi.hoisted(() => vi.fn());
const mockLanguage = vi.hoisted(() => ({ current: 'en-US' }));
const mockForceFallback = vi.hoisted(() => ({ active: false }));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: mockNotify,
}));

vi.mock('@/api/dataGovernance', async (orig) => {
  const actual = await orig<typeof import('@/api/dataGovernance')>();
  return {
    ...actual,
    getBackupConfig: vi.fn(async () => ({
      autoBackupEnabled: false,
      autoBackupIntervalHours: 24,
      maxBackupCount: 10,
    })),
    setBackupConfig: vi.fn(async () => undefined),
  };
});

function lookupLocale(
  obj: Record<string, unknown>,
  subKey: string,
): string | undefined {
  let cur: unknown = obj;
  for (const part of subKey.split('.')) {
    cur =
      cur && typeof cur === 'object'
        ? (cur as Record<string, unknown>)[part]
        : undefined;
  }
  return typeof cur === 'string' ? cur : undefined;
}

function mockT(key: string, opts?: string | Record<string, unknown>): string {
  if (typeof opts === 'string') return opts;
  if (!mockForceFallback.active && key.startsWith('data:')) {
    const dict = mockLanguage.current.startsWith('en') ? enData : zhData;
    const hit = lookupLocale(
      dict as unknown as Record<string, unknown>,
      key.slice('data:'.length),
    );
    if (hit) {
      if (!opts) return hit;
      return hit.replace(/\{\{(\w+)\}\}/g, (_m, k) =>
        opts[k] !== undefined ? String(opts[k]) : '',
      );
    }
  }
  if (opts && typeof opts.defaultValue === 'string') {
    return opts.defaultValue.replace(/\{\{(\w+)\}\}/g, (_m, k) =>
      opts[k] !== undefined ? String(opts[k]) : '',
    );
  }
  return key;
}

const mockI18n = {
  get language() {
    return mockLanguage.current;
  },
  changeLanguage: async (lng: string) => {
    mockLanguage.current = lng;
  },
};

vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({ t: mockT, i18n: mockI18n }),
  };
});

import {
  BackupTab,
  type BackupJobOperation,
} from '@/features/settings/components/data-governance/BackupTab';
import {
  BackupImportDialog,
  buildSnapshotAriaLabelMap,
  classifyBackupImportError,
  formatBackupImportError,
} from '@/features/settings/components/data-governance/BackupImportDialog';

const PRE_RESTORE_BACKUP: BackupInfoResponse = {
  path: '20261125_080000_pre_restore',
  created_at: '2026-11-25T08:00:00Z',
  size: 4096,
  backup_type: 'full',
  restorable: true,
  databases: ['vfs', 'chat_v2'],
};

function renderBackupTab(
  overrides: Partial<React.ComponentProps<typeof BackupTab>> = {},
) {
  return render(
    <BackupTab
      backups={[PRE_RESTORE_BACKUP]}
      loading={false}
      onCreateLocalBackup={vi.fn()}
      onBackupAndExportZip={vi.fn()}
      onDeleteBackup={vi.fn()}
      onVerifyBackup={vi.fn()}
      onRestoreBackup={vi.fn()}
      onExportZip={vi.fn()}
      onImportZip={vi.fn()}
      {...overrides}
    />,
  );
}

describe('BUG-10: BackupTab & BackupImportDialog UX regressions', () => {
  it('distinguishes the original and repeated desktop and mobile imports with the same source time', () => {
    const paths = [
      '20261219_180605_0239bd82_321_tiered',
      '20261219_180640_c456b3a6_049_imported',
      '20261219_181120_c6b409f6_595_imported',
      'import_20261219_181120_a7b409f6',
    ];
    const labels = buildSnapshotAriaLabelMap(
      paths.map((path) => ({ path, created_at: PRE_RESTORE_BACKUP.created_at })),
      'Imported copy'
    );
    expect(new Set(labels.values()).size).toBe(4);
    expect(labels.get(paths[0])).not.toContain('Imported copy');
    for (const path of paths.slice(1)) {
      expect(labels.get(path)).toContain('Imported copy');
      expect(labels.get(path)).not.toContain('(ported)');
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockLanguage.current = 'en-US';
    mockForceFallback.active = false;
    delete (globalThis as { __DS_WEBUI__?: boolean }).__DS_WEBUI__;
  });

  it('BackupTab pre-restore badge uses clean English defaultValue fallback and matches en-US / zh-CN locales', () => {
    // When locale lookup misses and falls back to defaultValue, no Chinese leaks
    mockForceFallback.active = true;
    const { unmount } = renderBackupTab();
    const badges = screen.getAllByText('[Pre-restore safety snapshot]');
    expect(badges.length).toBeGreaterThanOrEqual(1);
    for (const badge of badges) {
      expect(badge.textContent).not.toMatch(/[\u4e00-\u9fff]/);
    }
    unmount();

    // en-US locale
    mockForceFallback.active = false;
    mockLanguage.current = 'en-US';
    const enView = renderBackupTab();
    expect(
      screen.getAllByText('[Pre-restore safety snapshot]').length,
    ).toBeGreaterThanOrEqual(1);
    enView.unmount();

    // zh-CN locale
    mockLanguage.current = 'zh-CN';
    renderBackupTab();
    expect(
      screen.getAllByText('[恢复前安全快照]').length,
    ).toBeGreaterThanOrEqual(1);
  });

  it.each([
    { action: 'delete', name: /^Delete .* snapshot$/i },
    { action: 'export', name: /^Export .* backup ZIP$/i },
  ])('shows only the snapshot name and time before confirming $action', async ({ action, name }) => {
    const onDeleteBackup = vi.fn();
    const onExportZip = vi.fn();
    renderBackupTab({
      backups: [{ ...PRE_RESTORE_BACKUP, path: '/private/student/study-snapshot' }],
      onDeleteBackup,
      onExportZip,
    });
    fireEvent.click(screen.getAllByRole('button', { name })[0]);
    const details = await screen.findByTestId(`backup-${action}-confirm-details`);
    expect(details).toHaveTextContent('study-snapshot');
    expect(details).toHaveTextContent('2026');
    expect(details).not.toHaveTextContent('/private/student');
    expect(onDeleteBackup).not.toHaveBeenCalled();
    expect(onExportZip).not.toHaveBeenCalled();
  });

  it('BackupTab Export Backup button spins strictly for zip_export and never for backup/tiered_backup/restore/zip_import/null', () => {
    const nonExportOps: ReadonlyArray<BackupJobOperation | null | undefined> = [
      'backup',
      'tiered_backup',
      'restore',
      'zip_import',
      null,
      undefined,
    ];

    for (const op of nonExportOps) {
      const { unmount } = renderBackupTab({
        isBackupRunning: true,
        currentJobOperation: op,
      });
      const exportBtn = screen.getByRole('button', { name: 'Export Backup' });
      expect(exportBtn).toBeDisabled();
      expect(exportBtn.querySelector('.animate-spin')).toBeNull();

      const createBtn = screen.getByRole('button', {
        name: 'Create Restore Point',
      });
      if (op === 'backup') {
        expect(createBtn.querySelector('.animate-spin')).not.toBeNull();
      } else {
        expect(createBtn.querySelector('.animate-spin')).toBeNull();
      }
      unmount();
    }

    // Export job spins Export Backup button, NOT Create Restore Point button
    renderBackupTab({
      isBackupRunning: true,
      currentJobOperation: 'zip_export',
    });
    const exportBtn = screen.getByRole('button', { name: 'Export Backup' });
    const createBtn = screen.getByRole('button', {
      name: 'Create Restore Point',
    });
    expect(exportBtn.querySelector('.animate-spin')).not.toBeNull();
    expect(createBtn.querySelector('.animate-spin')).toBeNull();
  });

  it('classifies corrupt, truncated, path-traversal, invalid-manifest, and empty ZIP errors distinctly from decryption failures', () => {
    expect(
      classifyBackupImportError(
        '无法读取 ZIP 文件: ZIP error: Could not find central directory end',
      ),
    ).toBe('corrupt_or_truncated_zip');
    expect(
      classifyBackupImportError('ZIP 导入失败: Truncated raw deflate stream'),
    ).toBe('corrupt_or_truncated_zip');
    expect(
      classifyBackupImportError('ZIP 导入失败: IO error: Invalid checksum'),
    ).toBe('corrupt_or_truncated_zip');
    expect(
      classifyBackupImportError(
        'ZIP 导入失败: ZIP 条目实际大小与中央目录不一致: /tmp/a.db expected=100, actual=42',
      ),
    ).toBe('corrupt_or_truncated_zip');
    expect(
      classifyBackupImportError(
        'ZIP 导入失败: ZIP 包含越界或空路径: ../escape.db',
      ),
    ).toBe('path_traversal');
    expect(
      classifyBackupImportError('ZIP 导入失败: ZIP 包含不安全路径: a/../b'),
    ).toBe('path_traversal');
    expect(
      classifyBackupImportError(
        'ZIP 导入失败: 解析清单失败: version 必须是字符串',
      ),
    ).toBe('invalid_manifest');
    expect(classifyBackupImportError('ZIP 导入失败: 清单文件不存在')).toBe(
      'invalid_manifest',
    );
    expect(
      classifyBackupImportError(
        'ZIP 导入失败: ZIP 包含清单未声明的文件: extra.txt',
      ),
    ).toBe('invalid_manifest');
    expect(
      classifyBackupImportError(
        'ZIP 导入失败: [E_BACKUP_SEALED_DECRYPT_FAILED] 解封加密备份失败（备份密码错误或载荷损坏）: bad tag',
      ),
    ).toBe('decrypt_failed');
    expect(
      classifyBackupImportError(
        'ZIP 导入失败: [E_BACKUP_SEALED_PASSWORD_REQUIRED] 这是加密全保真备份 ZIP：请提供导出时设置的备份密码后重试导入',
      ),
    ).toBe('password_required');
    expect(classifyBackupImportError('')).toBe('generic');
    expect(classifyBackupImportError(undefined)).toBe('generic');

    // English formatting never leaks CJK and never mislabels as decryption failure
    for (const [raw, expectedCat, mustMatch] of [
      [
        '无法读取 ZIP 文件: ZIP error: Invalid zip header',
        'corrupt_or_truncated_zip',
        /corrupted or truncated/i,
      ],
      [
        'ZIP 导入失败: Truncated raw deflate stream',
        'corrupt_or_truncated_zip',
        /corrupted or truncated/i,
      ],
      [
        'ZIP 导入失败: ZIP 包含越界或空路径: ../evil.txt',
        'path_traversal',
        /path-traversal|unsafe/i,
      ],
      [
        'ZIP 导入失败: 解析清单失败: version 必须是字符串',
        'invalid_manifest',
        /manifest/i,
      ],
      ['', 'generic', /failed to import backup/i],
    ] as const) {
      const formatted = formatBackupImportError(raw, mockT, 'en-US');
      expect(formatted.category).toBe(expectedCat);
      expect(formatted.message).toMatch(mustMatch);
      expect(formatted.message).not.toMatch(/password|decrypt/i);
      expect(formatted.message).not.toMatch(/[\u4e00-\u9fff]/);
    }

    // Chinese formatting is localized cleanly and never mislabels as 密码错误
    mockLanguage.current = 'zh-CN';
    const zhCorrupt = formatBackupImportError(
      '无法读取 ZIP 文件: ZIP error: Could not find central directory end',
      mockT,
      'zh-CN',
    );
    expect(zhCorrupt.category).toBe('corrupt_or_truncated_zip');
    expect(zhCorrupt.message).toContain('损坏');
    expect(zhCorrupt.message).not.toContain('密码');

    const zhTraversal = formatBackupImportError(
      'ZIP 导入失败: ZIP 包含越界或空路径: ../evil.txt',
      mockT,
      'zh-CN',
    );
    expect(zhTraversal.category).toBe('path_traversal');
    expect(zhTraversal.message).toContain('目录遍历');
    expect(zhTraversal.message).not.toContain('密码');

    const zhManifest = formatBackupImportError(
      'ZIP 导入失败: 解析清单失败: version 必须是字符串',
      mockT,
      'zh-CN',
    );
    expect(zhManifest.category).toBe('invalid_manifest');
    expect(zhManifest.message).toContain('清单');
    expect(zhManifest.message).not.toContain('密码');

    const zhEmpty = formatBackupImportError(undefined, mockT, 'zh-CN');
    expect(zhEmpty.category).toBe('generic');
    expect(zhEmpty.message).toBe('导入备份失败');
    expect(zhEmpty.message).not.toContain('密码');
  });

  it('BackupImportDialog surfaces accurate classified alerts for corrupt, path-traversal, invalid-manifest, empty, and thrown errors', async () => {
    (globalThis as { __DS_WEBUI__?: boolean }).__DS_WEBUI__ = true;
    mockLanguage.current = 'en-US';

    const cases: Array<{
      name: string;
      handler: () => Promise<{ success: boolean; error?: string }>;
      expectedCategory: string;
      expectedPattern: RegExp;
      forbiddenPattern?: RegExp;
    }> = [
      {
        name: 'corrupt ZIP outcome',
        handler: async () => ({
          success: false,
          error:
            '无法读取 ZIP 文件: ZIP error: Could not find central directory end',
        }),
        expectedCategory: 'corrupt_or_truncated_zip',
        expectedPattern: /corrupted or truncated/i,
        forbiddenPattern: /password|decrypt/i,
      },
      {
        name: 'path-traversal ZIP outcome',
        handler: async () => ({
          success: false,
          error: 'ZIP 导入失败: ZIP 包含越界或空路径: ../etc/passwd',
        }),
        expectedCategory: 'path_traversal',
        expectedPattern: /path-traversal/i,
        forbiddenPattern: /password|decrypt/i,
      },
      {
        name: 'invalid manifest ZIP outcome',
        handler: async () => ({
          success: false,
          error: 'ZIP 导入失败: 解析清单失败: version 必须是字符串',
        }),
        expectedCategory: 'invalid_manifest',
        expectedPattern: /manifest/i,
        forbiddenPattern: /password|decrypt/i,
      },
      {
        name: 'empty outcome error does not default to decryption failed',
        handler: async () => ({ success: false }),
        expectedCategory: 'generic',
        expectedPattern: /failed to import backup/i,
        forbiddenPattern: /password|decrypt/i,
      },
      {
        name: 'thrown truncated ZIP error',
        handler: async () => {
          throw new Error('ZIP 导入失败: Truncated raw deflate stream');
        },
        expectedCategory: 'corrupt_or_truncated_zip',
        expectedPattern: /corrupted or truncated/i,
        forbiddenPattern: /password|decrypt/i,
      },
      {
        name: 'genuine decryption failure',
        handler: async () => ({
          success: false,
          error:
            'ZIP 导入失败: [E_BACKUP_SEALED_DECRYPT_FAILED] 解封加密备份失败（备份密码错误或载荷损坏）: AEAD tag mismatch',
        }),
        expectedCategory: 'decrypt_failed',
        expectedPattern: /incorrect backup password/i,
      },
    ];

    for (const testCase of cases) {
      const onImportZip = vi.fn(testCase.handler);
      const onOpenChange = vi.fn();
      const { unmount } = render(
        <BackupImportDialog
          open
          onOpenChange={onOpenChange}
          onImportZip={onImportZip}
        />,
      );

      const dialog = screen.getByRole('dialog');
      const pathInput = within(dialog).getByPlaceholderText(
        enData.governance.import_file_path_placeholder,
      );
      fireEvent.change(pathInput, { target: { value: '/tmp/test.zip' } });

      fireEvent.click(
        within(dialog).getByRole('button', {
          name: enData.governance.import_button,
        }),
      );

      await waitFor(() => {
        const alert = within(dialog).getByRole('alert');
        expect(alert).toHaveAttribute(
          'data-error-category',
          testCase.expectedCategory,
        );
        expect(alert.textContent).toMatch(testCase.expectedPattern);
        if (testCase.forbiddenPattern) {
          expect(alert.textContent).not.toMatch(testCase.forbiddenPattern);
        }
      });

      // Dialog stays open for correction and clears error when user edits path
      expect(onOpenChange).not.toHaveBeenCalledWith(false);
      fireEvent.change(pathInput, { target: { value: '/tmp/other.zip' } });
      expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();

      unmount();
    }
  });
});

describe('Web backup staging', () => {
  const upload = vi.fn();
  beforeEach(() => {
    mockLanguage.current = 'en-US';
    vi.stubGlobal('__DS_WEBUI__', true);
    vi.stubGlobal('fetch', upload.mockReset());
  });
  afterEach(() => vi.unstubAllGlobals());

  const staged = (name: string) => ({
    ok: true, json: async () => ({ path: '/stage/' + name, name, size: 1 }),
  });

  function setup() {
    const onImportZip = vi.fn(() => new Promise<void>(() => {}));
    const onOpenChange = vi.fn();
    const view = render(<BackupImportDialog open onImportZip={onImportZip} onOpenChange={onOpenChange} />);
    const file = screen.getByLabelText(enData.governance.import_file_label);
    const path = screen.getByPlaceholderText(enData.governance.import_file_path_placeholder);
    const password = screen.getByLabelText(enData.governance.import_password_label);
    const choose = (name: string) => fireEvent.change(file, { target: { files: [new File(['a'], name)] } });
    return { ...view, onImportZip, onOpenChange, file, choose, path, password };
  }

  it('does not submit the previous ZIP via Enter while its replacement uploads or after it fails', async () => {
    let fail!: (error: Error) => void;
    upload.mockResolvedValueOnce(staged('first.zip'))
      .mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    const { choose, password, onImportZip, path } = setup();
    choose('first.zip');
    await screen.findByText(/first\.zip/);
    choose('second.zip');
    fireEvent.keyDown(password, { key: 'Enter' });
    expect(onImportZip).not.toHaveBeenCalled();
    expect(path).toHaveValue('');
    await act(async () => fail(new Error('offline')));
    expect(screen.getByRole('alert')).toHaveTextContent(/offline/);
    fireEvent.click(screen.getByRole('button', { name: enData.governance.import_button }));
    expect(onImportZip).not.toHaveBeenCalled();
  });

  it('leaves Enter to the file chooser, clears stale names on edits and freezes the submitted source', async () => {
    upload.mockResolvedValueOnce(staged('first.zip'));
    const { choose, file, password, path, onImportZip } = setup();
    choose('first.zip');
    await screen.findByText(/first\.zip/);
    expect(fireEvent.keyDown(file, { key: 'Enter' })).toBe(true);
    expect(onImportZip).not.toHaveBeenCalled();
    fireEvent.change(path, { target: { value: '/stage/correct.zip' } });
    expect(screen.queryByText(/first\.zip/)).not.toBeInTheDocument();
    fireEvent.keyDown(password, { key: 'Enter' });
    expect(onImportZip).toHaveBeenCalledWith(undefined, '/stage/correct.zip');
    expect(file).toBeDisabled();
    expect(path).toBeDisabled();
  });

  it('rejects a truncated staging receipt and allows the same file to be selected again', async () => {
    upload.mockResolvedValueOnce({ ok: true, json: async () => ({ path: '/stage/truncated.zip', size: 0 }) })
      .mockResolvedValueOnce(staged('retry.zip'));
    const { choose, path, password, onImportZip } = setup();
    choose('retry.zip');
    await screen.findByRole('alert');
    expect(path).toHaveValue('');
    fireEvent.keyDown(password, { key: 'Enter' });
    expect(onImportZip).not.toHaveBeenCalled();
    choose('retry.zip');
    await screen.findByText(/retry\.zip/);
    fireEvent.keyDown(password, { key: 'Enter' });
    expect(onImportZip).toHaveBeenCalledWith(undefined, '/stage/retry.zip');
  });

  it('aborts staging on cancel and ignores its late reply after reopening', async () => {
    let finish!: (response: ReturnType<typeof staged>) => void;
    upload.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const { choose, onImportZip, onOpenChange, rerender } = setup();
    choose('obsolete.zip');
    fireEvent.click(screen.getByRole('button', { name: 'common:actions.cancel' }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(upload.mock.calls[0][1].signal.aborted).toBe(true);
    rerender(<BackupImportDialog open={false} onImportZip={onImportZip} onOpenChange={onOpenChange} />);
    rerender(<BackupImportDialog open onImportZip={onImportZip} onOpenChange={onOpenChange} />);
    await act(async () => finish(staged('obsolete.zip')));
    expect(screen.queryByText(/obsolete\.zip/)).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText(enData.governance.import_file_path_placeholder)).toHaveValue('');
  });
});
