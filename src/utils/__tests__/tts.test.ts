// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invokeMock, getSettingMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  getSettingMock: vi.fn<() => Promise<string | null>>(async () => null),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

vi.mock('../settingsApi', () => ({
  getSetting: getSettingMock,
}));

vi.mock('../i18n', () => ({
  t: (key: string) => key,
}));

vi.mock('../../i18n', () => ({
  default: { language: 'zh-CN' },
}));

import { detectSpeechLanguage, isSpeaking, speak, stop } from '../tts';

type ShellPlatformGlobal = typeof globalThis & {
  __DS_PLATFORM__?: {
    kind: 'desktop' | 'mobile' | 'web';
    os: 'macos' | 'windows' | 'linux' | 'android' | 'ios' | 'unknown';
  };
};

describe('detectSpeechLanguage', () => {
  it('detects English vocabulary cards even when the UI locale is zh-CN', () => {
    expect(detectSpeechLanguage('differ from...')).toBe('en-US');
    expect(detectSpeechLanguage("earn one's living")).toBe('en-US');
    expect(detectSpeechLanguage('Photosynthesis produces ATP.')).toBe('en-US');
  });

  it('detects Chinese, Japanese, Korean, Russian, and Arabic text accurately', () => {
    expect(detectSpeechLanguage('n. 大笔的钱；巨款')).toBe('zh-CN');
    expect(detectSpeechLanguage('拉格朗日中值定理')).toBe('zh-CN');
    expect(detectSpeechLanguage('こんにちは世界')).toBe('ja-JP');
    expect(detectSpeechLanguage('안녕하세요')).toBe('ko-KR');
    expect(detectSpeechLanguage('Привет мир')).toBe('ru-RU');
    expect(detectSpeechLanguage('مرحبا بالعالم')).toBe('ar-SA');
  });

  it('falls back to explicit or UI locale when text has only digits/punctuation', () => {
    expect(detectSpeechLanguage('2026-12-08')).toBe('zh-CN');
    expect(detectSpeechLanguage('2026-12-08', 'en')).toBe('en-US');
  });
});

describe('tts speak/stop on Android WebView (no window.speechSynthesis)', () => {
  const originalSpeechSynthesis = Object.getOwnPropertyDescriptor(window, 'speechSynthesis');

  beforeEach(() => {
    vi.clearAllMocks();
    getSettingMock.mockResolvedValue(null);
    delete (window as unknown as Record<string, unknown>).speechSynthesis;
    (globalThis as ShellPlatformGlobal).__DS_PLATFORM__ = {
      kind: 'mobile',
      os: 'android',
    };
  });

  afterEach(async () => {
    await stop();
    delete (globalThis as ShellPlatformGlobal).__DS_PLATFORM__;
    if (originalSpeechSynthesis) {
      Object.defineProperty(window, 'speechSynthesis', originalSpeechSynthesis);
    } else {
      delete (window as unknown as Record<string, unknown>).speechSynthesis;
    }
  });

  it('routes through Android native tts_check_available and tts_speak with detected English lang', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'tts_check_available') return true;
      if (cmd === 'tts_speak') return null;
      if (cmd === 'tts_stop') return null;
      return null;
    });

    await speak('differ from...');

    expect(invokeMock).toHaveBeenCalledWith('tts_check_available');
    expect(invokeMock).toHaveBeenCalledWith('tts_speak', {
      text: 'differ from...',
      lang: 'en-US',
      rate: 1.0,
      volume: 1.0,
    });
    expect(isSpeaking()).toBe(false);
  });

  it('tracks active native playback so stop() invokes tts_stop mid-utterance', async () => {
    let finishSpeak!: () => void;
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === 'tts_check_available') return Promise.resolve(true);
      if (cmd === 'tts_speak') {
        return new Promise<null>((resolve) => {
          finishSpeak = () => resolve(null);
        });
      }
      if (cmd === 'tts_stop') {
        finishSpeak?.();
        return Promise.resolve(null);
      }
      return Promise.resolve(null);
    });

    const speakPromise = speak('fortune');
    await vi.waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('tts_speak', expect.objectContaining({ text: 'fortune' }));
    });

    expect(isSpeaking()).toBe(true);
    await stop();
    await speakPromise;

    expect(invokeMock).toHaveBeenCalledWith('tts_stop');
    expect(isSpeaking()).toBe(false);
  });

  it('throws tts_not_supported when neither Web Speech API nor native TTS is available', async () => {
    invokeMock.mockResolvedValue(false);

    await expect(speak('differ from...')).rejects.toThrow('utils.errors.tts_not_supported');
  });
});
