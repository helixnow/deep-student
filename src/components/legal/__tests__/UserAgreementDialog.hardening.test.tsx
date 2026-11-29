import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/app/navigation/androidBackCoordinator', () => ({
  BACK_PRIORITY: { overlay: 1 },
  registerBackHandler: vi.fn(() => vi.fn()),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import {
  USER_AGREEMENT_VERSION,
  persistLegalConsentRecord,
  useUserAgreement,
} from '../UserAgreementDialog';

describe('useUserAgreement hardening (narrowed transient regex, cancellation, retry exhaustion fallback)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
  });

  it('treats OS transient "Permission denied" errors as retryable and recovers on next attempt', async () => {
    invokeMock
      .mockRejectedValueOnce(new Error('Permission denied (os error 13)'))
      .mockResolvedValueOnce(USER_AGREEMENT_VERSION);

    const { result } = renderHook(() => useUserAgreement());
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.checkAgreement();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      await pending;
    });

    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(result.current.needsAgreement).toBe(false);
  });

  it('respects existing local consent record when all transient retries are exhausted', async () => {
    persistLegalConsentRecord();
    invokeMock.mockRejectedValue(new Error('database is locked'));

    const { result } = renderHook(() => useUserAgreement());
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.checkAgreement();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
      await pending;
    });

    expect(invokeMock).toHaveBeenCalledTimes(6);
    expect(result.current.needsAgreement).toBe(false);
  });

  it('cancels pending retry loop when superseded by acceptAgreement or unmount', async () => {
    invokeMock.mockRejectedValueOnce(new Error('database is locked'));
    invokeMock.mockResolvedValueOnce(true);

    const { result, unmount } = renderHook(() => useUserAgreement());
    let checkPromise!: Promise<void>;
    act(() => {
      checkPromise = result.current.checkAgreement();
    });

    // While checkAgreement is sleeping in retry timer, user accepts agreement
    await act(async () => {
      await Promise.resolve();
      await result.current.acceptAgreement();
    });
    expect(result.current.needsAgreement).toBe(false);

    // Advance timers: cancelled checkAgreement must NOT invoke get_setting again or flip needsAgreement
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20000);
      await checkPromise;
    });

    expect(invokeMock).toHaveBeenCalledTimes(2); // 1 get_setting + 1 save_setting
    expect(result.current.needsAgreement).toBe(false);
    unmount();
  });
});
