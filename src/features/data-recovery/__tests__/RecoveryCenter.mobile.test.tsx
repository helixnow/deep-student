import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const platform = vi.hoisted(() => ({ mobile: false }));
const api = vi.hoisted(() => ({
  exportStartupRecoveryIncident: vi.fn(async () => 'content://exported.zip'),
  openStartupRecoveryIncidentFolder: vi.fn(async () => undefined),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

vi.mock('@/utils/platform', () => ({
  isMobilePlatform: () => platform.mobile,
}));

vi.mock('@/api/dataGovernance', () => ({
  getMaintenanceStatus: vi.fn(async () => null),
}));

vi.mock('../dataRecoveryApi', () => ({
  getStartupRecoveryStatus: vi.fn(async () => ({ recovery_required: false, incident: null })),
  listStartupRecoveryIncidents: vi.fn(async () => [
    {
      id: 'incident-1',
      kind: 'timeline_conflict',
      created_at: '2026-10-01T00:00:00Z',
      status: 'resolved',
      reason: '',
      quarantined_entry_count: 1,
      candidates: [],
      selected_candidate: 'slotA',
      resolved_at: '2026-10-01T00:01:00Z',
      recovery_error: null,
      failed_operation: null,
      retry_requires_restart: false,
    },
  ]),
  exportStartupRecoveryIncident: api.exportStartupRecoveryIncident,
  exportStartupRecoveryReport: vi.fn(async () => null),
  openStartupRecoveryIncidentFolder: api.openStartupRecoveryIncidentFolder,
  resolveStartupRecovery: vi.fn(),
  retryRecoveryStartup: vi.fn(),
  retryStartupRecoveryPreflight: vi.fn(),
  restartAfterRecovery: vi.fn(),
}));

import { RecoveryCenter } from '../RecoveryCenter';
import {
  getStartupRecoveryStatus, resolveStartupRecovery, restartAfterRecovery, retryRecoveryStartup,
  retryStartupRecoveryPreflight, type ResolveStartupRecoveryResponse,
} from '../dataRecoveryApi';
import { createStartupConflictDebugStatus } from '../debugRecoveryScenarios';

afterEach(() => {
  platform.mobile = false;
  localStorage.removeItem('deep-student.pending-recovery-receipt');
  vi.clearAllMocks();
});

describe('startup timeline selection and restart', () => {
  const status = createStartupConflictDebugStatus();
  const result: ResolveStartupRecoveryResponse = {
    resolved: true, restart_required: true, incident_id: status.incident!.id, selected_candidate: 'slotB',
  };
  function confirm() {
    fireEvent.click(screen.getByRole('button', { name: 'data:recovery.continue' }));
    fireEvent.click(screen.getByRole('button', { name: 'data:recovery.confirm_activate' }));
  }

  it('locks the selected timeline during the commit and keeps restart accessible on return', async () => {
    let finish!: (result: ResolveStartupRecoveryResponse) => void;
    vi.mocked(resolveStartupRecovery).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    render(<RecoveryCenter mode="startup" initialStatus={status} />);
    confirm();
    expect(resolveStartupRecovery).toHaveBeenCalledWith('slotB');
    expect(screen.getByRole('button', { name: /candidate_legacy/ })).toBeDisabled();
    await act(async () => finish(result));
    const restart = screen.getByRole('button', { name: 'data:recovery.restart_now' });
    fireEvent.focus(window);
    fireEvent(window, new Event('online'));
    expect(getStartupRecoveryStatus).not.toHaveBeenCalled();
    expect(restart).toHaveFocus();
    expect(screen.queryByText('data:recovery.awaiting_selection')).toBeNull();
    vi.mocked(restartAfterRecovery).mockRejectedValueOnce(new Error('Host unavailable'));
    fireEvent.click(restart);
    expect(await screen.findByRole('alert')).toHaveTextContent('Host unavailable');
    expect(restart).toBeEnabled();
    fireEvent.click(restart);
    expect(restartAfterRecovery).toHaveBeenCalledTimes(2);
    expect(resolveStartupRecovery).toHaveBeenCalledOnce();
  });

  it('retries interrupted selection without offering a different timeline and requires restart after preflight', async () => {
    const interrupted = {
      ...status, incident: { ...status.incident!, selected_candidate: 'legacy' as const,
        recovery_error: 'disk full', failed_operation: 'resume_selection' },
    };
    vi.mocked(retryStartupRecoveryPreflight).mockResolvedValueOnce({ recovery_required: false, incident: null });
    render(<RecoveryCenter mode="startup" initialStatus={interrupted} />);
    expect(screen.queryByText('data:recovery.continue')).toBeNull();
    expect(screen.getByRole('button', { name: 'data:recovery.export_incident' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'data:recovery.retry_preflight' }));
    fireEvent.click(await screen.findByRole('button', { name: 'data:recovery.restart_now' }));
    expect(retryRecoveryStartup).toHaveBeenCalledOnce();
    expect(resolveStartupRecovery).not.toHaveBeenCalled();
  });

  it('reloads the journal after a failed commit and keeps the same recovery available for retry', async () => {
    vi.mocked(resolveStartupRecovery).mockRejectedValueOnce(new Error('write failed'));
    vi.mocked(getStartupRecoveryStatus).mockResolvedValueOnce({
      recovery_required: true, incident: { ...status.incident!, selected_candidate: 'slotB',
        recovery_error: 'disk full', failed_operation: 'resolve_selection' },
    });
    render(<RecoveryCenter mode="startup" initialStatus={status} />);
    confirm();
    expect(await screen.findByRole('alert')).toHaveTextContent('disk full');
    expect(screen.queryByText('data:recovery.continue')).toBeNull();
    vi.mocked(retryStartupRecoveryPreflight).mockRejectedValueOnce(new Error('still locked'));
    const retry = screen.getByRole('button', { name: 'data:recovery.retry_preflight' });
    fireEvent.click(retry);
    expect(await screen.findByText('still locked')).toBeVisible();
    expect(retry).toBeEnabled();
    expect(localStorage.getItem('deep-student.pending-recovery-receipt')).toBeNull();
  });

  it('offers a retry when a required recovery is missing its incident instead of claiming healthy data', async () => {
    vi.mocked(getStartupRecoveryStatus).mockResolvedValueOnce(status);
    render(<RecoveryCenter mode="startup" initialStatus={{ recovery_required: true, incident: null }} />);
    expect(screen.getByRole('alert')).toHaveTextContent('data:recovery.scan_failed');
    expect(screen.queryByText('data:recovery.healthy_title')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'common:actions.retry' }));
    expect(await screen.findByRole('button', { name: /candidate_legacy/ })).toBeEnabled();
  });

  it('does not report success for a stale response or write a real receipt from a preview', async () => {
    vi.mocked(resolveStartupRecovery).mockResolvedValueOnce({ ...result, incident_id: 'other' });
    const live = render(<RecoveryCenter mode="startup" initialStatus={status} />);
    confirm();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText('data:recovery.resolved_title')).toBeNull();
    expect(localStorage.getItem('deep-student.pending-recovery-receipt')).toBeNull();
    live.unmount();
    render(<RecoveryCenter mode="startup" initialStatus={status} debugPreview />);
    confirm();
    expect(screen.getByText('data:recovery.resolved_title')).toBeInTheDocument();
    expect(localStorage.getItem('deep-student.pending-recovery-receipt')).toBeNull();
  });
});

describe('RecoveryCenter incident actions', () => {
  it('keeps the open-folder action on desktop', async () => {
    render(<RecoveryCenter mode="settings" />);
    expect(
      await screen.findByRole('button', { name: /open_incident_folder/ }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /export_incident/ })).toBeInTheDocument();
  });

  it('hides open-folder on mobile and keeps export as the way to get data out', async () => {
    platform.mobile = true;
    render(<RecoveryCenter mode="settings" />);
    const exportButton = await screen.findByRole('button', { name: /export_incident/ });
    expect(screen.queryByRole('button', { name: /open_incident_folder/ })).toBeNull();

    fireEvent.click(exportButton);
    await waitFor(() =>
      expect(api.exportStartupRecoveryIncident).toHaveBeenCalledWith('incident-1'),
    );
    expect(api.openStartupRecoveryIncidentFolder).not.toHaveBeenCalled();
  });
});
