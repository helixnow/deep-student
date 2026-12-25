import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/utils/platform', () => ({ isMobilePlatform: () => false, isWebUiShell: () => false }));
vi.mock('@/components/WindowControls', () => ({ WindowControls: () => null }));
// Keep the recovery API and restartApp real. Stop at the desktop IPC boundary.
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ComponentRecoveryShell } from '../ComponentRecoveryShell';

const renderShell = () => render(<ComponentRecoveryShell components={[{ component: 'notes', status: 'degraded', reason: 'locked', dependency: null }]} />);

// Rust 版：两个标签只是普通 <button>，读屏软件不知道它们是一组标签页、哪一个被选中，面板也没有归属。
describe('RF-W09-recovery-shell-tab-roles: ComponentRecoveryShell tabs', () => {
  it('shows retry first on a stalled mobile startup, keeping diagnostic details available without desktop export', () => {
    vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'android' });
    try {
      render(<ComponentRecoveryShell components={[{ component: 'maintenance_status', status: 'degraded', reason: 'timed out', dependency: null }]} />);
      expect(screen.getByRole('button', { name: 'data:recovery.retry_startup' })).toBeEnabled();
      expect(screen.queryByRole('button', { name: 'data:recovery.export_diagnostic' })).not.toBeInTheDocument();
      expect(screen.getByText('data:recovery.startup_mobile_next')).toBeVisible();
      fireEvent.click(screen.getByRole('tab', { name: 'data:recovery.component_tab_status' }));
      fireEvent.click(screen.getByText('data:recovery.startup_diagnostics'));
      expect(screen.getByText('maintenance_status · timed out')).toBeVisible();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('exposes a labelled tablist with selectable tabs and a panel owned by the selected tab', () => {
    renderShell();
    const list = screen.getByRole('tablist', { name: 'data:recovery.component_recovery_title' });
    expect(list).toHaveAttribute('aria-orientation', 'horizontal');
    const [status, next] = within(list).getAllByRole('tab');
    expect(status).toHaveAccessibleName('data:recovery.component_tab_status');
    expect(status).toHaveAttribute('aria-selected', 'true');
    expect(status).toHaveAttribute('tabindex', '0');
    expect(next).toHaveAccessibleName('data:recovery.component_tab_next');
    expect(next).toHaveAttribute('aria-selected', 'false');
    expect(next).toHaveAttribute('tabindex', '-1');
    expect(next).not.toHaveAttribute('aria-controls');

    const panel = screen.getByRole('tabpanel', { name: 'data:recovery.component_tab_status' });
    expect(status.getAttribute('aria-controls')).toBe(panel.id);
    expect(panel).toHaveTextContent('locked');

    fireEvent.click(next);
    expect(next).toHaveAttribute('aria-selected', 'true');
    expect(status).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByRole('tabpanel', { name: 'data:recovery.component_tab_next' })).toHaveTextContent('data:recovery.component_next_title');
  });

  it('arrow keys, Home and End move focus and selection between the tabs', () => {
    renderShell();
    const [status, next] = screen.getAllByRole('tab');
    status.focus();
    fireEvent.keyDown(status, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(next);
    expect(next).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(next, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(status);
    expect(status).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(status, { key: 'ArrowLeft' });
    expect(next).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(next, { key: 'Home' });
    expect(status).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(status, { key: 'End' });
    expect(next).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(next, { key: 'ArrowLeft', metaKey: true });
    expect(next).toHaveAttribute('aria-selected', 'true');
  });
});

it('keeps a failed startup check distinct from a database migration failure', () => {
  render(<ComponentRecoveryShell components={[{
    component: 'startup_preflight', status: 'blocked', reason: 'service unavailable', dependency: null,
  }]} />);
  expect(screen.getByRole('tablist', { name: 'data:recovery.startup_unavailable' })).toBeVisible();
  expect(screen.getByText('data:recovery.startup_unavailable_hint')).toBeVisible();
  expect(screen.getByText('data:recovery.startup_diagnostics')).toBeVisible();
  fireEvent.click(screen.getByRole('tab', { name: 'data:recovery.component_tab_next' }));
  expect(screen.getByText('data:recovery.startup_unavailable_next')).toBeVisible();
  expect(screen.queryByText('data:recovery.component_next_description')).toBeNull();
});

describe('desktop preflight recovery', () => {
  function openDiagnostics(reason: string) {
    expect(screen.getByText('data:recovery.startup_unavailable_hint')).toBeVisible();
    fireEvent.click(screen.getByText('data:recovery.startup_diagnostics'));
    expect(screen.getByText(`startup_preflight · ${reason}`)).toBeVisible();
  }

  function retryAction() {
    const button = screen.getByRole('button', { name: 'data:recovery.retry_startup' });
    expect(button).toBeVisible();
    expect(button).toBeEnabled();
    return button;
  }

  it.each([
    'preflight unavailable',
    'Startup recovery preflight timed out after 130 seconds (13 attempts)',
  ])('shows the reason and allows another retry after restart fails: %s', async (reason) => {
    vi.stubGlobal('__DS_PLATFORM__', { kind: 'desktop', os: 'linux' });
    const ipc = vi.mocked(invoke);
    let refuse!: (error: Error) => void;
    const pending = new Promise<never>((_, reject) => { refuse = reject; });
    ipc.mockReset().mockReturnValueOnce(pending).mockResolvedValueOnce(null);
    try {
      render(<ComponentRecoveryShell components={[{ component: 'startup_preflight', status: 'blocked', reason, dependency: null }]} />);
      openDiagnostics(reason);
      fireEvent.click(screen.getByRole('tab', { name: 'data:recovery.component_tab_next' }));
      expect(ipc).not.toHaveBeenCalled();
      fireEvent.click(retryAction());
      expect(ipc.mock.calls).toEqual([['restart_app']]);
      const busy = screen.getByRole('button', { name: 'data:recovery.retrying_startup' });
      expect(busy).toBeDisabled();
      fireEvent.click(busy);
      expect(ipc).toHaveBeenCalledTimes(1);
      await act(async () => { refuse(new Error('restart refused')); });
      expect(screen.getByRole('alert')).toHaveTextContent('restart refused');
      expect(screen.queryByText('data:recovery.retry_startup_requested')).toBeNull();
      fireEvent.click(retryAction());
      expect(await screen.findByText('data:recovery.retry_startup_requested')).toBeVisible();
      expect(ipc.mock.calls).toEqual([['restart_app'], ['restart_app']]);
      expect(screen.queryByRole('alert')).toBeNull();
    } finally {
      ipc.mockReset();
      vi.unstubAllGlobals();
    }
  });

  it('rejects a blank fallback and an error-only fallback without an action', () => {
    const { rerender } = render(<></>);
    expect(() => openDiagnostics('preflight unavailable')).toThrow();
    rerender(<div role="alert">preflight unavailable</div>);
    expect(screen.getByRole('alert')).toBeVisible();
    expect(() => retryAction()).toThrow();
  });
});
