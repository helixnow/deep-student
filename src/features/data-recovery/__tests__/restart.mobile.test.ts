import { afterEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { retryRecoveryStartup } from '../dataRecoveryApi';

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
});
