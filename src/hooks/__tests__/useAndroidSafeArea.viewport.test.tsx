import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const root = document.documentElement;

async function mountShell() {
  const platform = await import('@/utils/platform');
  const { useAndroidSafeArea } = await import('../useAndroidSafeArea');
  platform.initPlatformClasses();
  const hook = renderHook(useAndroidSafeArea);
  return { ...hook, platform };
}

describe('Android WebView safe area delivery', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'android' });
  });

  afterEach(() => {
    cleanup();
    window.__DEEP_STUDENT_SET_SAFE_AREA__?.(0, 0, 0, 0);
    delete window.__DEEP_STUDENT_SET_SAFE_AREA__;
    delete window.__DEEP_STUDENT_PENDING_SAFE_AREA__;
    root.removeAttribute('style');
    root.classList.remove('is-android', 'is-mobile');
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('keeps a native immersive response delivered before the pending CSS probe', async () => {
    const { result } = await mountShell();
    expect(result.current).toMatchObject({ top: 24, bottom: 15, native: false });
    act(() => window.__DEEP_STUDENT_SET_SAFE_AREA__!(0, 0, 37, 0));
    const immersive = result.current;
    root.style.setProperty('--safe-area-inset-top', '28px');
    act(() => vi.advanceTimersByTime(20));
    expect(result.current).toBe(immersive);
    expect(root.style.getPropertyValue('--android-safe-area-left')).toBe('37px');
    expect(root.style.getPropertyValue('--safe-area-inset-top-fallback')).toBe('0px');
  });

  it('retains the pending host snapshot on repeated setup and follows system bar changes', async () => {
    window.__DEEP_STUDENT_PENDING_SAFE_AREA__ = [44, 24, 0, 0];
    const { result, platform, unmount } = await mountShell();
    const portrait = result.current;
    act(() => platform.initPlatformClasses());
    expect(result.current).toBe(portrait);
    expect(root.style.getPropertyValue('--android-safe-area-top')).toBe('44px');
    act(() => window.__DEEP_STUDENT_SET_SAFE_AREA__!(0, 0, 0, 41));
    expect(result.current).toEqual({ top: 0, bottom: 0, left: 0, right: 41, native: true });
    unmount();
    act(() => window.__DEEP_STUDENT_SET_SAFE_AREA__!(0, 0, 0, 0));
    expect(platform.getAndroidSafeAreaInsets()?.right).toBe(0);
    expect(result.current?.right).toBe(41);
  });

  it('does not rewrite the root style for identical host insets during an IME animation', async () => {
    window.__DEEP_STUDENT_PENDING_SAFE_AREA__ = [32, 24, 0, 0];
    const { result } = await mountShell();
    const original = result.current;
    const write = vi.spyOn(root.style, 'setProperty');
    act(() => window.__DEEP_STUDENT_SET_SAFE_AREA__!(32, 24, 0, 0));
    expect(result.current).toBe(original);
    expect(write).not.toHaveBeenCalled();
  });

  it('does not cache viewport panning as a system bar or add guessed bars to a side cutout', async () => {
    vi.stubGlobal('visualViewport', { offsetTop: 112, scale: 2 });
    const { result, platform } = await mountShell();
    expect(platform.readEnvironmentSafeAreaInsets()).toBeNull();
    root.style.setProperty('--safe-area-inset-left', '32px');
    act(() => vi.advanceTimersByTime(20));
    expect(result.current).toMatchObject({ top: 0, bottom: 0, left: 32, right: 0 });
  });

  it('refreshes CSS-only insets on rotation until the host takes over', async () => {
    root.style.setProperty('--safe-area-inset-top', '36px');
    const { result } = await mountShell();
    expect(result.current?.top).toBe(36);
    root.style.setProperty('--safe-area-inset-top', '0px');
    root.style.setProperty('--safe-area-inset-right', '38px');
    act(() => {
      window.dispatchEvent(new Event('resize'));
      vi.advanceTimersByTime(20);
    });
    expect(result.current).toMatchObject({ top: 0, bottom: 0, right: 38 });
    act(() => window.__DEEP_STUDENT_SET_SAFE_AREA__!(0, 0, 0, 0));
    const readStyle = vi.spyOn(window, 'getComputedStyle');
    act(() => {
      window.dispatchEvent(new Event('resize'));
      vi.advanceTimersByTime(20);
    });
    expect(readStyle).not.toHaveBeenCalled();
    expect(result.current).toEqual({ top: 0, bottom: 0, left: 0, right: 0, native: true });
  });
});
