import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { isWebUiShell, supportsStreamProtocol } from '@/utils/platform';

const WEBUI_CUSTOM_MEDIA_PROTOCOL_RE = /^(filestream|bilistream|asset):\/\/(?:localhost\/)?(.*)$/i;

/**
 * WebUI 浏览器外壳里原生协议（filestream:// 等）无法被 <audio>/<video> 直接加载：
 * 在挂载播放器之前先改写为 HTTP 206 Range 端点 `/api/protocol/<scheme>/<path>`，
 * 避免播放器首帧用裸协议触发一次假性致命错误。
 */
export function normalizeWebUiMediaStreamUrl(rawUrl: string | null | undefined): string {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed || !isWebUiShell()) return trimmed;
  if (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('blob:') ||
    trimmed.startsWith('data:') ||
    trimmed.startsWith('/')
  ) {
    return trimmed;
  }
  const match = WEBUI_CUSTOM_MEDIA_PROTOCOL_RE.exec(trimmed);
  if (!match) return trimmed;
  const scheme = match[1].toLowerCase();
  const rest = match[2] ?? '';
  const queryIdx = rest.indexOf('?');
  const rawPath = queryIdx >= 0 ? rest.slice(0, queryIdx) : rest;
  const rawQuery = queryIdx >= 0 ? rest.slice(queryIdx) : '';
  let decodedPath = rawPath;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    decodedPath = rawPath;
  }
  const origin =
    typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
      ? window.location.origin
      : '';
  return `${origin}/api/protocol/${encodeURIComponent(scheme)}/${encodeURIComponent(decodedPath)}${rawQuery}`;
}

/** Only stream a host-resolved, approved VFS path. VFS stores even MP4 blobs with a .bin suffix. */
export async function getMediaStreamUrl(blobPath: string, mimeType: string): Promise<string | null> {
  if (!supportsStreamProtocol()) return null;
  try {
    if (!await invoke<boolean>('filestream_check_access', { path: blobPath })) return null;
    const base = convertFileSrc(blobPath, 'filestream');
    // The streaming protocol accepts a bare MIME type, without codecs.
    const mime = encodeURIComponent((mimeType.split(';')[0] ?? '').trim());
    return normalizeWebUiMediaStreamUrl(`${base}${base.includes('?') ? '&' : '?'}mime=${mime}`);
  } catch {
    return null;
  }
}
