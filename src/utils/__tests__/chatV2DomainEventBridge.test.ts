import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invokeMock, listenMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  listenMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: listenMock,
}));

vi.mock('@/i18n', () => ({
  default: {
    changeLanguage: vi.fn(),
  },
}));

import { installChatV2DomainEventBridge } from '../chatV2DomainEventBridge';

describe('chatV2DomainEventBridge public setting key guard', () => {
  const listeners = new Map<string, (event: { payload?: unknown }) => void>();

  beforeEach(() => {
    listeners.clear();
    invokeMock.mockReset();
    listenMock.mockReset();
    listenMock.mockImplementation(async (eventName: string, handler: (event: { payload?: unknown }) => void) => {
      listeners.set(eventName, handler);
      return () => {};
    });
    (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    delete (window as unknown as { __deepStudentChatV2DomainEventBridgeInstalled?: boolean })
      .__deepStudentChatV2DomainEventBridgeInstalled;
  });

  afterEach(() => {
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    delete (window as unknown as { __deepStudentChatV2DomainEventBridgeInstalled?: boolean })
      .__deepStudentChatV2DomainEventBridgeInstalled;
  });

  it('skips get_setting IPC for denied/internal credential keys while still fetching allowed public keys', async () => {
    invokeMock.mockResolvedValue('dark');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await installChatV2DomainEventBridge();
      const onSettingsChanged = listeners.get('chat_v2://settings_changed');
      expect(onSettingsChanged).toBeDefined();

      // Denied/internal keys must NOT call get_setting or log warnings
      onSettingsChanged!({ payload: { key: 'builtin-siliconflow.api_key' } });
      onSettingsChanged!({ payload: { key: 'cloud_storage.config.safe_v1' } });
      onSettingsChanged!({ payload: { key: 'internal.oauth.codex' } });
      onSettingsChanged!({ payload: { key: 'vendor_configs' } });
      await Promise.resolve();

      expect(invokeMock).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();

      // Allowed public key refreshes cleanly
      onSettingsChanged!({ payload: { key: 'theme' } });
      await vi.waitFor(() => {
        expect(invokeMock).toHaveBeenCalledWith('get_setting', { key: 'theme' });
      });
    } finally {
      warnSpy.mockRestore();
    }
  });
});
