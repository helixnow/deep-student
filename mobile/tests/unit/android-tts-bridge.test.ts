import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { InvokeMessage } from '../../../electron/shell/bridge-messages.ts';

const { nativePluginMock } = vi.hoisted(() => ({
  nativePluginMock: {
    ttsCheckAvailable: vi.fn<() => Promise<{ available: boolean }>>(),
    ttsSpeak: vi.fn<(options: { text: string; lang?: string; rate?: number; volume?: number }) => Promise<void>>(),
    ttsStop: vi.fn<() => Promise<void>>(),
  },
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    getPlatform: () => 'android',
    isNativePlatform: () => true,
  },
  registerPlugin: () => nativePluginMock,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

import { createAndroidInvokeHandler } from '../../src/shell/android-native.ts';

function makeJsonInvoke(cmd: string, args: Record<string, unknown> = {}): InvokeMessage {
  return {
    type: 'invoke',
    cmd,
    callback: 1,
    error: 2,
    headers: {},
    payload: {
      contentType: 'application/json',
      data: JSON.stringify(args),
    },
  };
}

describe('Android native TTS invoke bridge', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('handles tts_check_available, tts_speak, and tts_stop via DeepStudentNative', async () => {
    nativePluginMock.ttsCheckAvailable.mockResolvedValue({ available: true });
    nativePluginMock.ttsSpeak.mockResolvedValue(undefined);
    nativePluginMock.ttsStop.mockResolvedValue(undefined);

    const handler = createAndroidInvokeHandler(() => undefined);

    await expect(handler(makeJsonInvoke('tts_check_available'))).resolves.toBe(true);
    expect(nativePluginMock.ttsCheckAvailable).toHaveBeenCalledTimes(1);

    await expect(
      handler(
        makeJsonInvoke('tts_speak', {
          text: 'differ from...',
          lang: 'en-US',
          rate: 1.1,
          volume: 0.9,
        }),
      ),
    ).resolves.toBeNull();
    expect(nativePluginMock.ttsSpeak).toHaveBeenCalledWith({
      text: 'differ from...',
      lang: 'en-US',
      rate: 1.1,
      volume: 0.9,
    });

    await expect(handler(makeJsonInvoke('tts_stop'))).resolves.toBeNull();
    expect(nativePluginMock.ttsStop).toHaveBeenCalledTimes(1);
  });

  it('rejects tts_speak when text is missing or not a string', () => {
    const handler = createAndroidInvokeHandler(() => undefined);
    expect(() => handler(makeJsonInvoke('tts_speak', { text: 123 }))).toThrow('text must be a string');
  });
});
