/**
 * 文字转语音（TTS）工具
 * 混合方案：优先使用浏览器 Web Speech API，回退到 Tauri 命令
 */

import { invoke } from '@tauri-apps/api/core';
import { t } from './i18n';
import i18n from '../i18n';
import { isAndroidMobileShell } from './platform';
import { getSetting } from './settingsApi';

export interface TTSOptions {
  lang?: string; // 语言代码，如 'zh-CN', 'en-US', 'ja-JP'
  rate?: number; // 语速，0.1-10，默认 1
  pitch?: number; // 音调，0-2，默认 1
  volume?: number; // 音量，0-1，默认 1
}

let currentUtterance: SpeechSynthesisUtterance | null = null;
let usingTauriTTS = false;
let nativeSpeaking = false;
let activeAudio: HTMLAudioElement | null = null;
let stopAudio: (() => void) | null = null;
let playbackId = 0;

/**
 * 检查浏览器是否支持 TTS
 */
export function isTTSSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'speechSynthesis' in window &&
    typeof window.speechSynthesis?.speak === 'function' &&
    typeof SpeechSynthesisUtterance !== 'undefined'
  );
}

/**
 * 根据待朗读文本自动推断语言代码（未显式指定 lang 时避免中文界面误用 zh-CN 朗读英文词卡）。
 */
export function detectSpeechLanguage(text: string, fallbackLang?: string): string {
  const sample = text.trim();
  const fallback = getFullLanguageCode(fallbackLang || i18n.language || 'en-US');
  if (!sample) return fallback;

  if (/[\u3040-\u30ff]/.test(sample)) return 'ja-JP';
  if (/[\uac00-\ud7af\u1100-\u11ff]/.test(sample)) return 'ko-KR';
  if (/[\u0400-\u04ff]/.test(sample)) return 'ru-RU';
  if (/[\u0600-\u06ff]/.test(sample)) return 'ar-SA';

  const cjkCount = (sample.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latinCount = (sample.match(/[A-Za-z]/g) ?? []).length;

  if (latinCount > 0 && cjkCount === 0) return 'en-US';
  if (cjkCount > 0 && latinCount === 0) return 'zh-CN';
  if (cjkCount > 0 && latinCount > 0) {
    return cjkCount >= 2 || cjkCount * 4 >= latinCount ? 'zh-CN' : 'en-US';
  }
  return fallback;
}

/**
 * 检查 Tauri TTS 命令是否可用
 */
async function isTauriTTSAvailable(): Promise<boolean> {
  try {
    const available = await invoke<boolean>('tts_check_available');
    return Boolean(available);
  } catch (err) {
    console.warn('[TTS] Tauri TTS availability check failed:', err);
    return false;
  }
}

/**
 * 朗读文本（混合方案）
 * @param text 要朗读的文本
 * @param options TTS 选项
 */
export async function speak(text: string, options: TTSOptions = {}): Promise<void> {
  stopAudio?.();
  const id = ++playbackId;
  const voice = await getSetting('deepseek.tts.voice').catch(() => null);
  if (id !== playbackId) return;
  if (voice === 'stella' || voice === 'tide') {
    const encoded = await invoke<string>('tts_deepseek', { text, voiceId: voice });
    if (id !== playbackId) return;
    const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
    const audio = new Audio(url);
    activeAudio = audio;
    audio.playbackRate = options.rate ?? 1;
    audio.volume = options.volume ?? 1;
    return new Promise((resolve, reject) => {
      const finish = (error?: unknown) => {
        if (activeAudio !== audio) return;
        activeAudio = null;
        stopAudio = null;
        audio.pause();
        URL.revokeObjectURL(url);
        if (error) reject(error);
        else resolve();
      };
      stopAudio = () => finish();
      audio.onended = () => finish();
      audio.onerror = () => finish(new Error(t('utils.errors.tts_unavailable')));
      void audio.play().catch(finish);
    });
  }
  const resolvedLang = options.lang
    ? getFullLanguageCode(options.lang)
    : detectSpeechLanguage(text);
  const resolvedOptions: TTSOptions = { ...options, lang: resolvedLang };

  // 原生 Android 壳优先使用系统 TextToSpeech（Android WebView 通常缺失或未实现 Web Speech API）
  if (isAndroidMobileShell() && (await isTauriTTSAvailable())) {
    if (id !== playbackId) return;
    try {
      await speakWithTauri(text, resolvedOptions, id);
      return;
    } catch (error: unknown) {
      if (id !== playbackId) return;
      console.warn('Android 原生 TTS 失败，尝试回退到 Web Speech API:', error);
      if (!isTTSSupported()) {
        throw new Error(t('utils.errors.tts_unavailable'));
      }
    }
  }

  // 策略1：尝试使用 Web Speech API
  if (isTTSSupported()) {
    try {
      usingTauriTTS = false;
      await speakWithWebAPI(text, resolvedOptions);
      return;
    } catch (error: unknown) {
      if (id !== playbackId) return;
      console.warn('Web Speech API 失败，尝试使用 Tauri TTS:', error);
    }
  }

  // 策略2：回退到系统原生 TTS（桌面 Host / 移动壳）
  if (!isAndroidMobileShell() && (await isTauriTTSAvailable())) {
    if (id !== playbackId) return;
    try {
      await speakWithTauri(text, resolvedOptions, id);
      return;
    } catch (error: unknown) {
      if (id !== playbackId) return;
      console.error('Tauri TTS 失败:', error);
      throw new Error(t('utils.errors.tts_unavailable'));
    }
  }

  throw new Error(t('utils.errors.tts_not_supported'));
}

/**
 * 使用 Web Speech API 朗读
 */
function speakWithWebAPI(text: string, options: TTSOptions): Promise<void> {
  return new Promise((resolve, reject) => {
    // 停止当前的朗读
    window.speechSynthesis.cancel();

    const utterance = new SpeechSynthesisUtterance(text);
    
    // 设置参数
    utterance.lang = options.lang || i18n.language || 'en-US';
    utterance.rate = options.rate ?? 1;
    utterance.pitch = options.pitch ?? 1;
    utterance.volume = options.volume ?? 1;

    // 事件监听
    utterance.onend = () => {
      if (currentUtterance === utterance) {
        currentUtterance = null;
      }
      resolve();
    };

    utterance.onerror = (event) => {
      if (currentUtterance === utterance) {
        currentUtterance = null;
      }
      // 'canceled' 是主动停止，不视为错误
      if (event.error === 'canceled') {
        resolve();
      } else {
        reject(new Error(`Web Speech API failed: ${event.error}`));
      }
    };

    currentUtterance = utterance;
    window.speechSynthesis.speak(utterance);
  });
}

/**
 * 使用系统原生 TTS 朗读（桌面 Host / Android TextToSpeech）
 */
async function speakWithTauri(text: string, options: TTSOptions, activeId: number): Promise<void> {
  usingTauriTTS = true;
  nativeSpeaking = true;
  try {
    await invoke('tts_speak', {
      text,
      lang: options.lang || detectSpeechLanguage(text),
      rate: options.rate ?? 1.0,
      volume: options.volume ?? 1.0,
    });
  } finally {
    if (playbackId === activeId) {
      nativeSpeaking = false;
    }
  }
}

/**
 * 停止朗读
 */
export async function stop(): Promise<void> {
  ++playbackId;
  if (stopAudio) {
    stopAudio();
    return;
  }
  if (usingTauriTTS || nativeSpeaking) {
    nativeSpeaking = false;
    usingTauriTTS = false;
    try {
      await invoke('tts_stop');
    } catch (error: unknown) {
      console.warn('停止 Tauri TTS 失败:', error);
    }
  }
  if (isTTSSupported()) {
    window.speechSynthesis.cancel();
    currentUtterance = null;
  }
}

/**
 * 暂停朗读
 */
export function pause(): void {
  if (activeAudio) return activeAudio.pause();
  if (isTTSSupported() && window.speechSynthesis.speaking) {
    window.speechSynthesis.pause();
  }
}

/**
 * 恢复朗读
 */
export function resume(): void {
  if (activeAudio) {
    void activeAudio.play().catch(() => stopAudio?.());
    return;
  }
  if (isTTSSupported() && window.speechSynthesis.paused) {
    window.speechSynthesis.resume();
  }
}

/**
 * 检查是否正在朗读
 */
export function isSpeaking(): boolean {
  if (activeAudio) return !activeAudio.paused;
  if (nativeSpeaking) return true;
  return isTTSSupported() && window.speechSynthesis.speaking;
}

/**
 * 检查是否已暂停
 */
export function isPaused(): boolean {
  if (activeAudio) return activeAudio.paused;
  return isTTSSupported() && window.speechSynthesis.paused;
}

/**
 * 获取可用的语音列表
 */
export function getVoices(): SpeechSynthesisVoice[] {
  if (!isTTSSupported()) {
    return [];
  }
  return window.speechSynthesis.getVoices();
}

/**
 * 根据语言代码获取推荐的语音
 */
export function getRecommendedVoice(lang: string): SpeechSynthesisVoice | null {
  const voices = getVoices();
  // 优先查找完全匹配的语音
  let voice = voices.find(v => v.lang === lang);
  if (voice) return voice;
  
  // 查找语言前缀匹配的语音（如 'zh' 匹配 'zh-CN'）
  const langPrefix = lang.split('-')[0];
  voice = voices.find(v => v.lang.startsWith(langPrefix));
  if (voice) return voice;
  
  return null;
}

/**
 * 语言代码映射
 */
export const LANGUAGE_CODES: Record<string, string> = {
  'zh': 'zh-CN',
  'en': 'en-US',
  'ja': 'ja-JP',
  'ko': 'ko-KR',
  'fr': 'fr-FR',
  'de': 'de-DE',
  'es': 'es-ES',
  'ru': 'ru-RU',
  'ar': 'ar-SA',
  'pt': 'pt-PT',
  'it': 'it-IT',
};

/**
 * 将简写语言代码转换为完整语言代码
 */
export function getFullLanguageCode(lang: string): string {
  return LANGUAGE_CODES[lang] || lang;
}

