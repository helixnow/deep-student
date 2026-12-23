import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppUpdater } from '../useAppUpdater';

const { fetchRelease, check, relaunch, openLink } = vi.hoisted(() => ({
  fetchRelease: vi.fn(),
  check: vi.fn(),
  relaunch: vi.fn(),
  openLink: vi.fn(),
}));

vi.mock('@tauri-apps/plugin-http', () => ({ fetch: fetchRelease }));
vi.mock('@tauri-apps/plugin-updater', () => ({ check }));
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch }));
vi.mock('@/utils/urlOpener', () => ({ openLink }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));

// Both WebUI and native shells expose a platform and a Tauri bridge.
const shells = [
  { kind: 'mobile', os: 'android' },
  { kind: 'mobile', os: 'ios' },
  { kind: 'desktop', os: 'linux' },
];

describe('app updates by runtime', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    localStorage.clear();
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    vi.stubGlobal('fetch', fetchRelease);
    fetchRelease.mockResolvedValue({ ok: true, json: async () => ({ version: '0.0.0', channel: 'stable' }) });
    check.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it.each(shells)('skips startup and manual package updates in $os WebUI', async (shell) => {
    vi.stubGlobal('__DS_WEBUI__', true);
    vi.stubGlobal('__DS_PLATFORM__', shell);
    const { result } = renderHook(() => useAppUpdater());

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
      expect(await result.current.checkForUpdate()).toBe(false);
      await result.current.downloadAndInstall();
      await result.current.relaunchApp();
    });

    expect(fetchRelease).not.toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();
    expect(openLink).not.toHaveBeenCalled();
    expect(relaunch).not.toHaveBeenCalled();
    expect(result.current.canInstallInApp).toBe(false);
    expect(localStorage.getItem('ds-update-last-check')).toBeNull();
  });

  it.each([
    { webUi: false, canInstall: true },
    { webUi: true, canInstall: false },
  ])('distinguishes Android APK support without a shell descriptor (WebUI: $webUi)', ({ webUi, canInstall }) => {
    vi.stubGlobal('__DS_PLATFORM__', undefined);
    vi.stubGlobal('__DS_WEBUI__', webUi);
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Linux; Android 14)', platform: 'Linux armv8l' });
    const { result } = renderHook(() => useAppUpdater());

    expect(result.current.isMobile).toBe(true);
    expect(result.current.canInstallInApp).toBe(canInstall);
  });

  it.each(shells)('keeps startup checks in the native $os shell', async (shell) => {
    vi.stubGlobal('__DS_PLATFORM__', shell);
    const { result } = renderHook(() => useAppUpdater());

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
      await vi.dynamicImportSettled();
    });

    expect(result.current.isStartupCheck).toBe(true);
    expect(result.current.canInstallInApp).toBe(false);
    expect(fetchRelease).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledTimes(shell.kind === 'desktop' ? 1 : 0);
    expect(localStorage.getItem('ds-update-last-check')).not.toBeNull();
  });
});
