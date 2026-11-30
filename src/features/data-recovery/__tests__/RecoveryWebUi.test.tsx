import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const platformMock = vi.hoisted(() => ({
  isMobilePlatform: vi.fn(() => false),
  isWebUiShell: vi.fn(() => false),
}));

const apiMock = vi.hoisted(() => ({
  exportStartupRecoveryReport: vi.fn<() => Promise<string | null>>(async () => null),
  retryRecoveryStartup: vi.fn<() => Promise<void>>(async () => undefined),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts?.path ? `${key}:${String(opts.path)}` : key,
    i18n: { language: 'zh-CN' },
  }),
}));
vi.mock('@/utils/platform', () => platformMock);
vi.mock('@/hooks/useBreakpoint', () => ({
  useBreakpoint: () => ({ isSmallScreen: false }),
}));
vi.mock('@/components/WindowControls', () => ({
  WindowControls: () => <div data-testid="window-controls">controls</div>,
}));
vi.mock('../dataRecoveryApi', () => apiMock);
vi.mock('../RecoveryCenter', () => ({
  RecoveryCenter: () => <div data-testid="recovery-center" />,
}));
vi.mock('../MobileRestoreRecovery', () => ({
  MobileRestoreRecovery: () => <div data-testid="mobile-restore-recovery" />,
}));

import { ComponentRecoveryShell } from '../ComponentRecoveryShell';
import { RecoveryShell } from '../RecoveryShell';

describe('WebUI Data Recovery shells & ComponentRecoveryShell honest action feedback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    platformMock.isMobilePlatform.mockReturnValue(false);
    platformMock.isWebUiShell.mockReturnValue(false);
  });

  it('hides desktop WindowControls in WebUI/PWA for both RecoveryShell and ComponentRecoveryShell', () => {
    platformMock.isWebUiShell.mockReturnValue(true);

    const { unmount } = render(
      <RecoveryShell status={{ recovery_required: true, incident: null }} />,
    );
    expect(screen.queryByTestId('window-controls')).not.toBeInTheDocument();
    unmount();

    render(
      <ComponentRecoveryShell
        components={[{ component: 'vfs', status: 'blocked', reason: 'migration failed', dependency: null }]}
      />,
    );
    expect(screen.queryByTestId('window-controls')).not.toBeInTheDocument();
  });

  it('shows desktop WindowControls on native desktop shell', () => {
    platformMock.isWebUiShell.mockReturnValue(false);
    platformMock.isMobilePlatform.mockReturnValue(false);

    const { unmount } = render(
      <RecoveryShell status={{ recovery_required: true, incident: null }} />,
    );
    expect(screen.getByTestId('window-controls')).toBeInTheDocument();
    unmount();

    render(
      <ComponentRecoveryShell
        components={[{ component: 'vfs', status: 'blocked', reason: 'migration failed', dependency: null }]}
      />,
    );
    expect(screen.getByTestId('window-controls')).toBeInTheDocument();
  });

  it('shows busy state, success feedback, and formatted error feedback for retry and diagnostic export', async () => {
    platformMock.isWebUiShell.mockReturnValue(true);
    let resolveRetry!: () => void;
    apiMock.retryRecoveryStartup.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveRetry = resolve; }),
    );
    let resolveExport!: (value: string | null) => void;
    apiMock.exportStartupRecoveryReport.mockImplementationOnce(
      () => new Promise<string | null>((resolve) => { resolveExport = resolve; }),
    );

    render(
      <ComponentRecoveryShell
        components={[{ component: 'vfs', status: 'blocked', reason: 'migration failed', dependency: null }]}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: 'data:recovery.component_tab_next' }));

    const retryBtn = screen.getByRole('button', { name: 'data:recovery.retry_startup' });
    fireEvent.click(retryBtn);
    expect(retryBtn).toBeDisabled();
    expect(retryBtn).toHaveTextContent('data:recovery.retrying_startup');

    resolveRetry();
    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('data:recovery.retry_startup_requested');
    });

    const exportBtn = screen.getByRole('button', { name: 'data:recovery.export_diagnostic' });
    fireEvent.click(exportBtn);
    expect(exportBtn).toBeDisabled();
    expect(exportBtn).toHaveTextContent('data:recovery.exporting_diagnostic');

    resolveExport('/tmp/report.json');
    await waitFor(() => {
      expect(screen.getAllByRole('status').some((el) => el.textContent === 'data:recovery.export_diagnostic_success_webui')).toBe(true);
    });

    // Reject with structured object error -> must format via getErrorMessage, never [object Object]
    apiMock.exportStartupRecoveryReport.mockRejectedValueOnce({ code: 'E_IO', message: 'disk full' });
    fireEvent.click(screen.getByRole('button', { name: 'data:recovery.export_diagnostic' }));
    await waitFor(() => {
      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent('disk full');
      expect(alert.textContent).not.toContain('[object Object]');
    });

    // Cancelled save dialog returns null -> no fake success shown
    apiMock.exportStartupRecoveryReport.mockResolvedValueOnce(null);
    fireEvent.click(screen.getByRole('button', { name: 'data:recovery.export_diagnostic' }));
    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
    expect(
      screen.queryAllByRole('status').some((el) => el.textContent?.includes('export_diagnostic_success')),
    ).toBe(false);
  });
});
