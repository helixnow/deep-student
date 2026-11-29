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
  LEGAL_CONSENT_STORAGE_KEY,
  USER_AGREEMENT_ACCEPTED_KEY,
  USER_AGREEMENT_VERSION,
  persistLegalConsentRecord,
  useUserAgreement,
} from '../UserAgreementDialog';

describe('useUserAgreement non-transient error fast-fail', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('aborts retries immediately when get_setting fails with allowlist/configuration rejection', async () => {
    invokeMock.mockRejectedValueOnce({
      code: 'configuration',
      message: '禁止访问非白名单公共设置键: user_agreement_accepted',
    });

    const { result } = renderHook(() => useUserAgreement());
    await act(async () => {
      await result.current.checkAgreement();
    });

    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(result.current.needsAgreement).toBe(true);
  });

  it('falls back to local consent record on non-transient rejection so F5 does not re-prompt', async () => {
    persistLegalConsentRecord();
    invokeMock.mockRejectedValueOnce({
      code: 'forbidden',
      message: 'allowlist denied',
    });

    const { result } = renderHook(() => useUserAgreement());
    await act(async () => {
      await result.current.checkAgreement();
    });

    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(result.current.needsAgreement).toBe(false);
  });

  it('persists immediately on acceptAgreement and returns needsAgreement=false on next check', async () => {
    invokeMock
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(USER_AGREEMENT_VERSION);

    const { result } = renderHook(() => useUserAgreement());
    await act(async () => {
      await result.current.acceptAgreement();
    });

    expect(invokeMock).toHaveBeenCalledWith('save_setting', {
      key: USER_AGREEMENT_ACCEPTED_KEY,
      value: USER_AGREEMENT_VERSION,
    });
    expect(localStorage.getItem(LEGAL_CONSENT_STORAGE_KEY)).not.toBeNull();
    expect(result.current.needsAgreement).toBe(false);

    await act(async () => {
      await result.current.checkAgreement();
    });
    expect(result.current.needsAgreement).toBe(false);
  });
});
