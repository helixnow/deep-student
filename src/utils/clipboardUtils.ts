import { writeText, readText } from '@tauri-apps/plugin-clipboard-manager';
import { invoke } from '@tauri-apps/api/core';
import i18next from 'i18next';
import { readBrowserClipboardText, writeBrowserClipboardText } from '../platform/browser-clipboard';

// Bridge errors can contain the original payload. Keep the failing stage and
// error type for diagnostics without logging the clipboard contents.
function warnClipboardFailure(stage: string, error: unknown) {
  console.warn(`[clipboard] ${stage} failed`, error instanceof Error ? error.name : typeof error);
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  // 1. Try Tauri plugin wrapper
  try {
    const written: unknown = await writeText(text);
    if (written !== false) return true;
  } catch (error) {
    warnClipboardFailure('Tauri plugin writeText', error);
  }

  // 2. Try Tauri IPC directly (bypasses plugin JS wrapper)
  try {
    if (await invoke('plugin:clipboard-manager|write_text', { text }) !== false) return true;
  } catch (error) {
    warnClipboardFailure('Tauri direct invoke', error);
  }

  // 3. Try the Web API, then the synchronous selection-based fallback.
  try {
    if (await writeBrowserClipboardText(text)) return true;
  } catch (error) {
    warnClipboardFailure('Browser write', error);
  }

  throw new Error(i18next.t('common:copy_failed'));
}

export async function readTextFromClipboard(): Promise<string | null> {
  // 1. Try Tauri plugin wrapper
  try {
    const text = await readText();
    return typeof text === 'string' && text ? text : null;
  } catch (error) {
    warnClipboardFailure('Tauri plugin readText', error);
  }

  // 2. Try Tauri IPC directly
  try {
    const text = await invoke<string>('plugin:clipboard-manager|read_text');
    return typeof text === 'string' && text ? text : null;
  } catch (error) {
    warnClipboardFailure('Tauri direct invoke read', error);
  }

  // 3. Fallback to Web API
  try {
    return await readBrowserClipboardText();
  } catch (error) {
    warnClipboardFailure('navigator.clipboard.readText', error);
    return null;
  }
}
