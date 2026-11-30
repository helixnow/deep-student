import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { i18n as I18n } from 'i18next';

const { isWebUiShellMock } = vi.hoisted(() => ({
  isWebUiShellMock: vi.fn(() => true),
}));

vi.mock('@/utils/platform', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/platform')>();
  return {
    ...actual,
    isDesktop: () => false,
    isMobilePlatform: () => false,
    isWebUiShell: () => isWebUiShellMock(),
  };
});

vi.mock('../workbench/load', () => ({
  loadWorkbenchHost: vi.fn(async () => {}),
}));

vi.mock('@/shared/workbenchHost', () => ({
  flushWorkbenchSnapshot: vi.fn(),
  handoffWorkbenchToLegacy: vi.fn(() => null),
  hasDirtyWorkbenchWindows: vi.fn(() => false),
  installLegacyWorkbenchNavigation: vi.fn(),
  runWorkbenchDeactivationTransaction: vi.fn(async () => true),
}));

vi.mock('@/features/settings/components/workbenchMode', () => ({
  resolveWorkbenchModeEnabled: vi.fn(async () => ({ enabled: true })),
}));

import { useWorkbenchMode } from '../useWorkbenchMode';

const fakeI18n = { t: (k: string) => k } as unknown as I18n;

describe('useWorkbenchMode small WebUI viewport cold start', () => {
  const originalInnerWidth = window.innerWidth;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    isWebUiShellMock.mockReturnValue(true);
  });

  afterEach(() => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: originalInnerWidth,
    });
  });

  it('starts in mobile WebUI (workbenchActive=false) on 390px WebUI viewport', async () => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: 390,
    });

    const { result } = renderHook(() => useWorkbenchMode(fakeI18n));
    expect(result.current.workbenchActive).toBe(false);

    await waitFor(() => {
      expect(result.current.workbenchActive).toBe(false);
    });
  });

  it('activates workbench on wide 1280px WebUI viewport', async () => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: 1280,
    });

    const { result } = renderHook(() => useWorkbenchMode(fakeI18n));
    await waitFor(() => {
      expect(result.current.workbenchActive).toBe(true);
    });
  });
});
