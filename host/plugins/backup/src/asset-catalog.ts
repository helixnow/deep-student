/** `AssetType::all()` 的顺序与显示信息（assets.rs:113-219）。 */
export const catalog = [
  ['images', '图片', 0], ['notes_assets', '笔记附件', 0], ['documents', '文档', 0],
  ['vfs_blobs', 'VFS 存储', 0], ['subjects', '学科资源', 0], ['workspaces', '工作空间', 0],
  ['audio', '音频', 1], ['videos', '视频', 1], ['textbooks', '教材', 0], ['pdf_ocr_sessions', 'PDF/OCR 会话文件', 0],
  ['anki_media', 'Anki 卡片媒体', 0],
] as const;

export type AssetType = typeof catalog[number][0];

export function requestsAllAssetTypes(types: readonly string[] | null | undefined): boolean {
  // Unknown-only selections use the default set, as in createBackup.
  return !types?.length || catalog.every(([type]) => types.includes(type)) || catalog.every(([type]) => !types.includes(type));
}

export function isSensitiveFile(path: string): boolean {
  const name = path.replace(/\\/g, '/').split('/').pop()?.toLowerCase();
  if (!name) return false;
  const patterns = ['.env', 'credentials', '.pem', '.key', '.p12', '.pfx', 'secret', 'password', 'token', '.htpasswd',
    '.ssh', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', '.aws', '.npmrc', '.pypirc', 'auth.json', 'secrets.json', 'config.json'];
  if (patterns.some(pattern => name.includes(pattern))) return true;
  const lower = path.toLowerCase();
  return ['/.ssh/', '\\.ssh\\', '/secrets/', '\\secrets\\', '/credentials/', '\\credentials\\'].some(part => lower.includes(part));
}
