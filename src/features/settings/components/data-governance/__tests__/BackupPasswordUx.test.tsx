import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (opts && typeof opts.min === 'number') return `${key}:${opts.min}`;
      return key;
    },
    i18n: { language: 'zh-CN' },
  }),
}));

vi.mock('@/api/dataGovernance', () => ({
  getBackupConfig: vi.fn(async () => ({
    auto_backup_enabled: false,
    backup_interval_hours: 24,
    max_backup_count: 10,
    slim_backup: false,
  })),
  setBackupConfig: vi.fn(async () => undefined),
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

import { BackupTab } from '../BackupTab';

describe('P15 P2: BackupTab password validation & exclude-trash visibility UX', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const renderTab = () =>
    render(
      <BackupTab
        backups={[]}
        loading={false}
        onBackupAndExportZip={vi.fn()}
        onDeleteBackup={vi.fn()}
        onVerifyBackup={vi.fn()}
        onRestoreBackup={vi.fn()}
        onExportZip={vi.fn()}
        onImportZip={vi.fn()}
      />,
    );

  it('shows a high-contrast e2ee_export_note only when password has >= 8 trimmed chars, shows inline error when short, and keeps exclude-trash visible & disabled', () => {
    renderTab();

    const passwordInput = screen.getByLabelText('data:governance.e2ee_password_label') as HTMLInputElement;
    const excludeTrash = screen.getByLabelText('data:governance.exclude_trash_label') as HTMLButtonElement;

    // Empty password: portable note shown, exclude-trash enabled & checked
    expect(screen.getByText('data:governance.portable_zip_honest_note')).toBeInTheDocument();
    expect(screen.queryByText('data:governance.e2ee_export_note')).not.toBeInTheDocument();
    expect(excludeTrash).not.toBeDisabled();
    expect(excludeTrash).toHaveAttribute('data-state', 'checked');

    // Short password ("1234"): must NOT show green note; must show inline too-short alert;
    // exclude-trash remains mounted, disabled, unchecked, with explanation
    fireEvent.change(passwordInput, { target: { value: '1234' } });
    expect(screen.queryByText('data:governance.e2ee_export_note')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('data:governance.e2ee_password_too_short:8');
    expect(passwordInput).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText('data:governance.exclude_trash_label')).toBeDisabled();
    expect(screen.getByLabelText('data:governance.exclude_trash_label')).toHaveAttribute('data-state', 'unchecked');
    expect(screen.getByText('data:governance.exclude_trash_disabled_encrypted_hint')).toBeInTheDocument();

    // Whitespace-only password of 8 spaces: still invalid!
    fireEvent.change(passwordInput, { target: { value: '        ' } });
    expect(screen.queryByText('data:governance.e2ee_export_note')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('data:governance.e2ee_password_too_short:8');

    // Valid password (>= 8 trimmed Unicode chars): shows green success note & clears alert
    fireEvent.change(passwordInput, { target: { value: '密码安全1234' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    const successNote = screen.getByText('data:governance.e2ee_export_note');
    expect(successNote).toHaveClass('text-foreground');
    expect(successNote.querySelector('svg')).toHaveClass('text-success');
    expect(passwordInput).toHaveAttribute('aria-invalid', 'false');
    expect(screen.getByLabelText('data:governance.exclude_trash_label')).toBeDisabled();
    expect(screen.getByText('data:governance.exclude_trash_disabled_encrypted_hint')).toBeInTheDocument();

    // Clearing password restores portable note and re-enables exclude-trash
    fireEvent.change(passwordInput, { target: { value: '' } });
    expect(screen.getByText('data:governance.portable_zip_honest_note')).toBeInTheDocument();
    expect(screen.getByLabelText('data:governance.exclude_trash_label')).not.toBeDisabled();
    expect(screen.getByLabelText('data:governance.exclude_trash_label')).toHaveAttribute('data-state', 'checked');
  });
});
