import { afterEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { getStartupRecoveryStatus, retryRecoveryStartup, retryStartupRecoveryPreflight } from '../dataRecoveryApi';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

describe('startup recovery retry', () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('reloads the page-owned mobile Host so preflight runs again without desktop IPC', async () => {
    const reload = vi.fn();
    vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'android' });
    vi.stubGlobal('window', { location: { reload } });
    await retryRecoveryStartup();
    expect(reload).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('still asks the desktop Host to restart', async () => {
    vi.stubGlobal('__DS_PLATFORM__', { kind: 'desktop', os: 'linux' });
    await retryRecoveryStartup();
    expect(invoke).toHaveBeenCalledWith('restart_app');
  });

  it('ignores a suggested zero-byte data space without discarding legacy candidates of unknown size', async () => {
    const incident = {
      incident_id: 'startup-conflict', resolved: false,
      candidates: [
        { id: 'legacy', has_database: true, database_filenames: ['mistakes.db'] },
        { id: 'slotB', has_database: true, size_bytes: 0, selectable: true, recommended: true,
          database_filenames: ['mistakes.db'], valid_core_database_filenames: ['mistakes.db'] },
      ],
    };
    vi.mocked(invoke).mockResolvedValueOnce({ recovery_required: true, incident });
    const initial = await getStartupRecoveryStatus();
    expect(initial.incident?.candidates).toMatchObject([
      { id: 'legacy', selectable: true }, { id: 'slotB', selectable: false, recommended: false },
    ]);
    vi.mocked(invoke).mockResolvedValueOnce({ recovery_required: true, incident: {
      ...incident, candidates: [{ ...incident.candidates[1], size_bytes: 8192 }],
    } });
    const retried = await retryStartupRecoveryPreflight();
    expect(retried.incident?.candidates[0]).toMatchObject({ id: 'slotB', selectable: true, recommended: true });
  });

  it('preserves the mobile recovery snapshot identifier instead of interpreting it as a data space', async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ recovery_required: true, incident: {
      incident_id: 'mobile', resolved: false, failed_operation: 'mobile_pending_restore',
      candidates: [{ id: 'previous-zip', size_bytes: 0, selectable: true, has_database: false }],
    } });
    const status = await getStartupRecoveryStatus();
    expect(status.incident).toMatchObject({ kind: 'mobile_pending_restore', previous_backup_id: 'previous-zip' });
  });
});
