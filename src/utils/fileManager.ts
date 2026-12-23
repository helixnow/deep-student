import { invoke } from '@tauri-apps/api/core';
import { readShellPlatform } from '@/ui-kernel/services/shell-platform';
import { open as dialogOpen, save as dialogSave } from '@tauri-apps/plugin-dialog';
import { writeFile } from '@tauri-apps/plugin-fs';
import i18next from 'i18next';
import { isWebUiShell } from './platform';
import { TauriAPI } from './tauriApi';
import { getErrorMessage } from './errorUtils';

interface SaveFileResult {
  canceled: boolean;
  path?: string;
  /** Browser delivery cannot confirm the user accepted the download. */
  downloadRequested?: boolean;
}

function triggerWebBrowserDownload(data: Uint8Array, fileName: string, mimeType: string): SaveFileResult {
  const safeName = fileName.trim() || 'deep-student-export';
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const blob = new Blob([copy], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = safeName;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    // Allow time for the browser to take ownership of the blob while showing its save dialog.
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
  return { canceled: false, path: safeName, downloadRequested: true };
}

/**
 * 从任意路径（本地路径或 Android content:// URI）中安全提取文件名。
 *
 * Android content:// URI 的最后一段是 URL 编码的 document ID
 * （如 `primary%3ADownload%2FQuarkDownloads%2Ffile.pdf`），
 * 需要先 decodeURIComponent 再从中提取实际文件名。
 *
 * 注意：此函数用于逻辑处理（扩展名提取、文件分类等），原样返回解析结果。
 * 若需在 UI 中展示用户友好名称，请使用 {@link extractDisplayFileName}。
 */
export function extractFileName(path: string): string {
  const lastSegment = path.split(/[/\\]/).pop() || path;
  try {
    const decoded = decodeURIComponent(lastSegment);
    return decoded.split('/').pop() || decoded;
  } catch {
    return lastSegment;
  }
}

/**
 * 提取用户友好的文件名用于 UI 展示。
 * 对 Android 不透明 document ID（如 `document:1000019790`、`msf:62`、纯数字 `446`）
 * 返回通用占位名称（走 common:file），避免在界面上显示无意义的 ID。
 */
export function extractDisplayFileName(path: string): string {
  const name = extractFileName(path);
  if (isOpaqueDocumentId(name)) {
    return i18next.t('common:file');
  }
  return name;
}

/** 已落库的中英占位名，以及当前语言的 common:file */
export function isGenericPlaceholderFileName(name: string): boolean {
  return name === '文件' || name === 'File' || name === i18next.t('common:file');
}

/** 判断提取出的名称是否为 Android 不透明 document ID 而非真实文件名 */
export function isOpaqueDocumentId(name: string): boolean {
  // 含冒号且冒号后全是数字（document:1000019790、image:12345、msf:62）
  const colonIdx = name.indexOf(':');
  if (colonIdx > 0) {
    const afterColon = name.slice(colonIdx + 1);
    if (afterColon.length > 0 && /^\d+$/.test(afterColon)) {
      return true;
    }
  }
  // 纯数字（Downloads provider 的 446）
  if (name.length > 0 && /^\d+$/.test(name)) {
    return true;
  }
  return false;
}

/**
 * 从任意路径中安全提取文件扩展名（小写，不含点号）。
 */
export function extractFileExtension(path: string): string {
  const name = extractFileName(path);
  const dotIdx = name.lastIndexOf('.');
  if (dotIdx < 0 || dotIdx === name.length - 1) return '';
  return name.slice(dotIdx + 1).toLowerCase();
}

/**
 * 判断路径是否为移动端虚拟 URI（content://, ph://, asset:// 等）。
 */
export function isVirtualUri(path: string): boolean {
  const lower = path.trim().toLowerCase();
  return (
    lower.startsWith('content://') ||
    lower.startsWith('ph://') ||
    lower.startsWith('asset://') ||
    lower.startsWith('image://') ||
    lower.startsWith('camera://')
  );
}

export interface FilePickerOptions {
  title?: string;
  defaultPath?: string;
  filters?: Array<{ name: string; extensions: string[] }>;
  directory?: boolean;
  multiple?: boolean;
}

export interface SaveDialogOptions {
  title?: string;
  defaultFileName?: string;
  defaultPath?: string;
  filters?: Array<{ name: string; extensions: string[] }>;
}

export interface SaveSourceOptions extends SaveDialogOptions {
  sourcePath: string;
}

export interface SaveTextOptions extends SaveDialogOptions {
  content: string;
}

export interface SaveBinaryOptions extends SaveDialogOptions {
  data: Uint8Array;
  mimeType?: string;
}

export interface PickDirectoryOptions {
  title?: string;
  defaultPath?: string;
}

const isMobilePlatform = (): boolean => {
  if (typeof navigator === 'undefined') return false;
  const userAgent = navigator.userAgent.toLowerCase();
  const platform = (navigator.platform || '').toLowerCase();
  const uaMatch =
    userAgent.includes('android') ||
    userAgent.includes('iphone') ||
    userAgent.includes('ipad') ||
    userAgent.includes('ipod');
  const platformMatch =
    platform.includes('iphone') ||
    platform.includes('ipad') ||
    platform.includes('ipod') ||
    platform.includes('android');
  // iPad 在 iPadOS 13+ 的 UA 中伪装为 macOS，用 maxTouchPoints 补充检测
  const isIPadOS = platform === 'macintel' && navigator.maxTouchPoints > 1;
  return uaMatch || platformMatch || isIPadOS;
};

const DIRECTORY_PICKER_UNSUPPORTED_ERROR = 'DIRECTORY_PICKER_UNSUPPORTED_ON_MOBILE';

const ensureArray = (value: string | string[] | null): string[] => {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
};

const buildDefaultPath = (options: SaveDialogOptions): string | undefined => {
  if (options.defaultPath) {
    return options.defaultPath;
  }
  if (options.defaultFileName) {
    return options.defaultFileName;
  }
  return undefined;
};

export function usesAndroidSaf(): boolean {
  // Mobile WebUI also reports Android for layout, but has no native document picker.
  if (isWebUiShell()) return false;
  const shell = readShellPlatform();
  return shell?.kind === 'mobile' && shell.os === 'android';
}

export async function saveAndroidStagedFile(path: string, fileName: string, mimeType: string): Promise<boolean> {
  return (await invoke<{ method: string } | null>('mobile_save_document', { path, fileName, mimeType })) !== null;
}

export const fileManager = {
  async pickSingleFile(options: FilePickerOptions = {}): Promise<string | null> {
    const result = await dialogOpen({
      title: options.title,
      defaultPath: options.defaultPath,
      filters: options.filters,
      directory: options.directory,
      multiple: options.multiple,
    });
    const files = ensureArray(result);
    return files[0] ?? null;
  },

  async pickDirectory(options: PickDirectoryOptions = {}): Promise<string | null> {
    if (isMobilePlatform()) {
      throw new Error(DIRECTORY_PICKER_UNSUPPORTED_ERROR);
    }

    const result = await dialogOpen({
      title: options.title,
      defaultPath: options.defaultPath,
      directory: true,
      multiple: false,
    });
    const dirs = ensureArray(result);
    return dirs[0] ?? null;
  },

  async pickMultipleFiles(options: FilePickerOptions = {}): Promise<string[]> {
    const result = await dialogOpen({
      title: options.title,
      defaultPath: options.defaultPath,
      filters: options.filters,
      directory: options.directory,
      multiple: options.multiple ?? true,
    });
    return ensureArray(result);
  },

  async saveFromSource(options: SaveSourceOptions): Promise<SaveFileResult> {
    if (usesAndroidSaf()) {
      const name = options.defaultFileName || options.sourcePath.split('/').pop() || 'export.bin';
      const saved = await invoke<{ path?: string } | null>('mobile_export_resource', { path: options.sourcePath, name });
      return saved === null ? { canceled: true } : { canceled: false, path: saved.path };
    }
    const destPath = await dialogSave({
      title: options.title,
      defaultPath: buildDefaultPath(options),
      filters: options.filters,
    });

    if (!destPath) {
      return { canceled: true };
    }

    try {
      await TauriAPI.copyFile(options.sourcePath, destPath);
      if (isWebUiShell()) return { canceled: false, path: destPath, downloadRequested: true };
      return { canceled: false, path: destPath };
    } catch (error: unknown) {
      throw new Error(getErrorMessage(error));
    }
  },

  async pickSavePath(options: SaveDialogOptions = {}): Promise<string | null> {
    const destPath = await dialogSave({
      title: options.title,
      defaultPath: buildDefaultPath(options),
      filters: options.filters,
    });
    return destPath ?? null;
  },

  async saveTextFile(options: SaveTextOptions): Promise<SaveFileResult> {
    if (usesAndroidSaf()) return fileManager.saveBinaryFile({
      ...options, data: new TextEncoder().encode(options.content), mimeType: 'text/plain',
    });
    if ((isWebUiShell() || readShellPlatform()?.kind === 'mobile') && typeof document !== 'undefined') {
      const fileName = options.defaultFileName || buildDefaultPath(options) || 'deep-student-export.txt';
      return triggerWebBrowserDownload(new TextEncoder().encode(options.content), fileName, 'text/plain;charset=utf-8');
    }
    const destPath = await dialogSave({
      title: options.title,
      defaultPath: buildDefaultPath(options),
      filters: options.filters,
    });

    if (!destPath) {
      return { canceled: true };
    }

    try {
      await TauriAPI.saveTextToFile(destPath, options.content);
      return { canceled: false, path: destPath };
    } catch (error: unknown) {
      throw new Error(getErrorMessage(error));
    }
  },

  async readTextFile(path: string): Promise<string> {
    return TauriAPI.readFileAsText(path);
  },

  async saveBinaryFile(options: SaveBinaryOptions): Promise<SaveFileResult> {
    if (usesAndroidSaf()) {
      const fileName = options.defaultFileName || 'deep-student-export';
      const saved = await invoke<{ method: string; path?: string } | null>('mobile_save_document', options.data, {
        headers: {
          'x-file-name': encodeURIComponent(fileName),
          'x-file-mime': options.mimeType ?? 'application/octet-stream',
        },
      });
      return saved === null ? { canceled: true } : { canceled: false, path: saved.path ?? fileName };
    }
    if (isWebUiShell() && typeof document !== 'undefined') {
      const fileName = options.defaultFileName || buildDefaultPath(options) || 'deep-student-export';
      return triggerWebBrowserDownload(options.data, fileName, options.mimeType ?? 'application/octet-stream');
    }
    const destPath = await dialogSave({
      title: options.title,
      defaultPath: buildDefaultPath(options),
      filters: options.filters,
    });

    if (!destPath) {
      return { canceled: true };
    }

    try {
      await writeFile(destPath, options.data);
      return { canceled: false, path: destPath };
    } catch (error: unknown) {
      throw new Error(getErrorMessage(error));
    }
  },
};

export type FileManager = typeof fileManager;
export const FILE_MANAGER_ERRORS = {
  DIRECTORY_PICKER_UNSUPPORTED_ERROR,
};
