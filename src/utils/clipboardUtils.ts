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

type ClipboardTextResult = { ok: true; text: string | null } | { ok: false };

function nativeTextResult(text: unknown): ClipboardTextResult {
  return typeof text === 'string' ? { ok: true, text: text || null } : { ok: false };
}

// Web bridges may conflate an unavailable clipboard with a successful empty read.
export async function readClipboardTextResult({ browserOnly = false } = {}): Promise<ClipboardTextResult> {
  if (!browserOnly) {
    try {
      return nativeTextResult(await readText());
    } catch (error) {
      warnClipboardFailure('Tauri plugin readText', error);
    }

    try {
      return nativeTextResult(await invoke<string>('plugin:clipboard-manager|read_text'));
    } catch (error) {
      warnClipboardFailure('Tauri direct invoke read', error);
    }
  }

  try {
    const text = await readBrowserClipboardText();
    return text === null ? { ok: false } : { ok: true, text };
  } catch (error) {
    warnClipboardFailure('navigator.clipboard.readText', error);
    return { ok: false };
  }
}

export async function readTextFromClipboard(): Promise<string | null> {
  const result = await readClipboardTextResult();
  return result.ok ? result.text : null;
}
